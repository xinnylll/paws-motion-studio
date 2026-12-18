import * as THREE from 'three';
import { clone as cloneSkeleton } from 'three/addons/utils/SkeletonUtils.js';

// A new skeleton and mixer own the poses. Geometry, materials, and the WebGL
// context are shared, so sampling never seeks or repaints the working model.
export function sampleRig(viewer, clip) {
  const root = cloneSkeleton(viewer.root);
  root.visible = true;
  let part = 0;
  root.traverse(object => {
    if (!object.isSkinnedMesh) return;
    const original = viewer.inspection?.parts[part++];
    if (original) object.material = original.material;
    object.morphTargetInfluences?.fill(0);
    object.frustumCulled = false;
  });
  const mixer = new THREE.AnimationMixer(root);
  const action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  action.paused = true;
  return {
    root,
    seek(t) { action.time = t; mixer.update(0); },
    dispose() {
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
      root.traverse(o => { if (o.isSkinnedMesh) o.skeleton.dispose(); });
    },
  };
}

// Measure in screen-height units so the same bounds can be reused after a
// resize. Sample both ends as well as the interior without moving the player.
export function motionBounds(viewer,clip,home) {
  const camera = home.clone();
  camera.aspect = camera.zoom = 1;
  camera.clearViewOffset();
  camera.updateMatrixWorld(true);
  const rig = sampleRig(viewer,clip);
  try {
    const parts = [];
    rig.root.traverseVisible(obj => {
      if (obj.isMesh && obj.geometry.attributes.position) parts.push(obj);
    });
    const vertices = parts.reduce((sum,obj) => sum+obj.geometry.attributes.position.count,0);
    const stride = Math.max(1,Math.ceil(vertices/1200));
    const samples = THREE.MathUtils.clamp(Math.ceil(clip.duration*8),12,16);
    const point = new THREE.Vector3();
    let top = Infinity, bottom = -Infinity, halfWidth = 0;
    for (let k=0; k<=samples; k++) {
      rig.seek(k*clip.duration/samples);
      rig.root.updateMatrixWorld(true);
      for (const part of parts) {
        const length = part.geometry.attributes.position.count;
        if (!length) continue;
        // Stagger the sample indices to cover more of the actual surface.
        for (let i=k%Math.min(stride,length); i<length; i+=stride) {
          part.getVertexPosition(i,point).applyMatrix4(part.matrixWorld).project(camera);
          top = Math.min(top,-point.y*.5);
          bottom = Math.max(bottom,-point.y*.5);
          halfWidth = Math.max(halfWidth,Math.abs(point.x)*.5);
        }
      }
    }
    return Number.isFinite(top+bottom+halfWidth) && bottom > top ? {top,bottom,halfWidth} : null;
  } finally {
    rig.dispose();
  }
}

// Set one projection per motion for both halves. A frame-by-frame fit makes
// the camera pump as paws move and masks differences between the two versions.
export function compareFrame(bounds,width,height) {
  const nominal = .057*height;
  if (!bounds) return {zoom:Math.min(.97,width/(1.04*height)),offset:nominal};
  const {top,bottom,halfWidth} = bounds;
  const headroom = Math.min(height*.22,Math.max(66,height*.124));
  const footroom = Math.min(height*.26,Math.max(81,height*.17));
  const zoom = Math.min(.97,(height-headroom-footroom)/((bottom-top)*height),
    .448*width/(Math.max(.001,halfWidth)*height));
  const minOffset = height*(bottom*zoom-.5)+footroom;
  const maxOffset = height*(top*zoom+.5)-headroom;
  const center = THREE.MathUtils.clamp((minOffset+maxOffset)/2,-.04*height,.125*height);
  return {zoom,offset:THREE.MathUtils.clamp(center,minOffset,maxOffset)};
}

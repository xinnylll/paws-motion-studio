import * as THREE from 'three';
import { PosedMesh } from './posed-mesh.js';
import { COMPRESSED, STRETCHED, CROSSING } from './mesh-check.js';

const palette = {
  [COMPRESSED]: new THREE.Color('#f33724'), [STRETCHED]: new THREE.Color('#ffa900'),
  [CROSSING]: new THREE.Color('#b239dc'),
};

// Keep the overlay out of the model subtree. Pose capture, downloads and
// printing must never include the diagnostic triangles.
export class Inspection {
  constructor(scene, root) {
    this.scene = scene;
    this.model = new PosedMesh(root);
    this.parts = this.model.parts.map(({object}) => ({ object, material:object.material,
      colors:object.geometry.getAttribute('color') }));
    this.bones = this.parts[0].object.skeleton.bones.map(b => b.name);
  }

  showMaterial(mode, bone) {
    const cool = new THREE.Color('#1748a6'), warm = new THREE.Color('#00d89b');
    const yellow = new THREE.Color('#ffe609'), red = new THREE.Color('#ee2705');
    const color = new THREE.Color();
    for (const {object,material,colors} of this.parts) {
      if (object.material !== material) object.material.dispose();
      object.material = material;
      const geometry = object.geometry;
      if (colors) geometry.setAttribute('color',colors);
      else geometry.deleteAttribute('color');
      if (mode === 'wire') {
        object.material = new THREE.MeshBasicMaterial({wireframe:true, color:0x214d41});
      } else if (mode === 'weights') {
        const {skinIndex, skinWeight} = geometry.attributes;
        const pixels = new Float32Array(3*skinWeight.count);
        const index = object.skeleton.bones.findIndex(b => b.name === bone);
        for (let i=0;i<skinWeight.count;i++) {
          let w = 0;
          for (let j=0;j<4;j++) if (skinIndex.getComponent(i,j) === index) w += skinWeight.getComponent(i,j);
          if (w < .33) color.lerpColors(cool,warm,3*w);
          else if (w < .67) color.lerpColors(warm,yellow,3*w-1);
          else color.lerpColors(yellow,red,3*w-2);
          color.toArray(pixels,3*i);
        }
        geometry.setAttribute('color', new THREE.BufferAttribute(pixels,3));
        object.material = new THREE.MeshBasicMaterial({vertexColors:true, side:THREE.DoubleSide, toneMapped:false});
      }
    }
  }

  inspect(filter = 'all') {
    const {model} = this;
    const stats = model.measure(true);
    const {faces,flags} = model.check;
    if (!this.layer) {
      const geometry = new THREE.BufferGeometry();
      for (const key of ['position','color']) {
        geometry.setAttribute(key, new THREE.BufferAttribute(new Float32Array(faces.length*3),3).setUsage(THREE.DynamicDrawUsage));
      }
      this.layer = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        vertexColors:true, side:THREE.DoubleSide, polygonOffset:true,
        polygonOffsetFactor:-1, polygonOffsetUnits:-2, depthWrite:false, toneMapped:false,
      }));
      this.layer.frustumCulled = false;
      this.layer.matrixAutoUpdate = false;
      this.layer.renderOrder = 3;
      // A compressed face can be too small to cover a screen pixel, or
      // entirely hidden inside a crease. Show its projected centre as well.
      const dots = new THREE.BufferGeometry();
      dots.setAttribute('position',new THREE.BufferAttribute(new Float32Array(faces.length),3).setUsage(THREE.DynamicDrawUsage));
      this.dots = new THREE.Points(dots,new THREE.PointsMaterial({
        color:palette[COMPRESSED], size:4, sizeAttenuation:false, toneMapped:false,
        transparent:true, opacity:.75, depthTest:false, depthWrite:false,
      }));
      this.dots.renderOrder = 5;
      this.dots.frustumCulled = false;
      this.layer.add(this.dots);
      this.scene.add(this.layer);
    }
    const {position,color} = this.layer.geometry.attributes;
    const show = ({chest:COMPRESSED,collapsed:COMPRESSED,stretched:STRETCHED,crossings:CROSSING,chestCrossings:CROSSING})[filter] || 7;
    const dots = this.dots.geometry.attributes.position;
    const center = new THREE.Vector3();
    let count = 0;
    for (let i=0;i<flags.length;i++) {
      const tag = flags[i] & show;
      if (!tag || ((filter === 'chest' || filter === 'chestCrossings') && !model.check.region[i])) continue;
      const tint = palette[tag & -tag];
      let x = 0, y = 0, z = 0;
      for (let j=0;j<3;j++) {
        const v = 3*faces[i*3+j];
        position.setXYZ(count,model.positions[v],model.positions[v+1],model.positions[v+2]);
        x += model.positions[v]; y += model.positions[v+1]; z += model.positions[v+2];
        color.setXYZ(count++,tint.r,tint.g,tint.b);
      }
      dots.setXYZ(count/3-1,x/3,y/3,z/3);
      center.x += x; center.y += y; center.z += z;
    }
    position.needsUpdate = color.needsUpdate = true;
    this.layer.matrix.copy(model.origin.matrixWorld).multiply(new THREE.Matrix4().makeScale(model.height,model.height,model.height));
    this.layer.matrixWorldNeedsUpdate = true;
    this.focus = count ? center.divideScalar(count).applyMatrix4(this.layer.matrix) : null;
    dots.needsUpdate = true;
    this.dots.geometry.setDrawRange(0,count/3);
    this.dots.visible = show === COMPRESSED;
    this.layer.geometry.setDrawRange(0,count);
    this.layer.visible = true;
    return stats;
  }

  hide() { if (this.layer) this.layer.visible = false; }

  dispose() {
    this.showMaterial('texture');
    if (!this.layer) return;
    this.scene.remove(this.layer);
    this.layer.geometry.dispose();
    this.layer.material.dispose();
    this.dots.geometry.dispose();
    this.dots.material.dispose();
  }
}


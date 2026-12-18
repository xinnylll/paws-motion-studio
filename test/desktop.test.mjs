import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { stripLayout, stripTimes, ticksFor } from '../public/filmstrip.js';
import { sampleRig, motionBounds, compareFrame } from '../public/pose-preview.js';
import { RigOverlay } from '../public/rig-overlay.js';
import { historyInfo } from '../public/history.js';
import { poseDetail } from '../public/poses.js';

test('timeline labels fit short loops, long motions and the final partial second', () => {
  for (const duration of [.042,.5,1.04,6.2916667,23.67,60,129.1]) {
    for (const width of [545,688,943,1273,2490]) {
      const ticks = ticksFor(duration,width);
      assert.equal(ticks[0].percent,0);
      assert.equal(ticks.at(-1).percent,100);
      assert.equal(ticks.at(-1).time,duration);
      assert.ok(ticks.every((t,i) => !i || t.percent > ticks[i-1].percent));
      const labels = ticks.filter(t => t.label);
      for (let i=1; i<labels.length; i++) {
        assert.ok((labels[i].percent-labels[i-1].percent)*width/100 >= 52);
      }
    }
  }
  assert.equal(ticksFor(0,650).length,1);
  assert.equal(ticksFor(2,0).length,1);
  assert.deepEqual(stripTimes(8,4),[1,3,5,7]);
});

test('filmstrip tiles preserve proportions at compact, standard and ultrawide desktop sizes', () => {
  for (const [width,height] of [[564,47],[943,64],[1278,106],[3400,72]]) {
    const {count,slot,w,h} = stripLayout(width,height);
    assert.ok(count >= 5 && count <= 22);
    assert.ok(Math.abs(w/h - 184/156) < 1e-6);
    assert.ok(w <= slot+1e-6 && h <= height+1e-6);
    assert.ok(Math.abs(count*slot-width) < 1e-6);
  }
});

function rig() {
  const root = new THREE.Group();
  const body = new THREE.Bone(), shoulder = new THREE.Bone();
  body.name = 'rootx';
  shoulder.name = 'shoulderl';
  body.position.set(0,1,0);
  shoulder.position.set(1,0,0);
  body.add(shoulder);
  root.add(body);
  const material = new THREE.MeshBasicMaterial();
  const mesh = new THREE.SkinnedMesh(new THREE.BufferGeometry(),material);
  mesh.name = 'dog';
  mesh.morphTargetInfluences = [.65];
  mesh.morphTargetDictionary = {PAWS_test:0};
  root.add(mesh);
  root.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton([body,shoulder]));
  const clip = new THREE.AnimationClip('Scratching',1,[
    new THREE.NumberKeyframeTrack('shoulderl.position[x]',[0,1],[2,6]),
    new THREE.NumberKeyframeTrack('dog.morphTargetInfluences[0]',[0,1],[0,1]),
  ]);
  return {root,body,shoulder,mesh,material,clip};
}

test('sampling a filmstrip owns its bones and correctives, including when the preview shows weights', () => {
  const {root,shoulder,mesh,material,clip} = rig();
  const paint = new THREE.MeshBasicMaterial();
  mesh.material = paint;
  const viewer = {root,inspection:{parts:[{material}]}};
  const preview = sampleRig(viewer,clip);
  const dog = preview.root.getObjectByName('dog');
  const joint = preview.root.getObjectByName('shoulderl');
  assert.notEqual(dog.skeleton,mesh.skeleton);
  assert.equal(dog.skeleton.bones[1],joint);
  assert.equal(dog.material,material);
  assert.equal(dog.geometry,mesh.geometry);
  for (const t of [.75,.25,0,1]) {
    preview.seek(t);
    assert.equal(joint.position.x,2+4*t);
    assert.equal(dog.morphTargetInfluences[0],t);
    assert.equal(shoulder.position.x,1);
    assert.deepEqual(mesh.morphTargetInfluences,[.65]);
  }
  preview.dispose();
  assert.equal(mesh.material,paint);
  assert.equal(shoulder.position.x,1);
  assert.deepEqual(mesh.morphTargetInfluences,[.65]);
  const plain = sampleRig(viewer,new THREE.AnimationClip('basic',1,[clip.tracks[0]]));
  plain.seek(.5);
  assert.deepEqual(plain.root.getObjectByName('dog').morphTargetInfluences,[0]);
  plain.dispose();
  assert.deepEqual(mesh.morphTargetInfluences,[.65]);
});

test('joint highlight follows the posed world transform and stays outside the exported rig', () => {
  const {root,shoulder,mesh} = rig();
  root.scale.setScalar(2);
  root.position.set(1,0,0);
  const scene = new THREE.Scene();
  const marker = new RigOverlay(root);
  scene.add(root,marker);
  marker.visible = true;
  marker.highlight('shoulder.l');
  scene.updateMatrixWorld(true);
  assert.equal(marker.selected,shoulder);
  assert.deepEqual([...marker.focus.attributes.position.array],[3,2,0]);
  assert.deepEqual([...marker.lines.attributes.instanceStart.data.array],[3,2,0,1,2,0]);
  shoulder.position.y = 2;
  scene.updateMatrixWorld(true);
  assert.deepEqual([...marker.focus.attributes.position.array],[3,6,0]);
  assert.equal(root.getObjectById(marker.id),undefined);
  marker.highlight('missing');
  assert.ok(marker.marker.every(pass => !pass.visible));
  marker.dispose();
  assert.equal(mesh.skeleton.bones[1],shoulder);
  assert.deepEqual(shoulder.position.toArray(),[1,2,0]);
});

test('framing samples the whole clip, leaves playback untouched and keeps tall poses below the toolbar', () => {
  const root = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(2,1,1));
  body.name = 'body';
  body.position.y = .8;
  root.add(body);
  const clip = new THREE.AnimationClip('sit',1,[
    new THREE.NumberKeyframeTrack('body.position[y]',[0,.5,1],[0,2,.6]),
  ]);
  const camera = new THREE.PerspectiveCamera(34,2,.03,50);
  camera.position.set(0,1,5);
  camera.lookAt(0,1,0);
  const bounds = motionBounds({root},clip,camera);
  assert.ok(bounds.top < -.5 && bounds.bottom > .5);
  assert.equal(camera.aspect,2);
  assert.equal(camera.view,null);
  assert.equal(body.position.y,.8);
  for (const [width,height] of [[310,399],[490,473],[663,608]]) {
    const {zoom,offset} = compareFrame(bounds,width,height);
    assert.ok((.5+bounds.top*zoom)*height-offset >= 59);
    assert.ok((.5+bounds.bottom*zoom)*height-offset <= height-77);
    assert.ok(bounds.halfWidth*zoom*height < width*.45);
    assert.ok(Number.isFinite(zoom+offset));
  }
});

test('history distinguishes model stages without repeating version names or showing internal IDs', () => {
  const row = {name:'贵宾犬 · 本地精修',id:'ab1234',parentId:'xy8912',updated:1782063041000,method:'local',clipCount:43};
  const details = historyInfo(row);
  assert.doesNotMatch(details,/本地精修|ab1234|xy8912/);
  assert.match(details,/43 个动作/);
  assert.match(historyInfo({...row,name:'阿福',clipCount:0,triangles:18776}),/本地精修 · 18,776 个三角面/);
});

test('pose notes add context only for renamed, trimmed or uncorrected poses', () => {
  const pose = {name:'抓痒 · 5.46 s',clip:'Scratching',time:5.458,correctives:true};
  assert.equal(poseDetail(pose),'');
  assert.equal(poseDetail({...pose,name:'抬爪'}),'抓痒 · 5.46 s');
  assert.equal(poseDetail({...pose,inPoint:0,outPoint:4,correctives:false}),
    '起点 0.00 s · 终点 4.00 s · 未开启形态键');
});

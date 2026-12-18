import test from 'node:test';
import assert from 'node:assert/strict';
import { AnimationClip, AnimationMixer, Object3D, NumberKeyframeTrack, Vector3 } from 'three';
import { DogViewer } from '../public/viewer.js';
import { groupedClips, readableClip, groups } from '../public/motion-library.js';
import { rankedFrames, reportTitle } from '../public/skin-panel.js';
import { setBoundary } from '../public/playback.js';
import { snapshot, restoreTime } from '../public/poses.js';

function fixture() {
  const clip = new AnimationClip('Walk_F_IP',1,[new NumberKeyframeTrack('.position[x]',[0,.5,1],[0,2,4])]);
  const model = new Object3D(), reference = new Object3D();
  const viewer = Object.assign(Object.create(DogViewer.prototype),{
    mixer:new AnimationMixer(model), loop:true, speed:1, correctives:true, plainClips:new WeakMap(),
    camera:{position:new Vector3(1,2,3)}, controls:{target:new Vector3(0,1,0),update(){}},
    other:{clips:new Map([[clip.name,clip.clone()]]),mixer:new AnimationMixer(reference)},
  });
  viewer.select(clip,false);
  return {viewer,model,reference};
}

test('all 43 known motions have Chinese labels, retain asset indices and keep unknown names accessible', () => {
  const clips=Object.values(groups).flatMap(g=>Object.keys(g)).reverse().map(name=>({name}));
  assert.equal(clips.length,43);
  assert.equal(new Set(clips.map(c=>c.name)).size,43);
  assert.ok(clips.every(c=>/\p{Script=Han}/u.test(readableClip(c.name))));
  const order=groupedClips([...clips,{name:'Custom_jump'}]);
  assert.equal(order.length,7);
  assert.equal(clips[order[0][1][0]].name,'Walk_F_IP');
  assert.deepEqual(order.at(-1),['其他动作',[43]]);
  assert.equal(readableClip('Custom_jump'),'Custom jump');
});

test('seeking, the last frame and reverse stepping keep the exported pair synchronized', () => {
  const {viewer,model,reference}=fixture();
  viewer.seek(1);
  assert.equal(model.position.x,4);
  viewer.stepFrame(-1);
  assert.equal(viewer.action.time,.5);
  assert.equal(model.position.x,2);
  assert.equal(reference.position.x,2);
  viewer.stepFrame(-1);
  viewer.stepFrame(-1);
  assert.equal(viewer.action.time,0);
  assert.equal(reference.position.x,0);
  assert.equal(viewer.playing,false);
});

test('speed, looping and a non-looping stop respect the selected time window', () => {
  const {viewer,reference}=fixture();
  viewer.setTime(.25);
  setBoundary(viewer,'in');
  viewer.setTime(.75);
  setBoundary(viewer,'out');
  viewer.playing=true;
  viewer.speed=.5;
  viewer.advance(.2);
  assert.ok(Math.abs(viewer.action.time-.35)<1e-6);
  viewer.loop=false;
  viewer.advance(2);
  assert.equal(viewer.playing,false);
  assert.equal(viewer.action.time,.75);
  assert.equal(reference.position.x,3);
  viewer.setTime(.1);
  setBoundary(viewer,'out');
  assert.equal(viewer.inPoint,null);
  setBoundary(viewer,'clear');
  assert.equal(viewer.outPoint,null);
});

test('pose bookmarks restore exact interpolated time and camera while ignoring malformed ranges', () => {
  const {viewer,reference}=fixture();
  viewer.setTime(.37);
  viewer.inPoint=.1;
  viewer.speed=1.5;
  const copy=snapshot(viewer);
  viewer.camera.position.set(3,2,1);
  viewer.setTime(.8);
  viewer.playing=true;
  restoreTime(viewer,copy);
  assert.deepEqual(snapshot(viewer),copy);
  assert.equal(viewer.playing,false);
  assert.ok(Math.abs(reference.position.x-1.48)<1e-5);
  restoreTime(viewer,{time:2,speed:22,inPoint:-2,outPoint:7,camera:['bad',0,0]});
  assert.equal(viewer.speed,1);
  assert.equal(viewer.action.time,1);
  assert.equal(viewer.inPoint,null);
  assert.equal(viewer.outPoint,null);
  assert.deepEqual(viewer.camera.position.toArray(),[1,2,3]);
});

test('the report never rounds a residual collapse to zero and ranks the selected region independently', () => {
  const audit={accepted:true,before:{chest:16999},after:{chest:1,clips:[
    {name:'walk',worst:{chestCrossings:{frame:7,value:12},crossings:{frame:2,value:12}}},
    {name:'bark',worst:{chestCrossings:{frame:1,value:0},crossings:{frame:0,value:40}}},
  ]}};
  assert.match(reportTitle(audit),/剩余 1 面次/);
  assert.deepEqual(rankedFrames(audit,'after','chestCrossings')[0],{name:'walk',frame:7,value:12});
  assert.equal(rankedFrames(audit,'after','crossings')[0].name,'bark');
  audit.after.chest=0;
  assert.match(reportTitle(audit),/未检出肩胸/);
  audit.accepted=false;
  assert.match(reportTitle(audit),/保留/);
});

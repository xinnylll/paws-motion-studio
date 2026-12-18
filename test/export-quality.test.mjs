import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseExport } from '../scripts/quality.mjs';

function sample(name, score=1) {
  return {name, frames:100, contactFrames:100, loss:.01*score, compression:.04*score,
    chestCompression:.08*score, collapsed:100*score, chest:50*score, stretched:150*score,
    crossings:200*score, chestCrossings:100*score, worst:{loss:{value:.03*score}}};
}
function report(score=1) {
  return {...sample('overall',score), version:1, fps:24, faces:12000, chestFaces:2200,
    frames:200, contactFrames:200, floorDrift:.00001,
    clips:[sample('stand',score),sample('drink',score)]};
}
test('an improved mean cannot mask a bad final export or the loss of an action', () => {
  const ref = report();
  assert.equal(chooseExport(ref,report(.7)).accepted, true);
  for (const patch of [{loss:NaN},{floorDrift:.05},{chest:60},{crossings:290},{fps:25},
    {clips:[sample('stand'),sample('stand')]},{clips:[]},{contactFrames:14}]) {
    assert.equal(chooseExport(ref,{...report(.7), ...patch}).accepted, false);
  }
  assert.equal(chooseExport(ref,report()).accepted, false);
});
test('export gate rejects regional collapse, overstretch and new crossings in one motion', () => {
  for (const patch of [{chest:62},{collapsed:115},{stretched:220},{crossings:3500},
    {worst:{loss:{value:.11}}},{frames:99},{chestCompression:.12}]) {
    const next = report(.7);
    Object.assign(next.clips[1],patch);
    const decision = chooseExport(report(),next);
    assert.equal(decision.accepted,false);
    assert.ok(decision.reason);
  }
});
test('a minor ambiguous contact is listed for visual review, and clip order is immaterial', () => {
  const next = report(.7);
  next.clips[1].crossings = 202;
  next.clips.reverse();
  const result = chooseExport(report(),next);
  assert.equal(result.accepted,true);
  assert.deepEqual(result.inspect,['drink']);
});

test('a sudden change between consecutive frames cannot hide behind a better average', () => {
  const previous = report(), next = report(.7);
  for (const result of [previous,next]) {
    result.version=2;
    for (const clip of result.clips) clip.peakAcceleration=.02;
  }
  assert.equal(chooseExport(previous,next).accepted,true);
  next.clips[0].peakAcceleration=.04;
  assert.equal(chooseExport(previous,next).accepted,false);
  next.clips[0].peakAcceleration=NaN;
  assert.equal(chooseExport(previous,next).accepted,false);
});


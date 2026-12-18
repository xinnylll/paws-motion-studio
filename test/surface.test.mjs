import test from 'node:test';
import assert from 'node:assert/strict';
import { MeshCheck, COMPRESSED, STRETCHED, CROSSING } from '../public/mesh-check.js';

const mesh = new Float32Array([0,0,0, 1,0,0, 0,1,0, .25,.25,-1, .25,.25,1, .75,.75,0]);
const tris = new Uint32Array([0,1,2, 3,4,5]);

test('area and strain use the current pose, even after a seek', () => {
  const check = new MeshCheck(mesh, tris, [true, false]);
  const pose = mesh.slice();
  pose[7] = .24;
  assert.equal(check.measure(pose).collapsed, 1);
  assert.equal(check.flags[0] & COMPRESSED, COMPRESSED);
  pose[7] = .25;
  assert.equal(check.measure(pose).chest, 0);
  pose[7] = 1.9;
  assert.ok(check.measure(pose).stretched > 0);
  assert.equal(check.flags[0] & STRETCHED, STRETCHED);
  assert.equal(check.measure(mesh).loss, 0);
  assert.equal(check.flags[0] & STRETCHED, 0);
});

test('non-neighbour crossings count once and exclude welded UV seams', () => {
  const check = new MeshCheck(mesh, tris, [true, false]);
  assert.equal(check.measure(mesh, true).crossings, 1);
  assert.equal(check.measure(mesh, true).chestCrossings, 1);
  assert.equal(new MeshCheck(mesh, tris, [true, true]).measure(mesh,true).chestCrossings, 1);
  assert.equal(new MeshCheck(mesh, tris, [false, false]).measure(mesh,true).chestCrossings, 0);
  assert.ok(check.flags[0] & CROSSING);
  assert.ok(check.flags[1] & CROSSING);
  const apart = mesh.slice();
  apart[11] = .1;
  apart[17] = .1;
  assert.equal(check.measure(apart, true).crossings, 0);
  const seam = mesh.slice();
  seam.set([0,0,0], 15);
  assert.equal(new MeshCheck(seam, tris).measure(mesh, true).crossings, 0);
});

test('ignore tiny rest faces and reject incomplete or nonfinite poses', () => {
  const check = new MeshCheck(mesh, new Uint32Array([0,0,1]));
  assert.equal(check.measure(mesh).collapsed, 0);
  assert.throws(() => check.measure(new Float32Array(3)));
  assert.throws(() => check.measure(new Float32Array(mesh.length).fill(NaN)));
});


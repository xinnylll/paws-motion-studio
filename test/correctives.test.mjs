import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { DogViewer } from '../public/viewer.js';

test('switching correctives at a fixed time preserves pose and restores morph weights', () => {
  const root = new THREE.Mesh();
  root.morphTargetInfluences = [0];
  const viewer = Object.create(DogViewer.prototype);
  viewer.shadow = {};
  viewer.removeModel();
  viewer.mixer = new THREE.AnimationMixer(root);
  const clip = new THREE.AnimationClip('test', 1, [
    new THREE.NumberKeyframeTrack('.position[x]', [0, 1], [0, 2]),
    new THREE.NumberKeyframeTrack('.morphTargetInfluences', [0, 1], [0, 1]),
  ]);
  for (const enabled of [true, false, true, false]) {
    viewer.correctives = enabled;
    viewer.select(clip, false);
    viewer.seek(.5);
    assert.equal(root.position.x, 1);
    assert.equal(root.morphTargetInfluences[0], enabled ? .5 : 0);
    assert.equal(viewer.sourceClip, clip);
    assert.equal(clip.tracks.length, 2);
  }
});

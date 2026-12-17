import test from 'node:test';
import assert from 'node:assert/strict';
import { improvesMotion } from '../scripts/quality.mjs';

const previous = {
  version: 2, frames: 14, loss: .03, peak: 2, collapsed: 100,
  clips: [{ name: 'run', loss: .04, worstLoss: .05 }, { name: 'sit', loss: .02, worstLoss: .04 }],
};
const next = { ...previous, loss: .025, clips: [previous.clips[1], { name: 'run', loss: .03, worstLoss: .04 }] };

test('compare actions by name after severity reordering', () => {
  assert.equal(improvesMotion(previous, next), true);
});
test('require an actual improvement under the same audit', () => {
  for (const change of [{ loss: .03 }, { loss: NaN }, { frames: 13 }, { version: 1 }, { clips: [] },
    { clips: [next.clips[0]] }, { peak: 2.3 }, { collapsed: 110 }]) {
    assert.equal(improvesMotion(previous, { ...next, ...change }), false);
  }
});
test('reject a regression in a single action even if the average improves', () => {
  for (const change of [{ name: 'missing' }, { loss: .022 }, { worstLoss: .045 }]) {
    const clips = [{ ...next.clips[0], ...change }, next.clips[1]];
    assert.equal(improvesMotion(previous, { ...next, clips }), false);
  }
});

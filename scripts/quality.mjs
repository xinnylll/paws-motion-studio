// Only compare matching audit protocols, even when revisiting older projects.
export function improvesMotion(previous, next) {
  if (!next?.clips?.length || !previous?.clips || previous.version !== next.version ||
      previous.frames !== next.frames || previous.clips.length !== next.clips.length ||
      !(next.loss < previous.loss - 1e-9) || !(next.peak <= previous.peak * 1.025 + .001) ||
      !(next.collapsed <= previous.collapsed * 1.02 + 2)) return false;
  const clips = new Map(previous.clips.map(clip => [clip.name, clip]));
  return next.clips.every(clip => {
    const old = clips.get(clip.name);
    return old && clip.loss <= old.loss * 1.03 + 1e-6 && clip.worstLoss <= old.worstLoss * 1.05 + 1e-6;
  });
}

const fields = ['collapsed','chest','loss','stretched','compression','chestCompression','crossings','chestCrossings'];

function valid(row) {
  return row?.frames > 0 && row.contactFrames > 0 && row.contactFrames <= row.frames &&
    fields.every(key => Number.isFinite(row[key]) && row[key] >= 0);
}

// The first audit decides which skin to try. Only the second, after baking
// morphs and reloading both GLBs, can replace the reference animation.
export function chooseExport(before, after) {
  const inspect = [];
  const reject = (reason, clip) => ({accepted:false, reason, clip, inspect});
  if (!valid(before) || !valid(after) || !before.clips?.length || before.clips.length !== after.clips?.length ||
      !['version','fps','faces','chestFaces','frames','contactFrames'].every(k => before[k] === after[k])) {
    return reject('前后网格或动作检测范围不一致');
  }
  const old = new Map(before.clips.map(row => [row.name,row]));
  for (const row of after.clips) {
    const prev = old.get(row.name);
    if (!valid(prev) || !valid(row) || row.frames !== prev.frames || row.contactFrames !== prev.contactFrames) {
      return reject('缺失或不匹配的动作', row.name);
    }
    old.delete(row.name);
    if (after.version >= 2 && !(Number.isFinite(prev.peakAcceleration) && Number.isFinite(row.peakAcceleration) &&
          row.peakAcceleration <= prev.peakAcceleration * 1.2 + .001)) {
      return reject('动作帧间变化过大', row.name);
    }
    if (!(row.worst?.loss?.value <= prev.worst?.loss?.value*1.05 + 1e-5) || row.loss > prev.loss*1.03 + 1e-6 ||
        row.stretched > prev.stretched*1.05 + row.frames*.1 + 1) return reject('单个动作拉伸增加', row.name);
    if (row.chest > prev.chest + 1 + .02*row.frames || row.collapsed > prev.collapsed + 1 + .04*row.frames ||
        row.compression > prev.compression+.002 || row.chestCompression > prev.chestCompression+.005) {
      return reject('单个动作局部压缩增加', row.name);
    }
    // Contact pairs can include touching fur. Keep a small tolerance, flag any
    // increase, and reject large increases even if area loss has improved.
    if (['crossings','chestCrossings'].some(k => row[k] > prev[k]*1.12 + row.contactFrames*4)) {
      return reject('单个动作疑似相交明显增加', row.name);
    }
    if (['collapsed','chest','stretched','crossings','chestCrossings'].some(k => row[k] > prev[k])) {
      inspect.push(row.name);
    }
  }
  if (!(after.floorDrift <= Math.max(.001,before.floorDrift + .0005))) return reject('足底高度变化过大');
  if (fields.some(k => after[k] > before[k] + 1e-9)) return reject('全动作复测有指标退步');
  if (after.loss >= before.loss - 1e-9 && after.collapsed >= before.collapsed) return reject('未测得进一步改善');
  return {accepted:true, inspect};
}

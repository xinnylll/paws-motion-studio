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

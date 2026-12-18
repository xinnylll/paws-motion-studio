import { fillClips } from './motion-library.js';

const $ = id => document.getElementById(id);
const featured = new Map([
  ['Idle_1', '待机'], ['Walk_F_IP', '走路'], ['Run_F_IP', '跑步'],
  ['Sitting_loop_1', '坐下'], ['Drink_loop', '喝水'], ['Lie_Sleep_loop', '睡觉'],
]);

export function jointLabel(name) {
  const [part, side] = name.split('.');
  const names = {
    root: '骨盆', spine_01: '腰部', spine_02: '背部', spine_03: '胸部', neck: '颈部', head: '头部',
    c_ear_01: '耳根', c_ear_02: '耳中段', c_tail_00: '尾根', c_tail_01: '尾部 1', c_tail_02: '尾部 2', c_tail_03: '尾部 3',
    c_thigh_b: '髋部', thigh_stretch: '膝部', leg_stretch: '跗关节', foot: '后爪', toes_01: '后趾',
    c_thigh_b_dupli_001: '肩部', thigh_stretch_dupli_001: '肘部', leg_stretch_dupli_001: '腕部',
    foot_dupli_001: '前爪', toes_01_dupli_001: '前趾',
  };
  return (side === 'l' ? '左' : side === 'r' ? '右' : '') + (names[part] || part);
}

export function fillMotionLibrary(clips, setClip) {
  $('quick-clips').replaceChildren();
  fillClips($('clips'),clips);
  for (const [name, label] of featured) {
    const index = clips.findIndex((clip) => clip.name === name);
    if (index < 0) continue;
    const button = document.createElement('button');
    button.className = 'clip-button';
    button.type = 'button';
    button.textContent = label;
    button.value = index;
    button.addEventListener('click', () => setClip(index, true));
    $('quick-clips').append(button);
  }
}

export function reflectClip(index) {
  $('clips').value = String(index);
  for (const button of $('quick-clips').children) button.setAttribute('aria-pressed', String(Number(button.value) === index));
}

export function showFrame(viewer, current, total, updatePlayback) {
  $('timeline').value = total ? Math.round(1000 * current / total) : 0;
  $('timeline').style.setProperty('--progress', `${total ? 100 * current / total : 0}%`);
  $('timeline').parentElement.style.setProperty('--progress', `${total ? 100 * current / total : 0}%`);
  $('timeline').setAttribute('aria-valuetext', `${current.toFixed(2)} 秒，共 ${total.toFixed(2)} 秒`);
  $('prev-frame').disabled = current <= 1e-5;
  $('next-frame').disabled = current >= total - 1e-5;
  $('range-in').disabled = current >= total - 1e-5;
  $('range-out').disabled = current <= 1e-5;
  if (!viewer.playing && $('play-toggle').getAttribute('aria-label') === '暂停') updatePlayback();
  const time = `${current.toFixed(2)} / ${total.toFixed(2)} s`;
  if ($('timecode').textContent !== time) $('timecode').textContent = time;
}

export function bindTimeline(viewer, updatePlayback) {
  $('timeline').addEventListener('input', (event) => {
    viewer.seek(Number(event.target.value) / 1000);
    updatePlayback();
  });
  for (const [id, direction] of [['prev-frame', -1], ['next-frame', 1]]) {
    $(id).addEventListener('click', () => { viewer.stepFrame(direction); updatePlayback(); });
  }
}

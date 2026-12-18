import { DogViewer } from './viewer.js';
import { Filmstrip } from './filmstrip.js';
import { PoseBook } from './poses.js';
import { setupPlayback, rangeLabels, surfaceTools } from './playback.js';
import { bindTimeline, fillMotionLibrary, jointLabel, reflectClip, showFrame } from './player-ui.js';
import { readableClip } from './motion-library.js';
import { geometryStats, localModel } from './model.js';
import { setupExport } from './pose-export.js';

const $ = id => document.getElementById(id);
const sample = { title:'贵宾犬', url:'./poodle.glb', id:'poodle-5501eccd' };
const tabs = [...document.querySelectorAll('#steps button')];
const key = () => document.body.dataset.step;
let viewer, poses, asset, loading = false;

function status(element, message = '', error = false) {
  element.hidden = !message;
  element.textContent = message;
  element.classList.toggle('error',error);
}

function measurements(id, entries) {
  $(id).replaceChildren(...entries.flatMap(([label, value]) => {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value.toLocaleString('zh-CN');
    return [dt,dd];
  }));
}

function skeleton(visible) {
  const on = visible && !!viewer.skeleton;
  if (viewer.skeleton) viewer.skeleton.visible = on;
  const button = $('toggle-skeleton');
  button.setAttribute('aria-pressed',String(on));
  button.setAttribute('aria-label',button.title = on ? '隐藏骨架' : '显示骨架');
  viewer.repaint = true;
}

function updateJoint() {
  $('show-weights').checked = $('material').value === 'weights';
  $('bone-choice').value = $('weight-bone').value;
  viewer.markJoint(key() === 'rig' ? $('weight-bone').value : null);
}

function selectStep(step) {
  document.body.dataset.step = step;
  for (const tab of tabs) {
    const current = tab.dataset.step === step;
    if (current) tab.setAttribute('aria-current','step');
    else tab.removeAttribute('aria-current');
    $(tab.dataset.step + '-panel').hidden = !current;
  }
  if (step !== 'animation') {
    viewer.playing = false;
    $('show-heat').checked = false;
  }
  skeleton(step === 'rig');
  if (step === 'model') {
    $('material').value = 'texture';
    viewer.setSurface('texture');
    $('weight-bone').hidden = document.querySelector('.weight-scale').hidden = true;
  }
  updateJoint();
  refreshInspection();
  updatePlayback();
}

function refreshInspection() {
  const filter = $('inspect-metric').value;
  viewer.filter = $('show-heat').checked && !$('review-panel').hidden ? filter : null;
  const contact = /crossings/i.test(filter);
  $('metric-description').textContent = contact ? '标出可能相交的三角面。正常接触也可能被计入。'
    : filter === 'stretched' ? '标出任一边比静止时拉长超过 60% 的三角面。'
    : '标出面积缩至静止时四分之一以下的三角面。';
  status($('frame-metrics'));
  $('focus-problem').hidden = true;
  viewer.dirty = true;
}

function inspectFrame(_, stats) {
  if (!viewer.filter) return;
  const count = stats[viewer.filter];
  status($('frame-metrics'), count ? count.toLocaleString('zh-CN') + (/crossings/i.test(viewer.filter)
    ? ' 对疑似相交的面' : ' 个标记面') : '当前帧未检测到此类变形');
  $('focus-problem').hidden = !viewer.inspection.focus;
}

function updatePlayback() {
  const button = $('play-toggle');
  const playing = viewer.playing;
  button.querySelector('use').setAttribute('href',playing ? '#pause' : '#play');
  button.setAttribute('aria-label',playing ? '暂停' : '播放');
  if (playing && viewer.filter) {
    status($('frame-metrics'),'暂停后显示标记');
    $('focus-problem').hidden = true;
  }
  viewer.dirty = true;
}

function setClip(index, play = false) {
  const clip = viewer.clips[index];
  if (!clip) return;
  viewer.select(clip,play);
  $('motion-name').textContent = readableClip(clip.name);
  $('motion-time').textContent = clip.duration.toFixed(2) + ' 秒';
  reflectClip(index);
  rangeLabels(viewer);
  updatePlayback();
}

function configureAsset(next) {
  if (asset?.local) URL.revokeObjectURL(asset.url);
  asset = next;
  const stats = geometryStats(viewer.root);
  const count = viewer.clips.length;
  $('asset-title').textContent = $('asset-title').title = asset.title;
  $('asset-name').textContent = asset.local ? '本地文件' : '蒙皮校正版';
  $('asset-title').hidden = $('asset-name').hidden = false;
  $('demo').hidden = !asset.local;
  $('download-model').hidden = !!asset.local;
  $('toggle-skeleton').disabled = !viewer.skeleton;
  $('reset-view').disabled = false;
  $('print-pose').hidden = false;
  $('loading-note').hidden = true;
  measurements('mesh-fields', [
    ['网格顶点',stats.vertices],['三角面',stats.faces],['颜色贴图',stats.textures],
    ['骨骼',stats.joints],['动作',count],
  ]);
  measurements('rig-fields',[['骨骼',stats.joints],['纠正形态键', viewer.correctiveCount]]);
  surfaceTools(viewer,null,jointLabel);
  $('bone-choice').replaceChildren(...Array.from($('weight-bone').options,o => o.cloneNode(true)));
  $('show-heat').checked = false;
  const hasChest = viewer.inspection?.model.check.region?.some(Boolean);
  for (const option of $('inspect-metric').options) {
    option.disabled = option.hidden = option.value.startsWith('chest') && !hasChest;
  }
  $('inspect-metric').value = hasChest ? 'chest' : 'collapsed';
  $('review-panel').hidden = !viewer.inspection || !count;
  $('corrective-panel').hidden = !viewer.correctiveCount || !count;
  $('corrective-toggle').checked = true;
  $('corrective-info').textContent = viewer.correctiveCount + ' 个';
  $('player').hidden = $('motions').hidden = $('play-options').hidden = $('active-clip').hidden = !count;
  $('clips').disabled = $('play-toggle').disabled = $('timeline').disabled = !count;
  $('clip-count').textContent = count + ' 个动作';
  fillMotionLibrary(viewer.clips, setClip);
  for (const tab of tabs) {
    tab.disabled = tab.dataset.step === 'rig' ? !viewer.inspection :
      tab.dataset.step === 'animation' && !count;
  }
  selectStep(count ? 'animation' : 'model');
  if (count) {
    const walk = viewer.clips.findIndex(clip => clip.name === 'Walk_F_IP');
    const play = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setClip(Math.max(0, walk), play);
    poses.open(location.pathname + ':' + asset.id, true);
  } else {
    poses.asset = null;
    rangeLabels(viewer);
  }
}

async function openModel(file) {
  if (loading) return;
  loading = true;
  $('import-glb').disabled = $('demo').disabled = true;
  status($('file-message'));
  let next;
  try {
    poses.remember();
    next = file ? await localModel(file) : sample;
    const label = file ? '本地模型' : '贵宾犬';
    status($('viewer-message'),'正在加载' + label + '…');
    const loaded = await viewer.load(next.url, event => {
      if (!event.total) return;
      const percent = Math.floor(100 * event.loaded / event.total);
      status($('viewer-message'),percent < 100 ? '正在加载' + label + ' · ' + percent + '%' : '正在准备模型…');
    });
    if (loaded) configureAsset(next);
    status($('viewer-message'));
  } catch (error) {
    const message = file && !next ? error.message : '无法加载模型，请重试或打开其他 GLB。';
    status($('file-message'),message,true);
    status($('viewer-message'),asset ? '' : '可点击「贵宾犬示例」重试，或下载 GLB。');
    if (!asset) $('demo').hidden = false;
  } finally {
    if (next?.local && next !== asset) URL.revokeObjectURL(next.url);
    $('import-glb').disabled = $('demo').disabled = loading = false;
  }
}

function start() {
  viewer = new DogViewer($('viewer'),(current,total) => showFrame(viewer,current,total,updatePlayback));
  viewer.onInspect = inspectFrame;
  poses = new PoseBook(viewer,setClip,refreshInspection,updatePlayback,status);
  setupPlayback(viewer,updatePlayback);
  bindTimeline(viewer,updatePlayback);
  setupExport(viewer,updatePlayback,status);
  new Filmstrip(viewer,document.querySelector('.time-track'));
  for (const tab of tabs) tab.onclick = () => selectStep(tab.dataset.step);
  $('reset-view').onclick = () => { $('angle').value = 'auto'; viewer.resetView(); };
  $('toggle-skeleton').onclick = () => skeleton(!viewer.skeleton?.visible);
  $('clips').onchange = () => setClip(Number($('clips').value),true);
  $('corrective-toggle').onchange = () => {
    const time = viewer.action.time;
    viewer.correctives = $('corrective-toggle').checked;
    viewer.select(viewer.sourceClip,false);
    viewer.setTime(time);
    updatePlayback();
  };
  $('show-heat').onchange = $('inspect-metric').onchange = () => {
    if ($('show-heat').checked) viewer.playing = false;
    refreshInspection();
    updatePlayback();
  };
  $('focus-problem').onclick = () => viewer.focusProblem();
  for (const id of ['material','weight-bone']) $(id).addEventListener('change',updateJoint);
  $('bone-choice').onchange = () => {
    $('weight-bone').value = $('bone-choice').value;
    $('weight-bone').dispatchEvent(new Event('change'));
    skeleton(true);
  };
  $('show-weights').onchange = () => {
    $('material').value = $('show-weights').checked ? 'weights' : 'texture';
    $('material').dispatchEvent(new Event('change'));
  };
  $('demo').onclick = () => openModel();
  $('import-glb').onclick = $('open-another').onclick = () => $('glb-file').click();
  $('glb-file').onchange = event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) void openModel(file);
  };
  document.addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (!loading && !document.querySelector('dialog[open]')) document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave',event => {
    if (!event.relatedTarget) document.body.classList.remove('dragging');
  });
  document.addEventListener('drop',event => {
    event.preventDefault();
    document.body.classList.remove('dragging');
    const file = event.dataTransfer.files[0];
    if (file && !document.querySelector('dialog[open]')) void openModel(file);
  });
  void openModel();
}

try { start(); } catch (error) {
  console.error(error);
  status($('viewer-message'),'浏览器无法启动 3D 预览。请开启 WebGL 2 或下载 GLB。',true);
}

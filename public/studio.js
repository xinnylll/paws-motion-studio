import { DogViewer } from './viewer.js';
import { openPrint } from './print.js';
import { SkinPanel, showReport } from './skin-panel.js';
import { readableClip, fillClips } from './motion-library.js';
import { rangeLabels, setupPlayback, surfaceTools } from './playback.js';
import { rememberThumbnail, setupHistory } from './history.js';
import { PoseBook } from './poses.js';
import { Filmstrip } from './filmstrip.js';

const $ = (id) => document.getElementById(id);
const icons = (name) => `<svg aria-hidden="true"><use href="#${name}"/></svg>`;
const labels = { front: '正面（必填）', left: '左侧', back: '背面', right: '右侧' };
const featured = new Map([
  ['Idle_1', '待机'], ['Walk_F_IP', '走路'], ['Run_F_IP', '跑步'],
  ['Sitting_loop_1', '坐下'], ['Drink_loop', '喝水'], ['Lie_Sleep_loop', '睡觉'],
]);
const single = { file: null, url: null };
const multi = new Map();
const busyStages = new Set(['uploading', 'generating', 'rigging', 'refining', 'animating']);
const processingText = {
  uploading: '正在上传照片', generating: '正在生成模型', rigging: '正在绑定骨架', animating: '正在套用动作',
  refining: '正在分析动作变形并调整蒙皮',
};
const jobKey = 'paws-motion-current-job';
let linkedJob = new URLSearchParams(location.search).get('job');
let mode = 'single';
let step = 'model';
let viewer;
let skinPanel;
let poses;
let config = {};
let job;
let currentAsset;
let submitting = false;
let timer;
let draftSelected = false;
let keyProvider = 'tripo';

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '本地服务请求失败。');
  return data;
}

function status(element, message = '', error = false) {
  element.textContent = message;
  element.hidden = !message;
  element.classList.toggle('error', error);
}

function jobStatus(message = '', error = false, progress = null) {
  status($('job-message'), message, error);
  $('job-progress').hidden = progress === null;
  if (progress > 0) $('job-progress').value = progress;
  else $('job-progress').removeAttribute('value');
  $('job-feedback').hidden = !message && progress === null && $('resume').hidden;
}

function busy() {
  return submitting || busyStages.has(job?.stage);
}

function setConfig(next) {
  config = { ...config, ...next };
  $('api-dot').classList.toggle('connected', Boolean(config.tripoConfigured && config.reviewConfigured));
  $('settings').title = `Tripo ${config.tripoConfigured ? '已配置' : '待配置'} · 168hours ${config.reviewConfigured ? '已配置' : '待配置'}`;
  updateButtons();
}

function updateButtons() {
  const ready = mode === 'single' ? Boolean(single.file) : multi.get('front').file && [...multi.values()].filter((slot) => slot.file).length >= 2;
  $('generate').disabled = busy() || !ready || !config.ready;
  $('demo').disabled = busy() || !config.demoSourceReady;
  $('import-glb').disabled = busy() || !config.ready;
  for (const id of ['refine', 'adjust', 'draft', 'adjusted', 'review-rounds', 'copy-job', 'history-open']) $(id).disabled = busy();
  $('refine').textContent = config.reviewConfigured ? '校正骨架和蒙皮' : '设置校正密钥';
  $('new-job').disabled = busy();
  $('optimize').disabled = $('replay').disabled = busy() || !config.rigReady;
  for (const id of ['approve-model', 'approve-rig', 'resume']) $(id).disabled = busy();
  for (const id of ['rig-start', 'animation-start']) $(id).disabled = busy() || !config.rigReady;
}

function changeMode(next) {
  mode = next;
  for (const button of $('mode').children) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  $('upload-zone').hidden = mode !== 'single';
  $('multi-zone').hidden = mode !== 'multi';
  document.querySelector('.photo-tip').textContent = mode === 'single'
    ? '用站立的全身照，四条腿都拍进来。'
    : '同一只狗，正面照加侧面或背面照。';
  updateButtons();
}

function setupSlot(slot, parts) {
  const { zone, choose, input, placeholder, image, remove, label } = parts;
  function select(file) {
    if (file && (!/\.(jpe?g|png)$/i.test(file.name) || file.size === 0 || file.size > 20 * 1024 * 1024)) {
      jobStatus('请选择不超过 20 MB 的 JPG 或 PNG 照片。', true);
      return;
    }
    const clearUploadError = !busy() && !job?.message;
    if (clearUploadError) jobStatus();
    if (slot.url) URL.revokeObjectURL(slot.url);
    slot.file = file;
    slot.url = file ? URL.createObjectURL(file) : null;
    if (slot.url) image.src = slot.url;
    else image.removeAttribute('src');
    image.hidden = remove.hidden = !file;
    placeholder.hidden = Boolean(file);
    if (label) label.hidden = !file;
    updateButtons();
  }
  choose.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    if (input.files[0]) select(input.files[0]);
    input.value = '';
  });
  remove.addEventListener('click', () => { select(null); choose.focus(); });
  zone.addEventListener('dragover', (event) => { event.preventDefault(); zone.classList.add('is-dragging'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('is-dragging'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('is-dragging');
    if (event.dataTransfer.files[0]) select(event.dataTransfer.files[0]);
  });
}

setupSlot(single, {
  zone: $('upload-zone'), choose: $('choose-file'), input: $('file'), placeholder: $('placeholder'),
  image: $('single-thumb'), remove: $('remove-file'),
});
for (const [view, label] of Object.entries(labels)) {
  const zone = document.createElement('div');
  zone.className = 'multi-slot';
  zone.innerHTML = `<button class="file-hit" type="button" aria-label="上传${label}"></button>
    <input type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png" hidden>
    <div class="upload-copy">${icons('upload')}<span>${label}</span></div>
    <img alt="${label}参考照片" hidden><span class="slot-label" hidden>${label}</span>
    <button class="icon-button remove-file" aria-label="移除${label}" type="button" hidden>${icons('x')}</button>`;
  $('multi-zone').append(zone);
  const [choose, input, placeholder, image, slotLabel, remove] = zone.children;
  const slot = { file: null, url: null };
  multi.set(view, slot);
  setupSlot(slot, { zone, choose, input, placeholder, image, remove, label: slotLabel });
}
$('mode').addEventListener('click', (event) => {
  const next = event.target.closest('button')?.dataset.mode;
  if (next) changeMode(next);
});

function keyTab(provider) {
  keyProvider = provider;
  const ai = provider === 'review';
  const name = ai ? '168hours' : 'Tripo';
  $('key-form').reset();
  $('tripo-tab').setAttribute('aria-pressed', String(!ai));
  $('review-tab').setAttribute('aria-pressed', String(ai));
  $('key-label').textContent = name + ' API Key';
  $('key-info').textContent = (ai ? `骨架和蒙皮校正使用 ${config.reviewModel}。` : 'Tripo 从照片生成带贴图的模型。') +
    '密钥由 Windows 加密保存在本机。';
  $('save-key').textContent = ai ? '保存密钥' : '验证并连接';
  $('key-link').hidden = ai;
  $('key-link').textContent = '打开 ' + name + ' 密钥管理';
  status($('key-message'), config[provider + 'Configured'] ? '已配置，更换时再填写。' : '');
}

function openSettings(provider) {
  keyTab(provider);
  $('key-dialog').showModal();
}

$('settings').addEventListener('click', () => openSettings(config.tripoConfigured ? 'review' : 'tripo'));
$('tripo-tab').addEventListener('click', () => keyTab('tripo'));
$('review-tab').addEventListener('click', () => keyTab('review'));
$('close-dialog').addEventListener('click', () => $('key-dialog').close());
$('key-dialog').addEventListener('close', () => $('key-form').reset());
$('key-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('save-key');
  const ai = keyProvider === 'review';
  button.disabled = $('tripo-tab').disabled = $('review-tab').disabled = true;
  status($('key-message'), ai ? '正在保存…' : '正在连接 Tripo…');
  try {
    const next = await api(ai ? '/api/review-key' : '/api/key', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: $('key').value.trim() }),
    });
    setConfig(next);
    $('key-dialog').close();
    if (job?.stage === 'failed') void poll(job.id);
  } catch (error) {
    status($('key-message'), error.message, true);
  } finally {
    button.disabled = $('tripo-tab').disabled = $('review-tab').disabled = false;
  }
});

function preferredStep(next) {
  if (next?.rigApproved || next?.reviewedUrl) return 'animation';
  return next?.modelApproved ? 'rig' : 'model';
}

function jointLabel(name) {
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

function skinSummary(weights) {
  const check = weights?.deformation;
  if (!check) return '';
  const count = check.changedVertices.toLocaleString();
  if (check.version === 2) {
    const topology = weights.topology;
    const mesh = topology?.added ? `关节处新增 ${topology.added.toLocaleString()} 个顶点。` : '';
    const fit = topology?.profile.fit === 'legacy' ? '未完整识别四肢，请人工检查关节。' : '';
    const tested = `已抽查 ${check.clips.length} 个动作，共 ${check.frames} 帧。`;
    const gain = 100 * (check.initialLoss - check.loss) / Math.max(1e-12, check.initialLoss);
    return mesh + fit + tested + (check.changedVertices
      ? `本次调整 ${count} 个顶点，采样变形误差下降 ${gain.toFixed(1)}%。` : '');
  }
  return check.changedVertices
    ? `已调整 ${count} 个顶点的蒙皮权重，复测 ${check.frames} 帧。`
    : `已检查 ${check.frames} 帧。`;
}

function measurements(id, entries) {
  const list = $(id);
  list.replaceChildren();
  for (const [title, value, warn] of entries) {
    if (value == null) continue;
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = title;
    dd.textContent = value.toLocaleString('zh-CN');
    dd.classList.toggle('error', Boolean(warn));
    list.append(dt, dd);
  }
  list.hidden = !list.childElementCount;
}

function sourceStats(root) {
  let faces = 0, vertices = 0;
  const maps = new Set();
  root.traverse(obj => {
    if (!obj.isMesh) return;
    vertices += obj.geometry.attributes.position.count;
    faces += (obj.geometry.index || obj.geometry.attributes.position).count / 3;
    for (const mat of [obj.material].flat()) if (mat?.map) maps.add(mat.map);
  });
  const texture = maps.size === 1 && maps.values().next().value.image;
  measurements('mesh-fields', [
    ['来源', {demo:'示例犬',photo:'照片生成',import:'导入 GLB'}[job?.kind]],
    ['网格顶点', vertices], ['三角面', Math.round(faces) || job?.triangles],
    ['颜色贴图',texture?.width && texture?.height ? texture.width + ' × ' + texture.height
      : maps.size ? maps.size + ' 张' : '无'],
  ]);
}

function drawRig() {
  const ready = job?.stage === 'rig_ready';
  const comparing = Boolean(job?.refinedUrl);
  $('rig-versions').hidden = !comparing;
  $('draft').setAttribute('aria-pressed', String(draftSelected));
  $('adjusted').setAttribute('aria-pressed', String(!draftSelected));
  $('adjustments').hidden = !ready || !job?.joints || draftSelected;
  $('approve-rig').hidden = !ready;
  $('approve-rig').textContent = comparing ? (draftSelected ? '确认使用初稿' : '确认使用校正版') : '确认骨架';
  const review = job?.review;
  const changes = review?.moves?.map(move => jointLabel(move.bone)) || [];
  const detail = changes.length ? '已调整' + changes.join('、') + '。' : '';
  const decision = review?.edits?.length && !job.weights.deformation?.changedVertices && job.method === 'ai' ? '本次未采用新的权重调整。' : '';
  status($('review-summary'), review && !draftSelected ? detail + decision + review.summary : '');
  const weights = draftSelected ? job?.draftWeights : job?.weights;
  const passes = job?.passes || [];
  const passReport = passes.map((pass, i) => pass.accepted
    ? `第 ${i + 1} 轮误差下降 ${(100 * (pass.before - pass.after) / pass.before).toFixed(1)}%`
    : `第 ${i + 1} 轮${pass.reason}`);
  status($('pass-report'), draftSelected ? '' : passReport.join('。'));
  const check = weights?.deformation;
  const gain = check?.initialLoss > 0 ? 100 * (check.initialLoss - check.loss) / check.initialLoss : null;
  measurements('rig-fields', weights ? [
    ['网格顶点', weights.vertices], ['未绑定', weights.unweighted, weights.unweighted],
    ['调整权重的顶点',check?.changedVertices],
    ['每个顶点最多绑定', weights.max_influences ? weights.max_influences + ' 根骨骼' : null],
    ['抽查范围',check?.clips && check?.frames ? check.clips.length + ' 个动作，' + check.frames + ' 帧' : null],
    ['采样误差', Number.isFinite(gain) && check?.changedVertices ? (gain >= 0 ? '下降 ' : '上升 ') + Math.abs(gain).toFixed(1) + '%' : null, gain < 0],
  ] : []);
  status($('weights'), weights?.topology?.profile?.fit === 'legacy' ? '四肢识别不完整，确认前请检查关节。' : '',true);
  $('rig-insights').hidden = step !== 'rig' || ['review-summary','rig-fields','weights','pass-report'].every(id => $(id).hidden);
  if (job?.joints && $('joint').dataset.job !== job.id) {
    $('joint').replaceChildren(...job.joints.map(name => new Option(jointLabel(name), name)));
    $('joint').dataset.job = job.id;
    $('joint-form').reset();
    $('joint-editor').open = false;
  }
}

function drawSteps() {
  const done = {
    model: Boolean(job?.modelApproved),
    rig: Boolean(job?.rigApproved || job?.reviewedUrl),
    animation: Boolean(job?.resultUrl || job?.reviewedUrl),
  };
  for (const button of $('steps').querySelectorAll('button')) {
    const target = button.dataset.step;
    button.parentElement.dataset.done = String(done[target]);
    button.disabled = (target === 'rig' && !job?.modelApproved) || (target === 'animation' && preferredStep(job) !== 'animation');
    if (target === step) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
    $(`${target}-panel`).hidden = target !== step;
  }
  document.body.dataset.step = step;
  const running = busyStages.has(job?.stage);
  $('new-job').hidden = !job;
  $('model-title').textContent = job?.sourceUrl ? '模型检查' : '参考照片';
  $('photo-controls').hidden = Boolean(job?.sourceUrl);
  $('model-review').hidden = !job?.sourceUrl;
  status($('mesh-info'), !viewer && job?.triangles ? `网格含 ${job.triangles.toLocaleString()} 个三角面` : '');
  $('model-guidance').textContent = job?.modelApproved ? '模型已确认。' : '转动模型，检查四肢是否分开、脚掌是否着地。';
  $('approve-model').hidden = job?.stage !== 'model_ready';
  $('view-rig').hidden = !job?.modelApproved;
  $('view-rig').textContent = job?.riggedUrl ? '查看骨架与蒙皮' : '进入绑骨';
  $('view-animation').hidden = preferredStep(job) !== 'animation';
  $('view-animation').textContent = done.animation ? '查看动作' : '进入动作';
  $('rig-start').hidden = job?.stage !== 'model_approved';
  drawRig();
  $('animation-start').hidden = job?.stage !== 'rig_approved';
  $('copy-job').hidden = step !== 'animation' || job?.stage !== 'complete' || !job.sourceUrl;
  $('rig-copy').textContent = job?.rigApproved ? `当前动作使用${job.refinedUrl && !job.approvedDraft ? '校正版' : '插件初稿'}。` :
    job?.riggedUrl ? '检查耳根、尾根和四肢的关节位置。'
    : job?.stage === 'complete' ? '已套用动作。' : '在本机生成骨架，分配蒙皮权重。';
  const skin = skinSummary(job?.approvedDraft ? job.draftWeights : job?.weights);
  const audit = !job?.reviewedUrl && job?.audit;
  $('animation-title').textContent = audit ? (audit.accepted ? '蒙皮对比' : '蒙皮检查') : '动作预览';
  $('animation-panel').toggleAttribute('data-rejected',Boolean(audit && !audit.accepted));
  showReport(job, skin);
  $('optimize-panel').hidden = !job?.resultUrl || Boolean(job.reviewedUrl || audit) || !job.correctives || !job.joints?.length;
  $('replay').hidden = !job?.canReplay;
  $('animation-copy').textContent = job?.reviewedUrl && !job.skinReviewed ? '人工校准版已发布。'
    : audit ? audit.accepted ? `${job.clipCount} 个动作　${audit.after.frames.toLocaleString()} 帧`
      : (audit.clip ? readableClip(audit.clip) + ' · ' : '') + audit.reason + '。预览与下载均使用原版。'
    : job?.resultUrl ? `共 ${job.clipCount} 个动作。`
    : job?.stage === 'animating' ? '正在生成动画并检查蒙皮。'
    : '将 Beagle 动作库应用到已确认的骨架。';
  $('resume').hidden = !job?.canResume || Boolean(job?.reviewedUrl);
  let message = running ? processingText[job.stage] : job?.message;
  if (job?.stage === 'refining' && job.reviewRound) message = `校正第 ${job.reviewRound} / ${job.reviewLimit} 轮`;
  if (job?.stage === 'rigging' && job.progress >= 85) message = '正在复测动作库并优化权重';
  if (job?.stage === 'animating') message = ({
    polish: '正在筛选权重调整', reference: '正在导出优化前版本', surface: '正在逐动作生成纠正形态键', audit: '正在对比两版 GLB 的逐帧变形',
  })[job.substage] || message;
  if (job?.kind === 'demo' && job.stage === 'generating') message = '正在载入示例模型';
  if (job?.kind === 'import' && running && job.stage === 'uploading') message = '正在检查 GLB 网格';
  if (running && job.progress > 0) message += ` ${job.progress}%`;
  if (!config.rigReady && step === 'rig' && job?.stage === 'model_approved') message = '本机 Blender、绑骨插件或动作库尚未配置。';
  jobStatus(job?.reviewedUrl ? '' : message, Boolean(job?.message && !job.reviewedUrl), running ? job.progress : null);
  updateButtons();
}

function refreshAudit() {
  if (skinPanel?.bind()) return;
  $('peak-value').hidden = true;
  const report = (job?.approvedDraft ? job.draftWeights : job?.weights)?.deformation;
  const corrected = viewer?.correctiveCount && viewer.correctives && job?.correctives?.clips;
  const rows = corrected
    ? Object.entries(corrected).map(([name, data]) => ({ name, ...data })).sort((a, b) => b.worstLoss - a.worstLoss)
    : report?.clips || [];
  const select = $('inspect-clip');
  $('motion-check').hidden = step !== 'animation' || !rows.length || !viewer?.clips.length ||
    currentAsset?.demo || Boolean(job?.reviewedUrl && !job.skinReviewed);
  if ($('motion-check').hidden) return;
  const options = rows.map((clip, i) => new Option(
    `${i + 1}. ${readableClip(clip.name)} · ${(clip.frame / 24).toFixed(2)} s`, String(i)));
  select.replaceChildren(new Option('定位变形较大的帧…', ''), ...options);
  select.onchange = () => {
    const row = rows[select.value];
    if (!row) return status($('inspect-info'));
    const id = viewer.clips.findIndex(clip => clip.name === row.name);
    if (id < 0) return status($('inspect-info'), '没有找到对应动作。', true);
    setClip(id);
    viewer.seek(row.frame / 24 / viewer.clips[id].duration);
    select.value = String(rows.indexOf(row));
    const crossing = row.crossings == null ? '' : `定位帧有 ${row.crossings} 对三角面可能相交，接触也可能被计入。`;
    status($('inspect-info'), `该动作单帧最多有 ${row.collapsed} 个三角面缩至原面积的四分之一以下。${crossing}`);
  };
}

function updatePlayback() {
  if (viewer) viewer.dirty = true;
  const playing = Boolean(viewer?.playing);
  $('play-toggle').innerHTML = icons(playing ? 'pause' : 'play');
  $('play-toggle').setAttribute('aria-label', playing ? '暂停' : '播放');
  skinPanel?.caption();
}

function setClip(index, play = false) {
  const clip = viewer.clips[index];
  if (!clip) return;
  viewer.select(clip, play);
  rangeLabels(viewer);
  if (!skinPanel?.syncChoice(clip.name)) $('inspect-clip').value = '';
  status($('inspect-info'));
  $('clips').value = String(index);
  for (const button of $('quick-clips').children) button.setAttribute('aria-pressed', String(Number(button.value) === index));
  updatePlayback();
}

function refreshClips() {
  skinPanel?.set(step === 'animation' ? job : null);
  $('print-pose').hidden = !viewer?.root;
  const clips = viewer?.clips || [];
  $('quick-clips').replaceChildren();
  fillClips($('clips'),clips);
  surfaceTools(viewer,job,jointLabel);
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
  const hasClips = clips.length > 0;
  $('corrective-panel').hidden = !hasClips || !viewer.correctiveCount;
  if (!$('corrective-panel').hidden) {
    $('corrective-toggle').checked = viewer.correctives;
    $('corrective-info').textContent = `${viewer.correctiveCount} 个`;
  }
  refreshAudit();
  $('print-tip').hidden = !hasClips || Boolean(job?.audit);
  $('player').hidden = $('motions').hidden = $('play-options').hidden = !hasClips;
  $('clip-count').textContent = hasClips ? `${clips.length} 个动作` : '';
  $('clips').disabled = $('play-toggle').disabled = $('timeline').disabled = !hasClips;
  if (hasClips) {
    setClip(Math.max(0, clips.findIndex((clip) => clip.name === 'Walk_F_IP')));
    const params = new URLSearchParams(location.search);
    const locate = skinPanel?.audit && params.get('inspect') === 'chest' && params.get('job') === job.id;
    poses.open(currentAsset.url,!locate);
    if (locate) {
      skinPanel.locate(skinPanel.rows.find(row => row.name === params.get('motion')) || skinPanel.rows[0]);
    }
  }
  else {
    $('timeline').value = 0;
    $('timeline').style.setProperty('--progress', '0%');
    $('timecode').textContent = '0.0 / 0.0 s';
    updatePlayback();
  }
}

function updateAssetName() {
  if (!currentAsset) return;
  const title = job?.name?.trim() || (job?.kind === 'demo' || currentAsset.demo ? '贵宾犬'
    : job?.kind === 'import' ? '导入模型' : '照片模型');
  const [name, version] = title.split(' · ');
  $('asset-title').textContent = version?.includes(currentAsset.label) ? name : title;
  $('asset-title').title = title;
}

async function showAsset(asset) {
  if (asset?.url !== currentAsset?.url) poses?.remember();
  if (!asset) {
    if (currentAsset) viewer?.clear();
    currentAsset = null;
    $('asset-title').hidden = $('asset-name').hidden = $('download-model').hidden = true;
    $('toggle-skeleton').disabled = $('reset-view').disabled = true;
    refreshClips();
    if (viewer) status($('viewer-message'), step === 'model' ? '选择照片或导入 GLB' : '等待模型加载');
    return;
  }
  if (asset.url === currentAsset?.url) {
    if (asset.skeleton !== currentAsset.skeleton) showSkeleton(Boolean(asset.skeleton));
    currentAsset.skeleton = asset.skeleton;
    if (step === 'model' && viewer?.root && !asset.demo) sourceStats(viewer.root);
    return;
  }
  currentAsset = asset;
  $('mesh-fields').hidden = true;
  updateAssetName();
  $('asset-title').hidden = false;
  $('asset-name').textContent = asset.label;
  $('asset-name').hidden = false;
  const download = $('download-model');
  const downloadUrl = new URL(asset.url, location.origin);
  if (!asset.demo) downloadUrl.searchParams.set('download', '1');
  download.href = downloadUrl;
  download.download = `paws-${asset.file || 'model'}.glb`;
  download.lastElementChild.textContent = '下载 GLB';
  download.hidden = false;
  if (!viewer) return;
  viewer.clear();
  refreshClips();
  $('toggle-skeleton').disabled = $('reset-view').disabled = true;
  status($('viewer-message'), `正在加载${asset.label}…`);
  try {
    const loaded = await viewer.load(asset.url);
    if (!loaded || currentAsset !== asset) return;
    status($('viewer-message'));
    $('toggle-skeleton').disabled = !viewer.skeleton;
    showSkeleton(Boolean(asset.skeleton));
    $('reset-view').disabled = false;
    if (step === 'model' && !asset.demo) sourceStats(viewer.root);
    if (!asset.demo) rememberThumbnail(viewer,job);
    refreshClips();
  } catch (error) {
    if (currentAsset !== asset) return;
    console.warn('3D model preview failed:', error);
    status($('viewer-message'), '浏览器无法预览这个模型。可下载 GLB 查看。');
  }
}

function previewStep() {
  const raw = job?.sourceUrl && { url: job.sourceUrl, label: '原始模型', file: 'source' };
  const useRevision = job?.refinedUrl && !(step === 'rig' ? draftSelected : job.approvedDraft);
  const rigged = job?.riggedUrl && {
    url: useRevision ? job.refinedUrl : job.riggedUrl, label: useRevision ? '校正版' : '骨架初稿',
    file: useRevision ? 'adjusted' : 'rigged', skeleton: step === 'rig',
  };
  if (!job && config.demoReady) return void showAsset({ url: '/api/demo.glb', label: '示例模型', demo: true, file: 'demo' });
  if (step === 'model') return void showAsset(raw);
  if (step === 'rig') return void showAsset(rigged || raw);
  if (job?.reviewedUrl) return void showAsset({ url: job.reviewedUrl, label: job.skinReviewed ? '蒙皮校正版' : '人工校准版', file: 'reviewed' });
  if (job?.resultUrl) return void showAsset({ url: job.resultUrl, label: job.audit?.accepted
    ? ({local:'本地精修',replay:'建议复筛',ai:'自动校正'})[job.method] || '动作预览' : '动作预览', file: 'animated' });
  void showAsset(rigged || raw);
}

function showJob(next, navigate = false) {
  if (next.refinedUrl && next.refinedUrl !== job?.refinedUrl) {
    for (const axis of ['dx', 'dy', 'dz']) $(axis).value = '0';
  }
  if (job?.id !== next.id || next.refinedUrl !== job?.refinedUrl || navigate) draftSelected = Boolean(next.approvedDraft);
  if (navigate || job?.id !== next.id) step = preferredStep(next);
  job = next;
  if (next.id !== linkedJob) {
    localStorage.setItem(jobKey, next.id);
    if (linkedJob) {
      linkedJob = next.id;
      history.replaceState(null, '', '?job=' + next.id);
    }
  }
  drawSteps();
  previewStep();
}

function schedulePoll(id, delay = 1400) {
  clearTimeout(timer);
  timer = setTimeout(() => { void poll(id); }, delay);
}

function watchJob(next) {
  if (busyStages.has(next.stage)) schedulePoll(next.id);
  // A completed draft remains open while that model is being reviewed.
  else if (!next.audit && !next.reviewedUrl && next.resultUrl) schedulePoll(next.id, 8000);
}

async function poll(id) {
  try {
    const next = await api(`/api/jobs/${id}`);
    if (job?.id !== id) return;
    showJob(next);
    watchJob(next);
  } catch {
    if (job?.id !== id) return;
    jobStatus('暂时连不上本地服务，正在重试…', true);
    schedulePoll(id);
  }
}

async function submit(path, body, headers) {
  submitting = true;
  updateButtons();
  try {
    const next = await api(path, { method: 'POST', body, headers });
    showJob(next, true);
    watchJob(next);
  } catch (error) {
    jobStatus(error.message, true);
  } finally {
    submitting = false;
    updateButtons();
  }
}

$('generate').addEventListener('click', () => {
  if (busy()) return;
  if (!config.tripoConfigured) { openSettings('tripo'); return; }
  const data = new FormData();
  if (mode === 'single') data.set('front', single.file);
  else for (const [view, slot] of multi) if (slot.file) data.set(view, slot.file);
  void submit('/api/jobs', data);
});
$('demo').addEventListener('click', () => { if (!busy()) void submit('/api/demo'); });
$('import-glb').addEventListener('click', () => $('glb-file').click());
$('glb-file').addEventListener('change', () => {
  const file = $('glb-file').files[0];
  $('glb-file').value = '';
  if (!file || busy()) return;
  if (file.size > 150 * 1024 * 1024) return jobStatus('请选择不超过 150 MB 的 GLB。', true);
  const body = new FormData();
  body.set('model', file);
  void submit('/api/import', body);
});
$('refine').addEventListener('click', () => {
  if (!config.reviewConfigured) return openSettings('review');
  if (!busy()) void submit(`/api/jobs/${job.id}/refine`, JSON.stringify({ rounds: Number($('review-rounds').value) }),
    { 'Content-Type': 'application/json' });
});
$('joint-form').addEventListener('submit', event => {
  event.preventDefault();
  if (busy()) return;
  const move = { bone: $('joint').value };
  for (const axis of ['dx', 'dy', 'dz']) move[axis] = $(axis).valueAsNumber / 100;
  void submit(`/api/jobs/${job.id}/adjust`, JSON.stringify(move), { 'Content-Type': 'application/json' });
});
for (const id of ['draft', 'adjusted']) $(id).addEventListener('click', () => {
  draftSelected = id === 'draft';
  drawRig();
  previewStep();
});
$('approve-rig').addEventListener('click', () => {
  const action = draftSelected ? 'approve-draft' : 'approve-rig';
  if (!busy()) void submit(`/api/jobs/${job.id}/${action}`);
});
for (const [id, next] of [['view-rig','rig'], ['view-animation','animation']]) {
  $(id).onclick = () => {
    const tab = $('steps').querySelector('[data-step="' + next + '"]');
    tab.click();
    tab.focus({preventScroll:true});
  };
}
$('steps').addEventListener('click', (event) => {
  const target = event.target.closest('button');
  if (!target || target.disabled || target.dataset.step === step) return;
  step = target.dataset.step;
  document.querySelector('.inspector').scrollTop = 0;
  drawSteps();
  previewStep();
});
setupHistory(api,() => job,status,updateAssetName);
$('copy-job').addEventListener('click', () => {
  if (!busy()) void submit(`/api/jobs/${job.id}/copy`);
});
for (const id of ['optimize','replay']) $(id).addEventListener('click', () => {
  if (!busy()) void submit(`/api/jobs/${job.id}/optimize`,JSON.stringify({replay:id === 'replay'}),
    { 'Content-Type':'application/json' });
});
$('new-job').addEventListener('click', () => {
  if (busy()) return;
  clearTimeout(timer);
  if (linkedJob) history.replaceState(null, '', location.pathname);
  linkedJob = null;
  localStorage.removeItem(jobKey);
  job = null;
  step = 'model';
  drawSteps();
  previewStep();
});
for (const [id, action] of Object.entries({
  'approve-model': 'approve-model', 'rig-start': 'rig', 'animation-start': 'animate', resume: 'resume',
})) $(id).addEventListener('click', () => { if (!busy() && job) void submit(`/api/jobs/${job.id}/${action}`); });
$('clips').addEventListener('change', (event) => setClip(Number(event.target.value), true));
$('corrective-toggle').addEventListener('change', event => {
  if (!viewer?.action || !viewer.correctiveCount) return;
  const clip = viewer.sourceClip;
  const time = viewer.action.time;
  viewer.correctives = event.target.checked;
  viewer.select(clip, false);
  viewer.seek(clip.duration ? time / clip.duration : 0);
  status($('inspect-info'));
  refreshAudit();
  updatePlayback();
});
$('timeline').addEventListener('input', (event) => {
  viewer.seek(Number(event.target.value) / 1000);
  updatePlayback();
});
for (const [id, direction] of [['prev-frame', -1], ['next-frame', 1]]) {
  $(id).addEventListener('click', () => { viewer.stepFrame(direction); updatePlayback(); });
}
$('print-pose').addEventListener('click', () => {
  viewer.playing = false;
  updatePlayback();
  openPrint(viewer, viewer.action ? readableClip(viewer.action.getClip().name) : currentAsset.label);
});
$('reset-view').addEventListener('click', () => { $('angle').value = 'auto'; viewer.resetView(); });
function showSkeleton(visible) {
  if (viewer) viewer.repaint = true;
  if (!viewer?.skeleton) visible = false;
  if (viewer?.skeleton) viewer.skeleton.visible = visible;
  $('toggle-skeleton').setAttribute('aria-pressed', String(visible));
  $('toggle-skeleton').setAttribute('aria-label', visible ? '隐藏骨架' : '显示骨架');
  $('toggle-skeleton').title = visible ? '隐藏骨架' : '显示骨架';
  const editing = step === 'rig' && !$('adjustments').hidden && $('joint-editor').open;
  viewer?.markJoint(editing ? $('joint').value : null);
}
$('joint-editor').addEventListener('toggle', () => {
  if (step === 'rig') showSkeleton($('joint-editor').open || viewer?.skeleton?.visible);
});
$('joint').addEventListener('change', () => showSkeleton(true));
$('toggle-skeleton').addEventListener('click', () => showSkeleton(!viewer?.skeleton?.visible));

try {
  viewer = new DogViewer($('viewer'), (current, total) => {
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
  });
  skinPanel = new SkinPanel(viewer,setClip,updatePlayback,readableClip,status);
  poses = new PoseBook(viewer,setClip,refreshAudit,updatePlayback,status);
  setupPlayback(viewer,updatePlayback);
  new Filmstrip(viewer, document.querySelector('.time-track'));
} catch {
  status($('viewer-message'), '当前浏览器的 WebGL 不可用。可以下载 GLB 查看结果。');
}

try {
  setConfig({ ...(await api('/api/config')), ready: true });
  const id = linkedJob || config.activeJob || localStorage.getItem(jobKey);
  let restored;
  if (id) {
    try { restored = await api(`/api/jobs/${encodeURIComponent(id)}`); }
    catch {
      if (linkedJob) throw new Error('无法读取链接中的任务。');
      localStorage.removeItem(jobKey);
    }
  }
  if (restored) {
    showJob(restored);
    watchJob(restored);
  } else {
    drawSteps();
    previewStep();
  }
} catch {
  jobStatus(linkedJob && config.ready ? '无法读取链接中的任务。' : '无法连接本地服务。', true);
}

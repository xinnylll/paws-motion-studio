import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { capture, geometryFrom, meshForDownload } from './print-mesh.js';
import { plateOptions } from './print-options.js';

const $ = id => document.getElementById(id);
const dialog = $('print-dialog');
const stage = $('print-stage');
const status = $('print-status');
const lengthInput = $('print-length');
const base = $('print-base');
const nameInput = $('print-name'), dateInput = $('print-date'), apply = $('print-apply');
let pose, direction, filename, request, solid, preview, checks, settings;

function makePreview() {
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-label', '可旋转的打印实体预览');
  stage.append(canvas);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, .1, 2000);
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  controls.minDistance = 45;
  controls.maxDistance = 500;
  const mesh = new THREE.Mesh(undefined, new THREE.MeshStandardMaterial({ color: 0xf0b687, roughness: .8 }));
  mesh.rotation.x = -Math.PI / 2;
  const key = new THREE.DirectionalLight(0xfff8e9, 2.45);
  key.position.set(1, 2, 2);
  const rim = new THREE.DirectionalLight(0xffeee2, 1.5);
  rim.position.set(-1, 1, -2);
  scene.add(mesh, key, rim, new THREE.HemisphereLight(0xfffaff, 0x8e7561, 1.5));
  function render() {
    if (solid && dialog.open) renderer.render(scene, camera);
  }
  function resize() {
    if (!stage.clientHeight) return;
    camera.aspect = stage.clientWidth / stage.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(stage.clientWidth, stage.clientHeight, false);
    render();
  }
  new ResizeObserver(resize).observe(stage);
  controls.addEventListener('change', render);
  let distance = 200;
  const orient = top => {
    camera.position.copy(top ? new THREE.Vector3(0,1,.001) : direction).setLength(distance);
    $('print-top').textContent = top ? '回到正面' : '俯视底座';
    controls.update();
    render();
  };
  $('print-top').onclick = () => orient($('print-top').textContent === '俯视底座');
  return {
    canvas,
    show(geometry) {
      mesh.geometry.dispose();
      mesh.geometry = geometry;
      mesh.position.copy(geometry.boundingBox.getCenter(new THREE.Vector3())).applyQuaternion(mesh.quaternion).negate();
      canvas.hidden = false;
      resize();
      const bounds = geometry.boundingBox.getSize(new THREE.Vector3());
      distance = Math.max(bounds.x / camera.aspect,bounds.y,bounds.z) * 2.35;
      controls.maxDistance = Math.max(500,distance*2);
      orient(false);
    },
  };
}

function updateSize() {
  const valid = solid && lengthInput.validity.valid;
  $('print-stl').disabled = $('print-3mf').disabled = !valid;
  $('print-size').hidden = !solid;
  $('print-top').hidden = !solid || settings?.base === 'none';
  $('print-checks').hidden = !valid || !checks;
  if (!solid) return;
  const dims = solid.boundingBox.getSize(new THREE.Vector3()).toArray();
  const scale = lengthInput.valueAsNumber / Math.max(...dims);
  $('print-size').textContent = valid ? dims.map(d => (d * scale).toFixed(1)).join(' × ') + ' mm' : '请输入 20 至 500 的整数';
  if (!valid) return;
  if (checks) {
    const {support, thin, overhang} = checks;
    const margin = support * scale;
    $('support-note').classList.toggle('error',support == null || margin <= 1);
    $('support-note').textContent = support == null ? '接地面积过小，建议添加底座。'
      : margin <= 0 ? '重心投影超出支撑范围，建议换姿势或加底座。'
      : '重心投影距支撑边缘 ' + margin.toFixed(1) + ' mm' + (margin <= 1 ? '，可能不稳。' : '。');
    $('thin-note').textContent = thin == null ? '未能估计薄处，请检查细节。'
      : '薄处抽样约 ' + (thin * scale).toFixed(2) + ' mm。' + (settings.name || settings.date ? '另请复查凸字笔画。' : '');
    $('slope-note').textContent = '悬垂面积约 ' + (100*overhang).toFixed(1) + '%，请检查支撑。';
  }
  return scale;
}

function message(text, error = false, busy = false) {
  status.hidden = !text;
  status.textContent = text;
  status.classList.toggle('error', error);
  status.classList.toggle('idle', !busy);
}

function clearMesh() {
  if (preview) preview.canvas.hidden = true;
  solid?.dispose();
  solid = checks = settings = null;
  updateSize();
}

function invalidate() {
  request?.abort();
  request = null;
  clearMesh();
  $('plate-options').hidden = base.value === 'none';
  apply.disabled = !pose;
  message('点「更新预览」重新生成当前设置。');
}

async function rebuild() {
  if (!pose || request) return;
  clearMesh();
  const controller = request = new AbortController();
  apply.disabled = true;
  try {
    const plain = base.value === 'none';
    if (!plain && !dateInput.validity.valid) throw new Error('请检查纪念日期。');
    const options = plateOptions(base.value,plain ? '' : nameInput.value,plain ? '' : dateInput.value);
    const headers = { 'Content-Type': 'application/octet-stream' };
    if (options.name) headers['X-PAWS-Name'] = encodeURIComponent(options.name);
    if (options.date) headers['X-PAWS-Date'] = options.date;
    message('正在本机重建并检查封闭网格…',false,true);
    // A cancelled Blender process can take a moment to exit.
    let response;
    for (let attempt=0; attempt<3; attempt++) {
      if (request !== controller) return;
      response = await fetch('/api/print?base=' + options.base, {
        method: 'POST', headers, body: pose, signal: controller.signal,
      });
      if (response.status !== 409 || attempt === 2) break;
      await new Promise(done => setTimeout(done,450));
    }
    if (!response.ok) throw new Error((await response.json()).error);
    const buffer = await response.arrayBuffer();
    if (request !== controller) return;
    preview ??= makePreview();
    checks = JSON.parse(response.headers.get('X-PAWS-Check') || 'null');
    settings = options;
    solid = geometryFrom(buffer);
    preview.show(solid);
    message('');
    updateSize();
  } catch (error) {
    if (request === controller) {
      clearMesh();
      message(error.message || '生成失败，请重试。', true);
    }
  } finally {
    if (request === controller) {
      request = null;
      apply.disabled = Boolean(solid);
    }
  }
}

export function openPrint(viewer, label) {
  const time = viewer.action?.time;
  $('pose-name').textContent = label + (time == null ? ' · 静态模型' : ' · ' + time.toFixed(3) + ' 秒')
    + (viewer.mode !== 'single' ? ' · 优化后' : viewer.correctiveCount && !viewer.correctives ? ' · 形态键已关' : '');
  filename = 'PAWS-' + (viewer.action?.getClip().name || 'model').replace(/[^a-zA-Z0-9_-]/g, '_')
    + (time == null ? '' : '-' + Math.round(time * 1000) + 'ms');
  nameInput.value = dateInput.value = '';
  $('plate-options').hidden = base.value === 'none';
  dialog.showModal();
  try {
    const view = viewer.camera.position.clone().sub(viewer.controls.target);
    pose = capture(viewer.root, Math.atan2(view.x,view.z));
    direction = new THREE.Vector3(0,.72,1);
    void rebuild();
  } catch (error) {
    apply.disabled = true;
    message(error.message, true);
  }
}

function download(format) {
  const scale = updateSize();
  if (!solid || !scale) return;
  const data = meshForDownload(solid, scale, format);
  const url = URL.createObjectURL(new Blob([data], { type: 'model/' + format }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename + (settings.base === 'none' ? '' : '-' + settings.base) + '-' + lengthInput.valueAsNumber + 'mm.' + format;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

$('print-close').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => {
  request?.abort();
  request = pose = null;
  clearMesh();
});
base.addEventListener('change', () => { invalidate(); void rebuild(); });
for (const input of [dateInput,nameInput]) {
  input.addEventListener('input', invalidate);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && !apply.disabled) void rebuild();
  });
}
apply.addEventListener('click', rebuild);
lengthInput.addEventListener('input', updateSize);
$('print-stl').addEventListener('click', () => download('stl'));
$('print-3mf').addEventListener('click', () => download('3mf'));

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { zipSync, strToU8 } from 'three/addons/libs/fflate.module.js';

const $ = id => document.getElementById(id);
const dialog = $('print-dialog');
const stage = $('print-stage');
const status = $('print-status');
const lengthInput = $('print-length');
const base = $('print-base');
let pose, direction, filename, request, solid, preview;

// Sample only the model subtree. getVertexPosition applies morph and skin
// deformations before the world transform. Convert Y-up to Z-up without mirroring.
function capture(root) {
  root.updateMatrixWorld(true);
  const meshes = [];
  let count = 0;
  root.traverseVisible(mesh => {
    if (!mesh.isMesh || !mesh.geometry.attributes.position) return;
    if (mesh.isInstancedMesh) throw new Error('请先将实例转换为普通网格。');
    meshes.push(mesh);
    count += mesh.geometry.index?.count ?? mesh.geometry.attributes.position.count;
  });
  if (!count || count % 3) throw new Error('没有可打印的三角面。');
  if (count > 750000) throw new Error('请先把模型简化至 25 万个三角面以内。');
  const result = new Float32Array(count * 3);
  const v = new THREE.Vector3();
  let offset = 0;
  for (const mesh of meshes) {
    const { index, attributes } = mesh.geometry;
    const reflected = mesh.matrixWorld.determinant() < 0;
    for (let i = 0; i < (index?.count ?? attributes.position.count); i++) {
      const j = reflected ? i + 2 - 2 * (i % 3) : i;
      mesh.getVertexPosition(index ? index.getX(j) : j, v).applyMatrix4(mesh.matrixWorld);
      result[offset++] = v.x;
      result[offset++] = -v.z;
      result[offset++] = v.y;
    }
  }
  return result;
}

function geometryFrom(buffer) {
  const [vertices, triangles] = new Uint32Array(buffer, 0, 2);
  if (!vertices || !triangles || buffer.byteLength !== 8 + 12 * (vertices + triangles)) {
    throw new Error('打印网格不完整，请重试。');
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buffer, 8, vertices * 3), 3));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(buffer, 8 + vertices * 12), 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  return geometry;
}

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
  return {
    canvas,
    show(geometry) {
      mesh.geometry.dispose();
      mesh.geometry = geometry;
      mesh.position.copy(geometry.boundingBox.getCenter(new THREE.Vector3())).applyQuaternion(mesh.quaternion).negate();
      canvas.hidden = false;
      resize();
      const distance = geometry.boundingBox.getSize(new THREE.Vector3()).length() * 1.65 / Math.min(1, camera.aspect);
      camera.position.copy(direction).setLength(distance);
      controls.update();
      render();
    },
  };
}

function updateSize() {
  const valid = solid && lengthInput.validity.valid;
  $('print-stl').disabled = $('print-3mf').disabled = !valid;
  $('print-size').hidden = !solid;
  if (!solid) return;
  const dims = solid.boundingBox.getSize(new THREE.Vector3()).toArray();
  const scale = lengthInput.valueAsNumber / Math.max(...dims);
  $('print-size').textContent = valid ? dims.map(d => (d * scale).toFixed(1)).join(' × ') + ' mm' : '请输入 20 至 500 的整数';
  return scale;
}

function message(text, error = false) {
  status.hidden = !text;
  status.textContent = text;
  status.classList.toggle('error', error);
}

function clearMesh() {
  if (preview) preview.canvas.hidden = true;
  solid?.dispose();
  solid = null;
  updateSize();
}

async function rebuild() {
  clearMesh();
  base.disabled = true;
  const controller = request = new AbortController();
  message('正在本机重建并检查封闭网格…');
  try {
    const response = await fetch('/api/print?base=' + Number(base.checked), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
      body: pose, signal: controller.signal,
    });
    if (!response.ok) throw new Error((await response.json()).error);
    const buffer = await response.arrayBuffer();
    if (request !== controller) return;
    preview ??= makePreview();
    solid = geometryFrom(buffer);
    preview.show(solid);
    message('');
    updateSize();
  } catch (error) {
    if (request === controller) message(error.message || '生成失败，请重试。', true);
  } finally {
    if (request === controller) base.disabled = false;
  }
}

export function openPrint(viewer, label) {
  const time = viewer.action?.time;
  $('pose-name').textContent = label + (time == null ? ' · 静态模型' : ' · ' + time.toFixed(3) + ' 秒');
  filename = 'PAWS-' + (viewer.action?.getClip().name || 'model').replace(/[^a-zA-Z0-9_-]/g, '_')
    + (time == null ? '' : '-' + Math.round(time * 1000) + 'ms');
  dialog.showModal();
  try {
    pose = capture(viewer.root);
    direction = viewer.camera.position.clone().sub(viewer.controls.target);
    void rebuild();
  } catch (error) {
    base.disabled = true;
    message(error.message, true);
  }
}

function threeMF(geometry, scale) {
  const xyz = geometry.attributes.position.array;
  const idx = geometry.index.array;
  const xml = ['<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices>'];
  for (let i = 0; i < xyz.length; i += 3) {
    xml.push(`<vertex x="${(xyz[i]*scale).toFixed(7)}" y="${(xyz[i+1]*scale).toFixed(7)}" z="${(xyz[i+2]*scale).toFixed(7)}"/>`);
  }
  xml.push('</vertices><triangles>');
  for (let i = 0; i < idx.length; i += 3) {
    xml.push(`<triangle v1="${idx[i]}" v2="${idx[i+1]}" v3="${idx[i+2]}"/>`);
  }
  xml.push('</triangles></mesh></object></resources><build><item objectid="1"/></build></model>');
  return zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': strToU8(xml.join('')),
  }, { level: 4 });
}

function download(format) {
  const scale = updateSize();
  if (!solid || !scale) return;
  let data;
  if (format === 'stl') {
    const mesh = new THREE.Mesh(solid);
    mesh.scale.setScalar(scale);
    mesh.updateMatrixWorld();
    data = new STLExporter().parse(mesh, { binary: true });
    mesh.material.dispose();
  } else {
    data = threeMF(solid, scale);
  }
  const url = URL.createObjectURL(new Blob([data], { type: 'model/' + format }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename + (base.checked ? '-base' : '') + '-' + lengthInput.valueAsNumber + 'mm.' + format;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

$('print-close').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => {
  request?.abort();
  request = pose = null;
  clearMesh();
});
base.addEventListener('change', rebuild);
lengthInput.addEventListener('input', updateSize);
$('print-stl').addEventListener('click', () => download('stl'));
$('print-3mf').addEventListener('click', () => download('3mf'));

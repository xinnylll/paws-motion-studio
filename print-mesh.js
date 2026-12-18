import * as THREE from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { zipSync, strToU8 } from 'three/addons/libs/fflate.module.js';

// Sample only the model subtree. getVertexPosition applies morph and skin
// deformations before the world transform. Convert Y-up to Z-up without mirroring.
export function capture(root, yaw = 0) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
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
      // A flat rotation keeps the saved view facing the inscription.
      result[offset++] = c*v.x - s*v.z;
      result[offset++] = -(s*v.x + c*v.z);
      result[offset++] = v.y;
    }
  }
  return result;
}

export function geometryFrom(buffer) {
  if (buffer.byteLength < 8) throw new Error('打印网格不完整，请重试。');
  const [vertices, triangles] = new Uint32Array(buffer, 0, 2);
  if (!vertices || !triangles || buffer.byteLength !== 8 + 12 * (vertices + triangles)) {
    throw new Error('打印网格不完整，请重试。');
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buffer, 8, vertices * 3), 3));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(buffer, 8 + vertices * 12), 1));
  if (geometry.index.array.some(i => i >= vertices) || !geometry.attributes.position.array.every(Number.isFinite)) {
    throw new Error('打印网格坐标无效，请重试。');
  }
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  return geometry;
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

export function meshForDownload(solid, scale, format) {
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('请检查打印尺寸。');
  if (format === '3mf') return threeMF(solid,scale);
  if (format !== 'stl') throw new Error('请选择 STL 或 3MF。');
  const mesh = new THREE.Mesh(solid);
  mesh.scale.setScalar(scale);
  mesh.updateMatrixWorld();
  try {
    return new STLExporter().parse(mesh, { binary: true });
  } finally {
    mesh.material.dispose();
  }
}

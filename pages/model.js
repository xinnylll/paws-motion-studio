// Local files must be self-contained. Inspect the JSON chunk before the loader
// gets a URL, so a dropped GLB cannot cause external texture or buffer requests.
export async function localModel(file) {
  if (!file || !/\.glb$/i.test(file.name)) throw new Error('请选择一个 GLB 文件。');
  if (file.size > 150 * 1024 * 1024) throw new Error('请选择 150 MB 以内的 GLB。');
  const view = new DataView(await file.slice(0, 20).arrayBuffer());
  if (view.byteLength !== 20 || view.getUint32(0,true) !== 0x46546c67 ||
    view.getUint32(4,true) !== 2 || view.getUint32(8,true) !== file.size ||
    view.getUint32(16,true) !== 0x4e4f534a) throw new Error('无法读取文件，请使用 GLB 2.0。');
  const length = view.getUint32(12,true);
  if (!length || length % 4 || length > file.size - 20 || length > 16 * 1024 * 1024) {
    throw new Error('模型描述不完整或过大。');
  }
  const json = await file.slice(20, 20 + length).text();
  let info;
  try { info = JSON.parse(json); } catch { throw new Error('无法读取模型描述。'); }
  if (info?.asset?.version !== '2.0' || !info.meshes?.length) throw new Error('模型中找不到网格。');
  for (const entry of [...(info.buffers ?? []), ...(info.images ?? [])]) {
    if ('uri' in entry && (typeof entry.uri !== 'string' || !/^data:/i.test(entry.uri))) {
      throw new Error('模型引用了外部文件。请将贴图和网格嵌入 GLB 后重新打开。');
    }
  }
  // Use a content fingerprint for pose storage. File paths never leave the device.
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const id = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2,'0')).join('');
  return { title:file.name.slice(0,-4) || '本地模型', id, url:URL.createObjectURL(file), local:true };
}

export function geometryStats(root) {
  let vertices = 0, faces = 0;
  const bones = new Set(), textures = new Set();
  root.traverseVisible(obj => {
    if (!obj.isMesh) return;
    const {index, attributes} = obj.geometry;
    vertices += attributes.position.count;
    faces += (index ?? attributes.position).count / 3;
    if (obj.isSkinnedMesh) obj.skeleton.bones.forEach(bone => bones.add(bone));
    for (const mat of [obj.material].flat()) if (mat?.map) textures.add(mat.map);
  });
  return {vertices, faces, joints:bones.size, textures:textures.size};
}

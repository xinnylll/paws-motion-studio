import { BufferGeometry, BufferAttribute, Vector3 } from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { capture, meshForDownload } from './print-mesh.js';
import { readableClip } from './motion-library.js';

const $ = id => document.getElementById(id);

// Keep the posed surface. Weld seams for indexed 3MF, centre in XY and put
// the lowest point on the build plate. Solid repair stays in the local app.
export function posedSurface(root) {
  const flat = new BufferGeometry();
  flat.setAttribute('position', new BufferAttribute(capture(root),3));
  const geometry = mergeVertices(flat, 1e-7);
  flat.dispose();
  geometry.computeBoundingBox();
  const box = geometry.boundingBox, centre = box.getCenter(new Vector3());
  const size = box.getSize(new Vector3());
  const longest = Math.max(size.x, size.y, size.z);
  if (!(longest > 0 && Number.isFinite(longest))) {
    geometry.dispose();
    throw new Error('当前模型尺寸无效。');
  }
  geometry.translate(-centre.x, -centre.y, -box.min.z);
  return {geometry, longest};
}

export function setupExport(viewer, updatePlayback, status) {
  const dialog = $('export-dialog');
  const length = $('length-mm');
  let pose;
  $('print-pose').onclick = () => {
    if (!viewer.root) return;
    viewer.playing = false;
    updatePlayback();
    const name = viewer.action
      ? readableClip(viewer.sourceClip.name) + ' · ' + viewer.action.time.toFixed(2) + ' s'
      : '静止姿势';
    $('export-info').textContent = $('asset-title').textContent + ' · ' + name;
    status($('export-error'));
    dialog.showModal();
  };
  $('close-export').onclick = () => dialog.close();
  dialog.onclose = () => {
    pose?.geometry.dispose();
    pose = undefined;
  };
  for (const format of ['stl', '3mf']) {
    $('print-' + format).onclick = () => {
      if (!length.reportValidity()) return;
      try {
        status($('export-error'));
        pose ??= posedSurface(viewer.root);
        const data = meshForDownload(pose.geometry, length.valueAsNumber / pose.longest, format);
        const link = document.createElement('a');
        const url = URL.createObjectURL(new Blob([data], {type:'model/' + format}));
        link.href = url;
        link.download = 'PAWS-' + (viewer.action ? Math.round(viewer.action.time * 1000) + 'ms-' : '')
          + length.valueAsNumber + 'mm.' + format;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      } catch (error) {
        status($('export-error'),error.message,true);
      }
    };
  }
}

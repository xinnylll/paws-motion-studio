export function thumbnail(viewer) {
  if (!viewer.root) return '';
  const source = viewer.renderer.domElement;
  if (!source.width || !source.height) return '';
  const tile = document.createElement('canvas');
  tile.width = 176;
  tile.height = 136;
  const ctx=tile.getContext('2d');
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--stage').trim() || '#f1efe9';
  ctx.fillRect(0,0,tile.width,tile.height);
  // Capture only the active version even when the viewer is in split mode.
  const helper = viewer.skeleton;
  const visible = helper?.visible;
  if (helper) helper.visible = false;
  const layer = viewer.inspection?.layer, overlay = layer?.visible;
  if (layer) layer.visible = false;
  try {
    viewer.renderer.render(viewer.scene,viewer.camera);
    const scale = Math.max(tile.width/source.width,tile.height/source.height);
    const w = source.width*scale, h = source.height*scale;
    ctx.drawImage(source,(tile.width-w)/2,(tile.height-h)/2,w,h);
    return tile.toDataURL('image/webp',.83);
  } finally {
    if (helper) helper.visible = visible;
    if (layer) layer.visible = overlay;
    viewer.repaint = true;
  }
}

const $ = id => document.getElementById(id);
const stages = {complete:'已完成', model_ready:'待确认模型', model_approved:'待绑骨',
  rig_ready:'待确认蒙皮', rig_approved:'待套用动作', failed:'未完成'};
const methodNames = {local:'本地精修',replay:'建议复筛',manual:'手动调整',ai:'自动校正',reference:'保留原版'};
const sourceNames = {photo:'照片生成',demo:'示例犬',import:'导入模型'};

export function defaultName(row) {
  return row.name || (sourceNames[row.kind] || '模型') + ' · ' + row.id.slice(0,6);
}

export function historyInfo(row) {
  const label = row.reviewed ? '已校准' : methodNames[row.method];
  const date = new Date(row.updated).toLocaleString('zh-CN', {
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false,
  });
  const count = row.clipCount ? row.clipCount + ' 个动作'
    : row.triangles ? row.triangles.toLocaleString('zh-CN') + ' 个三角面' : '';
  return [date, label && !row.name?.includes(label) && label, count].filter(Boolean).join(' · ');
}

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

export function rememberThumbnail(viewer, row) {
  if (!row) return;
  try {
    const key = 'paws-thumb-'+row.id;
    if (localStorage.getItem(key)) return;
    const data = thumbnail(viewer);
    if (!data) return;
    localStorage.setItem(key,data);
    if (row.kind === 'demo') localStorage.setItem('paws-thumb-demo',data);
  } catch { /* The preview still works when browser storage is full. */ }
}

function getThumbnail(row) {
  const fallback = row.kind === 'demo' ? '/img/poodle.png' : '/img/polaroid.png';
  try {
    const data = localStorage.getItem('paws-thumb-'+row.id) ||
      (row.kind === 'demo' && localStorage.getItem('paws-thumb-demo'));
    if (data && /^data:image\/(webp|png);base64,/.test(data)) return data;
  } catch {}
  return fallback;
}

function tool(label,id) {
  const button = document.createElement('button');
  button.className = 'icon-button';
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label',label);
  button.innerHTML = '<svg aria-hidden="true"><use href="#' + id + '"/></svg>';
  return button;
}

export function setupHistory(api, getJob, status, onProfileChange) {
  const list = $('history-list'), dialog = $('history-dialog'), search = $('history-search');
  let rows = [], saving = false;
  function draw() {
    const term = search.value.trim().toLowerCase();
    const items = rows.filter(row => (!$('history-only').checked || row.favorite)
      && [defaultName(row), row.id, row.parentId, methodNames[row.method], sourceNames[row.kind]]
        .some(field => field?.toLowerCase().includes(term)));
    list.replaceChildren(...items.map(entry));
    if (!items.length) list.textContent = rows.length ? '没有符合条件的模型。' : '暂无历史模型。';
  }
  async function save(row,patch) {
    if (saving) return;
    saving = true;
    status($('history-status'));
    try {
      const saved = await api('/api/jobs/'+row.id+'/profile',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(patch)});
      Object.assign(row,saved);
      if (row.id === getJob()?.id) {
        Object.assign(getJob(),saved);
        onProfileChange?.();
      }
      rows.sort((a,b) => Number(b.favorite)-Number(a.favorite) || b.updated-a.updated);
      draw();
    } catch (e) {
      status($('history-status'),e.message,true);
    } finally { saving = false; }
  }
  function edit(row,box) {
    const form = document.createElement('form');
    const field = document.createElement('input');
    field.maxLength = 40;
    field.value = defaultName(row);
    field.required = true;
    field.setAttribute('aria-label','模型名称');
    const ok = tool('保存名称','check');
    ok.type = 'submit';
    const cancel = tool('取消重命名','x');
    cancel.onclick = draw;
    form.onsubmit = e => { e.preventDefault(); void save(row,{name:field.value}); };
    field.onkeydown = e => {
      if (e.key === 'Escape') { e.preventDefault(); draw(); }
    };
    form.append(field,ok,cancel);
    box.replaceChildren(form);
    field.select();
  }
  function entry(row) {
    const box = document.createElement('div');
    box.className = 'history-row';
    const link = document.createElement('a');
    link.href = '?job=' + encodeURIComponent(row.id);
    if (row.id === getJob()?.id) link.setAttribute('aria-current','page');
    const thumb = new Image();
    thumb.alt = '';
    thumb.src = getThumbnail(row);
    const title = document.createElement('div');
    title.textContent = defaultName(row);
    const details = document.createElement('small');
    details.textContent = historyInfo(row);
    link.title = [defaultName(row), '任务编号 ' + row.id, row.parentId && '来源 ' + row.parentId]
      .filter(Boolean).join('\n');
    title.append(details);
    const state = document.createElement('span');
    state.textContent = stages[row.stage] || '处理中';
    link.append(thumb,title,state);
    const favorite = tool((row.favorite ? '取消收藏 ' : '收藏 ')+defaultName(row),'bookmark');
    favorite.setAttribute('aria-pressed',String(!!row.favorite));
    favorite.onclick = () => save(row,{favorite:!row.favorite});
    const rename = tool('重命名 '+defaultName(row),'pencil');
    rename.onclick = () => edit(row,box);
    box.append(link);
    if (row.audited && !row.reviewed && row.stage === 'complete') {
      const compare = document.createElement('a');
      compare.className = 'history-compare';
      compare.href = link.href + '&inspect=chest';
      compare.textContent = '看对比';
      compare.setAttribute('aria-label','查看蒙皮对比 ' + defaultName(row));
      compare.title = '并排查看优化前后的同一帧';
      box.append(compare);
    }
    box.append(favorite, rename);
    return box;
  }
  $('history-close').onclick = () => dialog.close();
  $('history-open').onclick = async () => {
    rows = [];
    search.value = '';
    $('history-only').checked = false;
    status($('history-status'));
    list.textContent = '正在读取本机任务…';
    dialog.showModal();
    search.focus();
    try {
      rows = await api('/api/jobs');
      draw();
    } catch (error) { list.textContent = error.message; }
  };
  search.oninput = $('history-only').onchange = draw;
}

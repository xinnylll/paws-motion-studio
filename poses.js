import { thumbnail } from './thumbnail.js';
import { readableClip } from './motion-library.js';
import { rangeLabels } from './playback.js';

const $ = id => document.getElementById(id);
function storageRead(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}
function vector(value) {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

function poseLabel(pose) {
  return readableClip(pose.clip) + ' · ' + pose.time.toFixed(2) + ' s';
}

export function poseDetail(pose) {
  const details = [];
  if (pose.name !== poseLabel(pose)) details.push(poseLabel(pose));
  if (Number.isFinite(pose.inPoint)) details.push('起点 ' + pose.inPoint.toFixed(2) + ' s');
  if (Number.isFinite(pose.outPoint)) details.push('终点 ' + pose.outPoint.toFixed(2) + ' s');
  if (pose.correctives === false) details.push('未开启形态键');
  return details.join(' · ');
}

export function snapshot(viewer) {
  return {
    clip:viewer.sourceClip.name, time:viewer.action.time, correctives:viewer.correctives,
    camera:viewer.camera.position.toArray(), target:viewer.controls.target.toArray(),
    inPoint:viewer.inPoint, outPoint:viewer.outPoint, speed:viewer.speed, loop:viewer.loop,
  };
}

export function restoreTime(viewer, pose) {
  const length = viewer.sourceClip.duration;
  const a = pose.inPoint, b = pose.outPoint;
  viewer.inPoint = Number.isFinite(a) && a >= 0 && a < length ? a : null;
  viewer.outPoint = Number.isFinite(b) && b > (viewer.inPoint ?? 0) && b <= length ? b : null;
  viewer.speed = [.25,.5,1,1.5,2].includes(pose.speed) ? pose.speed : 1;
  viewer.loop = pose.loop !== false;
  viewer.playing = false;
  viewer.setTime(Number.isFinite(pose.time) ? pose.time : 0);
  if (vector(pose.camera) && vector(pose.target)) {
    viewer.camera.position.fromArray(pose.camera);
    viewer.controls.target.fromArray(pose.target);
    viewer.controls.update();
  }
}

export class PoseBook {
  constructor(viewer, setClip, refreshAudit, updatePlayback, status) {
    Object.assign(this,{viewer,setClip,refreshAudit,updatePlayback,status});
    $('pose-save').onclick = () => this.save();
    $('poses-open').onclick = () => {
      viewer.playing = false;
      updatePlayback();
      this.read();
      this.draw();
      $('pose-undo').hidden = true;
      status($('pose-error'));
      $('poses-dialog').showModal();
    };
    $('poses-close').onclick = () => $('poses-dialog').close();
    window.addEventListener('pagehide',() => this.remember());
  }

  remember() {
    if (!this.asset || !this.viewer.action) return;
    try { localStorage.setItem('paws-frame:'+this.asset, JSON.stringify(snapshot(this.viewer))); }
    catch { /* Browsing still works in private or read-only storage. */ }
  }

  open(url, restore) {
    this.asset = url;
    this.key = 'paws-poses:'+url;
    this.read();
    $('pose-flash').hidden = true;
    if (restore) this.restore(storageRead('paws-frame:'+url,null));
  }

  read() {
    const stored = storageRead(this.key,[]);
    this.items = Array.isArray(stored) ? stored.filter(item => item && typeof item.name === 'string'
      && typeof item.clip === 'string' && Number.isFinite(item.time)) : [];
    $('pose-count').textContent = this.items.length;
    $('pose-count').hidden = !this.items.length;
  }

  commit(items) {
    const inDialog = $('poses-dialog').open;
    try {
      localStorage.setItem(this.key,JSON.stringify(items));
      this.items = items;
      $('pose-count').textContent = items.length;
      $('pose-count').hidden = !items.length;
      if (inDialog) this.draw();
      return true;
    } catch {
      this.status($(inDialog ? 'pose-error' : 'pose-flash'),'无法保存，请检查浏览器存储空间。',true);
      return false;
    }
  }

  restore(pose) {
    if (!pose) return false;
    const {viewer} = this;
    const id = viewer.clips.findIndex(c => c.name === pose.clip);
    if (id < 0) {
      this.status($('pose-error'),'当前模型中找不到这个动作。',true);
      return false;
    }
    viewer.correctives = !viewer.correctiveCount || pose.correctives !== false;
    $('corrective-toggle').checked = viewer.correctives;
    if (!viewer.correctives && viewer.mode !== 'single') void viewer.compare(null,'single');
    this.setClip(id);
    restoreTime(viewer,pose);
    $('angle').value = 'auto';
    $('speed').value = String(viewer.speed === .25 ? '.25' : viewer.speed === .5 ? '.5' : viewer.speed);
    $('loop').checked = viewer.loop;
    rangeLabels(viewer);
    this.refreshAudit();
    this.updatePlayback();
    return true;
  }

  save() {
    const {viewer} = this;
    if (!this.asset || !viewer.action) return;
    viewer.playing = false;
    this.updatePlayback();
    this.read();
    const pose = snapshot(viewer);
    const old = this.items.find(p => p.clip === pose.clip && Math.abs(p.time-pose.time) < 1e-5
      && p.correctives === pose.correctives);
    const label = poseLabel(pose);
    const item = {...pose,name:old?.name || label, image:thumbnail(viewer)};
    clearTimeout(this.timer);
    if (this.commit([item, ...this.items.filter(p => p !== old)])) {
      this.status($('pose-flash'),old ? '已更新这帧的视角和区间' : '已收藏 '+label);
      this.timer = setTimeout(() => this.status($('pose-flash')),2400);
      this.remember();
    }
  }

  draw() {
    const list = $('pose-list');
    list.replaceChildren();
    if (!this.items.length) list.textContent = '在时间轴选一帧，点「存姿势」添加到这里。';
    this.items.forEach((item,index) => {
      const box = document.createElement('article');
      const view = document.createElement('button');
      view.className = 'pose-view';
      view.title = '回到 ' + item.name;
      const img = new Image();
      img.alt = view.title;
      img.src = /^data:image\/(webp|png);base64,/.test(item.image) ? item.image : './img/poodle.png';
      view.append(img);
      const info = document.createElement('div');
      const title = document.createElement('input');
      title.className = 'note-input';
      title.value = item.name;
      title.title = readableClip(item.clip) + ' · ' + item.time.toFixed(3) + ' s';
      title.maxLength = 32;
      title.setAttribute('aria-label','姿势名称 '+(index+1));
      title.onchange = () => {
        const name = title.value.trim();
        if (!name || name === item.name) { title.value = item.name; return; }
        const updated = this.items.map(p => p === item ? {...p,name} : p);
        try {
          localStorage.setItem(this.key,JSON.stringify(updated));
          item.name = name;
          img.alt = view.title = '回到 '+name;
          updateNote();
        } catch { title.value = item.name; this.status($('pose-error'),'无法保存名称。',true); }
      };
      title.onkeydown = e => {if (e.key === 'Enter') title.blur();};
      const note = document.createElement('p');
      note.className = 'review-note';
      const updateNote = () => {
        note.textContent = poseDetail(item);
        note.hidden = !note.textContent;
      };
      updateNote();
      info.append(title,note);
      const print = document.createElement('button');
      print.className = 'pill-button';
      print.textContent = '打印';
      const remove = document.createElement('button');
      remove.className = 'pill-button';
      remove.textContent = '移除';
      view.onclick = () => {
        if (!this.restore(item)) return;
        $('poses-dialog').close();
        this.remember();
      };
      print.onclick = () => {
        view.click();
        if (!$('poses-dialog').open) $('print-pose').click();
      };
      remove.onclick = () => {
        const previous = this.items;
        if (!this.commit(previous.filter(p => p !== item))) return;
        const undo = $('pose-undo');
        undo.hidden = false;
        undo.querySelector('button').onclick = () => {
          if (this.commit(previous)) undo.hidden = true;
        };
      };
      box.append(view,info,print,remove);
      list.append(box);
    });
  }
}

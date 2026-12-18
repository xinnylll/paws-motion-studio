import * as THREE from 'three';
import { sampleRig } from './pose-preview.js';

// Leave enough room for the last timestamp even if the clip ends just
// past a regular tick. Short loops still have useful sub-second markings.
export function ticksFor(duration, width) {
  if (!(duration > 0 && width > 0)) return [{time:0, percent:0, label:'0 s'}];
  const step = 65 * duration / width;
  const unit = 10 ** Math.floor(Math.log10(step));
  const interval = [1, 2, 2.5, 5, 10].find(k => k * unit >= step) * unit;
  const parts = interval === unit * 2 ? 4 : 5;
  const ticks = [];
  for (let i = 0; i * interval / parts < duration - 1e-6; i++) {
    const time = i * interval / parts;
    const left = (1 - time / duration) * width;
    if (left < 9) break;
    const visible = i === 0 || (i % parts === 0 && left > 52);
    ticks.push({time, percent:100 * time / duration, label:visible ? Number(time.toFixed(3)) + ' s' : ''});
  }
  ticks.push({time:duration, percent:100, label:Number(duration.toFixed(2)) + ' s'});
  return ticks;
}

export function stripTimes(duration, count) {
  // A sample represents the centre of its own slice, not the leading edge.
  return Array.from({length:count}, (_, i) => duration * (i + .5) / count);
}

const tileW = 184, tileH = 156;
export function stripLayout(width,height) {
  const count = Math.max(5, Math.min(22, Math.round(width / Math.min(98, height*1.2))));
  const slot = width / count;
  const scale = Math.min(slot / tileW, height / tileH);
  return {count,slot,w:tileW*scale,h:tileH*scale};
}

// Keep every sample centred on its time slice when the dock changes aspect.
// Scaling a single long image to fit would stretch short or very wide clips.
function paint(canvas,sheet) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const {count,slot,w,h} = stripLayout(width,height);
  if (sheet.width !== count*tileW) return;
  const scale = Math.min(2, tileH/height);
  canvas.width = Math.round(width*scale);
  canvas.height = Math.round(height*scale);
  const ctx = canvas.getContext('2d');
  // WebGL returns the lowest row first.
  ctx.setTransform(canvas.width/width,0,0,-canvas.height/height,0,canvas.height);
  for (let i=0; i<count; i++) {
    ctx.drawImage(sheet,i*tileW,0,tileW,tileH, i*slot+(slot-w)/2,(height-h)/2,w,h);
  }
}

async function renderStrip(viewer, clip, count, cancelled) {
  const {renderer} = viewer;
  const rig = sampleRig(viewer, clip);
  const scene = new THREE.Scene();
  const y = (viewer.modelHeight || 2) * .49;
  const theta = viewer.angle ?? 1.15;
  const half = Math.max(1.26, y * 1.24);
  const w = half * tileW / tileH;
  const camera = new THREE.OrthographicCamera(-w, w, half, -half, .01, 25);
  camera.position.set(Math.sin(theta)*6, y + .95, Math.cos(theta)*6);
  camera.lookAt(0, y, 0);
  scene.background = new THREE.Color(0xf1efe9);
  scene.add(rig.root, viewer.shadow.clone());
  for (const light of viewer.scene.children.filter(o => o.isLight)) scene.add(light.clone());
  const target = new THREE.WebGLRenderTarget(tileW, tileH, {colorSpace:THREE.SRGBColorSpace});
  const pixels = new Uint8Array(tileW * tileH * 4);
  const sheet = document.createElement('canvas');
  sheet.width = tileW * count;
  sheet.height = tileH;
  const ctx = sheet.getContext('2d');
  const image = new ImageData(new Uint8ClampedArray(pixels.buffer), tileW, tileH);
  try {
    for (const [index,t] of stripTimes(clip.duration, count).entries()) {
      if (cancelled()) return;
      rig.seek(t);
      const previous = renderer.getRenderTarget();
      try {
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
      } finally {
        renderer.setRenderTarget(previous);
      }
      await renderer.readRenderTargetPixelsAsync(target, 0, 0, tileW, tileH, pixels);
      if (cancelled()) return;
      ctx.putImageData(image, index * tileW, 0);
    }
    return sheet;
  } finally {
    rig.dispose();
    target.dispose();
  }
}

export class Filmstrip {
  constructor(viewer, track) {
    this.viewer = viewer;
    this.track = track;
    this.ruler = track.querySelector('#ruler');
    this.canvas = track.querySelector('#filmstrip');
    this.tip = track.querySelector('#scrub-time');
    this.cache = new Map();
    this.observer = new ResizeObserver(() => this.layout());
    this.observer.observe(this.canvas);
    viewer.onClipChange = clip => {
      this.clip = clip;
      this.tip.hidden = true;
      if (!clip) this.cache.clear();
      this.layout();
    };
    const hover = e => {
      if (!this.clip || !this.canvas.clientWidth || !this.clip.duration) return;
      const {left,width} = track.getBoundingClientRect();
      const x = THREE.MathUtils.clamp(e.clientX - left, 0, width);
      this.tip.style.left = THREE.MathUtils.clamp(x, 46, width-46) + 'px';
      this.tip.textContent = (this.clip.duration * x / width).toFixed(2) + ' s';
      this.tip.hidden = false;
    };
    track.addEventListener('pointermove',hover);
    track.addEventListener('pointerleave',() => { this.tip.hidden = true; });
    track.addEventListener('pointercancel',() => { this.tip.hidden = true; });
  }

  layout() {
    const {clip,canvas} = this;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!clip || !width || !height) {
      this.pending = null;
      this.display = null;
      this.ruler.replaceChildren();
      canvas.width = 1;
      return;
    }
    const {count} = stripLayout(width,height);
    const key = clip.uuid + ':' + count;
    this.ruler.replaceChildren(...ticksFor(clip.duration, width).map(tick => {
      const el = document.createElement('i');
      el.style.left = tick.percent + '%';
      if (tick.label) {
        el.className = 'major';
        const label = document.createElement('span');
        label.textContent = tick.label;
        el.append(label);
      }
      return el;
    }));
    if (key === this.display && !this.cache.has(key)) return;
    this.display = key;
    this.pending = null;
    if (this.cache.has(key)) { paint(canvas,this.cache.get(key)); return; }
    canvas.width = 1;
    const request = this.pending = {};
    const cancelled = () => request !== this.pending;
    requestAnimationFrame(async () => {
      if (cancelled()) return;
      try {
        const sheet = await renderStrip(this.viewer, clip, count, cancelled);
        if (!sheet || cancelled()) return;
        if (this.cache.size >= 5) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(key,sheet);
        paint(canvas,sheet);
      } catch (error) {
        // Never block keyboard scrubbing or motion playback if GPU readback fails.
        if (!cancelled()) console.warn('无法生成动作缩略图', error);
      }
    });
  }
}

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { Inspection } from './inspection.js';
import { RigOverlay } from './rig-overlay.js';
import { compareFrame, motionBounds } from './pose-preview.js';

function softShadow() {
  const texture = document.createElement('canvas');
  texture.width = texture.height = 128;
  const context = texture.getContext('2d');
  const gradient = context.createRadialGradient(64, 64, 6, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(74, 56, 36, .55)');
  gradient.addColorStop(.55, 'rgba(74, 56, 36, .24)');
  gradient.addColorStop(1, 'rgba(74, 56, 36, 0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 128, 128);
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 3.1), new THREE.MeshBasicMaterial({
    map: new THREE.CanvasTexture(texture), transparent: true, depthWrite: false,
  }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -.007;
  return shadow;
}

function boneByName(root, name) {
  return root.getObjectByName(name) || root.getObjectByName(name.replaceAll('.', ''));
}

export class DogViewer {
  constructor(container, onFrame) {
    this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.8));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.3;
    this.renderer.domElement.setAttribute('aria-label', '可旋转的犬类 3D 模型');
    container.append(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(34, 1, .03, 50);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.enablePan = false;
    this.controls.minDistance = 1.6;
    this.controls.maxDistance = 12;
    this.controls.maxPolarAngle = Math.PI * .48;
    this.controls.addEventListener('change', () => { this.repaint = true; });

    const light = new THREE.DirectionalLight(0xffede0, 2.5);
    light.position.set(2, 5, 3);
    const rim = new THREE.DirectionalLight(0xd8ece4, 2.0);
    rim.position.set(-3, 2, -3);
    this.scene.add(light, rim, new THREE.HemisphereLight(0xfbf1e6, 0x54463b, 2.3));

    const desktop = this.desktop = window.matchMedia('(width > 900px)');
    const grid = new THREE.GridHelper(52, 104, 0xb4a385, 0xc6b89c);
    grid.material.transparent = true;
    grid.material.opacity = .6;
    grid.material.depthWrite = false;
    grid.position.y = -.018;
    this.scene.fog = new THREE.Fog(0xf1e7d2, 8, 24);
    const updateFloor = () => {
      grid.material.opacity = desktop.matches ? .43 : .6;
      const color = grid.geometry.getAttribute('color');
      const line = new THREE.Color(desktop.matches ? 0xbabbb3 : 0xc6b89c);
      for (let i=0; i<color.count; i++) color.setXYZ(i,line.r,line.g,line.b);
      color.needsUpdate = true;
      this.scene.fog.color.set(desktop.matches ? 0xf1efe9 : 0xf1e7d2);
      this.scene.fog.near = desktop.matches ? 5 : 8;
      this.scene.fog.far = desktop.matches ? 12 : 24;
      this.repaint = true;
    };
    updateFloor();
    desktop.addEventListener('change',updateFloor);
    this.shadow = softShadow();
    this.shadow.visible = false;
    this.scene.add(grid, this.shadow);

    const draco = new DRACOLoader().setDecoderPath(new URL('./vendor/three/examples/jsm/libs/draco/gltf/', import.meta.url).href);
    this.loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
    this.clips = [];
    this.lastTime = performance.now();
    this.requestId = 0;
    this.playing = false;
    this.speed = 1;
    this.loop = true;
    this.divider = .5;
    this.mode = 'single';
    this.motionBounds = new WeakMap();
    this.container = container;
    this.resetView();

    new ResizeObserver(() => {
      const { clientWidth: width, clientHeight: height } = container;
      if (width && height) {
        this.renderer.setSize(width, height, false);
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
        this.repaint = true;
        if (!this.root) this.resetView();
      }
    }).observe(container);

    this.renderer.setAnimationLoop((time) => {
      const delta = Math.min(Math.max(0, time - this.lastTime) / 1000, .05);
      this.lastTime = time;
      if (this.playing) this.advance(delta);
      this.controls.update();
      if (!this.repaint && !this.dirty) return;
      this.render();
      if (this.action) onFrame(this.action.time, this.action.getClip().duration);
    });
  }

  advance(delta) {
    if (!this.action) return;
    const end = this.outPoint ?? this.sourceClip.duration;
    const start = this.inPoint ?? 0;
    let t = Math.max(this.action.time,start) + delta*this.speed;
    if (t >= end) {
      if (this.loop && end > start) t = start + (t-start) % (end-start);
      else { t = end; this.playing = false; }
    }
    this.setTime(t);
  }

  setTime(t) {
    this.action.time = THREE.MathUtils.clamp(t,0,this.sourceClip.duration);
    this.mixer.update(0);
    const other = this.other;
    if (other?.action) {
      other.action.time = Math.min(other.action.getClip().duration, this.action.time);
      other.mixer.update(0);
    }
    this.dirty = true;
  }

  render() {
    const {renderer, scene, camera, other, mode} = this;
    const comparing = Boolean(other && mode !== 'single');
    const heat = this.filter && !this.playing;
    if (heat && this.dirty && this.inspection) {
      const after = this.inspection.inspect(this.filter);
      const before = comparing ? other.inspection.inspect(this.filter) : null;
      this.onInspect?.(before, after);
      this.dirty = false;
    }
    if (!heat) this.inspection?.hide();
    this.dirty = this.repaint = false;
    if (!comparing) {
      renderer.render(scene,camera);
      return;
    }
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    const side = mode === 'side';
    const mid = Math.round(w*(side ? .5 : this.divider));
    const saved = this.skeleton?.visible;
    if (saved && !other.skeleton) {
      other.skeleton = new RigOverlay(other.root);
      other.skeleton.highlight(this.surfaceMode === 'weights' ? this.bone : null);
      scene.add(other.skeleton);
    }
    const zoom = camera.zoom;
    renderer.setScissorTest(true);
    if (side) {
      camera.aspect = mid/h;
      if (this.desktop.matches) {
        const {zoom:fit,offset} = compareFrame(this.boundsForMotion(),mid,h);
        camera.zoom *= fit;
        camera.setViewOffset(mid,h,0,Math.round(offset),mid,h);
      } else {
        camera.zoom *= Math.min(1, camera.aspect / .94);
        camera.updateProjectionMatrix();
      }
    }
    for (const left of [true,false]) {
      this.root.visible = !left;
      other.root.visible = left;
      if (this.skeleton) this.skeleton.visible = !left && saved;
      if (other.skeleton) other.skeleton.visible = left && saved;
      if (this.inspection.layer) this.inspection.layer.visible = !left && Boolean(heat);
      if (other.inspection.layer) other.inspection.layer.visible = left && Boolean(heat);
      const x = left ? 0 : mid, width = left ? mid : w-mid;
      if (side) renderer.setViewport(x,0,width,h);
      renderer.setScissor(x,0,width,h);
      renderer.render(scene,camera);
    }
    renderer.setScissorTest(false);
    renderer.setViewport(0,0,w,h);
    if (side) {
      camera.aspect = w/h;
      camera.zoom = zoom;
      camera.clearViewOffset();
    }
  }

  boundsForMotion() {
    const clip = this.sourceClip;
    if (!clip || !this.homeCamera) return null;
    if (!this.motionBounds.has(clip)) {
      try {
        this.motionBounds.set(clip,motionBounds(this,clip,this.homeCamera));
      } catch (error) {
        this.motionBounds.set(clip,null);
        console.warn('无法估计动作范围，已使用默认视角。',error);
      }
    }
    return this.motionBounds.get(clip);
  }

  async compare(url, mode) {
    if (mode === 'single') {
      this.mode = mode;
      if (this.other) {
        this.other.root.visible = false;
        this.other.inspection.hide();
      }
      this.dirty = true;
      return;
    }
    if (!this.other) {
      const request = this.requestId;
      const gltf = await this.loader.loadAsync(url);
      const root = gltf.scene;
      if (request !== this.requestId) { this.disposeModel(root); return; }
      const clips = new Map(gltf.animations.map(c => [c.name,c]));
      if (this.clips.some(c => !clips.has(c.name) || Math.abs(clips.get(c.name).duration-c.duration) > .001)) {
        this.disposeModel(root);
        throw new Error('前后动作时长不同，无法同步对比。');
      }
      root.scale.copy(this.root.scale);
      root.position.copy(this.root.position);
      root.traverse(obj => { if (obj.isSkinnedMesh) obj.frustumCulled = false; });
      this.other = {root, clips, mixer:new THREE.AnimationMixer(root), inspection:new Inspection(this.scene,root)};
      this.scene.add(root);
      this.syncClip();
      this.other.inspection.showMaterial(this.surfaceMode,this.bone);
    }
    this.mode = mode;
    this.dirty = true;
  }

  syncClip() {
    if (!this.other || !this.action) return;
    const {clips,mixer} = this.other;
    mixer.stopAllAction();
    const action = mixer.clipAction(clips.get(this.sourceClip.name));
    this.other.action = action;
    action.reset().setLoop(THREE.LoopOnce,1).play();
    action.clampWhenFinished = true;
    action.paused = true;
    action.time = this.action.time;
    mixer.update(0);
  }

  setSurface(mode, bone) {
    this.repaint = true;
    this.surfaceMode = mode;
    this.bone = bone;
    this.inspection?.showMaterial(mode,bone);
    this.other?.inspection.showMaterial(mode,bone);
    this.markJoint(this.editingJoint);
  }

  markJoint(name) {
    this.editingJoint = name;
    const selected = name || (this.surfaceMode === 'weights' ? this.bone : null);
    this.skeleton?.highlight(selected);
    this.other?.skeleton?.highlight(selected);
    this.repaint = true;
  }

  viewFrom(side) {
    if (side === 'auto') return this.resetView();
    const theta = (this.angle ?? 1.04) - 1.04 + ({front:0,side:Math.PI/2,back:Math.PI}[side] ?? 0);
    this.controls.target.set(0,(this.modelHeight || 2)*.48,0);
    this.camera.position.set(Math.sin(theta)*5.25,this.controls.target.y+.15,Math.cos(theta)*5.25);
    this.controls.update();
  }

  focusProblem() {
    const focus = this.mode === 'single' ? this.inspection?.focus :
      this.other?.inspection.focus || this.inspection?.focus;
    if (!focus) return;
    const offset = this.camera.position.clone().sub(this.controls.target).setLength(2.35);
    this.controls.target.copy(focus);
    this.camera.position.copy(focus).add(offset);
    this.controls.update();
  }

  resetView() {
    const aspect = this.container.clientWidth / Math.max(1, this.container.clientHeight);
    const zoom = aspect < 1.12 && !(this.desktop.matches && this.clips.length) ? 1.14 : 1;
    const angle = (this.angle ?? 1.15) - (this.desktop.matches && this.root ? .23 : 0);
    const centerY = this.modelHeight == null ? .9 : this.modelHeight * .48;
    this.camera.position.set(Math.sin(angle) * 5.16 * zoom, centerY + 1.26 * zoom, Math.cos(angle) * 5.16 * zoom);
    this.controls.target.set(0, centerY, 0);
    this.controls.update();
    this.homeCamera = this.camera.clone();
  }

  async load(url, onProgress) {
    const request = ++this.requestId;
    const gltf = await this.loader.loadAsync(url, onProgress);
    if (request !== this.requestId) {
      this.disposeModel(gltf.scene);
      return false;
    }
    this.removeModel();
    this.root = gltf.scene;
    this.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.root, true);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const scale = 2.32 / Math.max(size.x, size.y, size.z, .001);
    this.modelHeight = size.y * scale;
    this.root.scale.setScalar(scale);
    this.root.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
    this.root.updateMatrixWorld(true);
    this.scene.add(this.root);
    this.shadow.visible = true;
    let skin;
    this.root.traverse((obj) => {
      if (!obj.isSkinnedMesh) return;
      obj.frustumCulled = false;
      skin = obj;
      const names = Object.keys(obj.morphTargetDictionary || {});
      this.correctiveCount = Math.max(this.correctiveCount, names.filter(n => n.startsWith('PAWS_')).length);
    });
    this.skeleton = skin ? new RigOverlay(this.root) : null;
    if (this.skeleton) this.scene.add(this.skeleton);
    const head = boneByName(this.root, 'head.x');
    const root = boneByName(this.root, 'root.x');
    if (head && root) {
      const front = head.getWorldPosition(new THREE.Vector3()).sub(root.getWorldPosition(new THREE.Vector3()));
      this.angle = Math.atan2(front.x, front.z) + 1.04;
    } else {
      this.angle = 1.15;
    }
    this.action = null;
    this.playing = false;
    this.clips = gltf.animations;
    this.mixer = new THREE.AnimationMixer(this.root);
    if (skin) {
      try { this.inspection = new Inspection(this.scene,this.root); }
      catch (error) { console.warn('Skin diagnostics unavailable',error); }
    }
    this.repaint = true;
    this.resetView();
    return true;
  }

  clear() {
    this.requestId++;
    this.removeModel();
  }

  removeModel() {
    this.onClipChange?.(null);
    this.repaint = true;
    this.inspection?.dispose();
    this.inspection = null;
    if (this.other) {
      if (this.other.skeleton) {
        this.scene.remove(this.other.skeleton);
        this.other.skeleton.dispose();
      }
      this.other.inspection.dispose();
      this.other.mixer.stopAllAction();
      this.other.mixer.uncacheRoot(this.other.root);
      this.scene.remove(this.other.root);
      this.disposeModel(this.other.root);
      this.other = null;
    }
    this.filter = null;
    this.editingJoint = null;
    this.mode = 'single';
    this.surfaceMode = 'texture';
    this.inPoint = this.outPoint = null;
    this.mixer?.stopAllAction();
    if (this.root) {
      this.mixer.uncacheRoot(this.root);
      this.scene.remove(this.root);
      this.disposeModel(this.root);
    }
    if (this.skeleton) {
      this.scene.remove(this.skeleton);
      this.skeleton.dispose();
    }
    this.root = this.skeleton = this.mixer = this.action = null;
    this.sourceClip = null;
    this.correctiveCount = 0;
    this.correctives = true;
    this.plainClips = new WeakMap();
    this.clips = [];
    this.playing = false;
    this.modelHeight = undefined;
    this.shadow.visible = false;
  }

  disposeModel(root) {
    const textures = new Set();
    const materials = new Set();
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.geometry?.dispose();
      if (obj.isSkinnedMesh) obj.skeleton.dispose();
      for (const material of [].concat(obj.material || [])) {
        materials.add(material);
        for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
      }
    });
    for (const texture of textures) texture.dispose();
    for (const material of materials) material.dispose();
  }

  select(clip, play) {
    if (this.sourceClip !== clip) this.inPoint = this.outPoint = null;
    this.mixer.stopAllAction();
    this.sourceClip = clip;
    if (!this.correctives && !this.plainClips.has(clip)) {
      const tracks = clip.tracks.filter(t => !t.name.endsWith('.morphTargetInfluences'));
      this.plainClips.set(clip, new THREE.AnimationClip(clip.name, clip.duration, tracks));
    }
    this.action = this.mixer.clipAction(this.correctives ? clip : this.plainClips.get(clip));
    const times = new Set([0, clip.duration]);
    for (const track of clip.tracks) for (const time of track.times) times.add(time);
    this.frames = [...times].sort((a, b) => a - b);
    this.action.reset().setLoop(THREE.LoopOnce,1).play();
    this.action.clampWhenFinished = true;
    this.action.paused = true;
    this.playing = play;
    this.mixer.update(0);
    this.syncClip();
    this.onClipChange?.(this.action.getClip());
    this.dirty = true;
  }

  seek(part) {
    if (!this.action) return;
    this.playing = false;
    this.setTime(part * this.action.getClip().duration);
  }

  stepFrame(direction) {
    if (!this.action) return;
    const t = this.action.time;
    const duration = this.action.getClip().duration;
    const at = direction < 0 ? this.frames.findLast(x => x < t - 1e-5) ?? 0
      : this.frames.find(x => x > t + 1e-5) ?? duration;
    this.seek(duration ? at / duration : 0);
  }
}

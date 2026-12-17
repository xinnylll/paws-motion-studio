import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

function softShadow() {
  const texture = document.createElement('canvas');
  texture.width = texture.height = 128;
  const context = texture.getContext('2d');
  const gradient = context.createRadialGradient(64, 64, 6, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(9, 13, 11, .85)');
  gradient.addColorStop(.55, 'rgba(9, 13, 11, .40)');
  gradient.addColorStop(1, 'rgba(9, 13, 11, 0)');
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

    const light = new THREE.DirectionalLight(0xffede0, 2.5);
    light.position.set(2, 5, 3);
    const rim = new THREE.DirectionalLight(0xd8ece4, 2.0);
    rim.position.set(-3, 2, -3);
    this.scene.add(light, rim, new THREE.HemisphereLight(0xfbf1e6, 0x54463b, 2.3));

    const grid = new THREE.GridHelper(52, 104, 0x9a8270, 0x6f5d4f);
    grid.material.transparent = true;
    grid.material.opacity = .25;
    grid.material.depthWrite = false;
    grid.position.y = -.018;
    this.scene.fog = new THREE.FogExp2(0x30261f, .105);
    this.shadow = softShadow();
    this.shadow.visible = false;
    this.scene.add(grid, this.shadow);

    const draco = new DRACOLoader().setDecoderPath('/vendor/three/examples/jsm/libs/draco/gltf/');
    this.loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
    this.clips = [];
    this.lastTime = performance.now();
    this.requestId = 0;
    this.playing = false;
    this.container = container;
    this.resetView();

    new ResizeObserver(() => {
      const { clientWidth: width, clientHeight: height } = container;
      if (width && height) {
        this.renderer.setSize(width, height, false);
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
        if (!this.root) this.resetView();
      }
    }).observe(container);

    this.renderer.setAnimationLoop((time) => {
      const delta = Math.min(Math.max(0, time - this.lastTime) / 1000, .05);
      this.lastTime = time;
      if (this.playing) this.mixer?.update(delta);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      if (this.action) onFrame(this.action.time, this.action.getClip().duration);
    });
  }

  resetView() {
    const aspect = this.container.clientWidth / Math.max(1, this.container.clientHeight);
    const zoom = aspect < 1.12 ? 1.14 : 1;
    const angle = this.angle ?? 1.15;
    const centerY = this.modelHeight == null ? .9 : this.modelHeight * .48;
    this.camera.position.set(Math.sin(angle) * 5.16 * zoom, centerY + 1.26 * zoom, Math.cos(angle) * 5.16 * zoom);
    this.controls.target.set(0, centerY, 0);
    this.controls.update();
  }

  async load(url) {
    const request = ++this.requestId;
    const gltf = await this.loader.loadAsync(url);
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
    this.skeleton = skin ? new THREE.SkeletonHelper(this.root) : null;
    if (this.skeleton) {
      this.skeleton.material.depthTest = false;
      this.skeleton.renderOrder = 9;
      this.skeleton.visible = false;
      this.scene.add(this.skeleton);
    }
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
    this.resetView();
    return true;
  }

  clear() {
    this.requestId++;
    this.removeModel();
  }

  removeModel() {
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
    this.action.reset().play();
    this.playing = play;
    this.mixer.update(0);
  }

  seek(part) {
    if (!this.action) return;
    this.playing = false;
    this.action.time = THREE.MathUtils.clamp(part, 0, 1) * this.action.getClip().duration;
    this.mixer.update(0);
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

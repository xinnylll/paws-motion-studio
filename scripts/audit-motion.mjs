// Audit the GLB that the browser will actually load. Run off the HTTP thread.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AnimationMixer, LoopOnce, LoadingManager } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { PosedMesh } from '../public/posed-mesh.js';
import { inspectGlb } from './glb.mjs';

const rate = 24;
const sums = ['collapsed','chest','stretched','crossings','chestCrossings','compression','chestCompression','loss'];

export async function openAnimation(file, reference) {
  const gltf = await inspectGlb(file);
  if (gltf.buffers?.length !== 1 || gltf.buffers[0].uri || !gltf.animations?.length) {
    throw new Error('Expected a locally baked animation');
  }
  delete gltf.images;
  delete gltf.textures;
  delete gltf.materials;
  for (const mesh of gltf.meshes) for (const part of mesh.primitives) delete part.material;
  const data = await readFile(file);
  const bin = 20 + data.readUInt32LE(12);
  if (data.toString('ascii',bin+4,bin+8) !== 'BIN\0') throw new Error('Missing GLB binary chunk');
  gltf.buffers[0].uri = 'data:application/octet-stream;base64,' + data.toString('base64', bin+8);
  const manager = new LoadingManager();
  manager.setURLModifier(url => {
    if (!url.startsWith('data:application/octet-stream;base64,')) throw new Error('External asset');
    return url;
  });
  globalThis.ProgressEvent ??= class {};
  const {scene, animations} = await new GLTFLoader(manager).parseAsync(JSON.stringify(gltf),'');
  const mesh = new PosedMesh(scene, reference?.region);
  if (reference) {
    const {faces,rest} = mesh.check;
    for (let i=0; i<faces.length; i++) for (let k=0; k<3; k++) {
      if (Math.abs(rest[3*faces[i]+k] - reference.rest[3*reference.faces[i]+k]) > 1e-5) {
        throw new Error('Rest surfaces do not match');
      }
    }
  }
  return {mesh, animations, mixer:new AnimationMixer(scene)};
}

function totals() {
  return {frames:0, contactFrames:0, peakAcceleration:0, ...Object.fromEntries(sums.map(k => [k,0]))};
}

function record(row, sample) {
  row.frames++;
  if (sample.crossings != null) row.contactFrames++;
  for (const name of sums) row[name] += sample[name] ?? 0;
}

function finish(row) {
  for (const key of ['loss', 'compression', 'chestCompression']) row[key] /= row.frames;
  return row;
}

export function audit(model, progress = () => {}) {
  const {mesh, animations, mixer} = model;
  const all = totals(), clips = [];
  const every = mesh.check.flags.length <= 30000;
  let floorDrift = 0;
  let low = Infinity;
  for (let i = 1; i < mesh.check.rest.length; i += 3) low = Math.min(low, mesh.check.rest[i]);
  for (const clip of animations) {
    const row = {...totals(), name:clip.name, worst:{}};
    const action = mixer.clipAction(clip).reset().setLoop(LoopOnce,1);
    action.clampWhenFinished = true;
    action.play();
    const last = Math.round(clip.duration * rate);
    if (!Number.isFinite(last) || last < 0 || last>100000) throw new Error('Invalid duration');
    // Normalized RMS second difference. Reset at every clip boundary so a
    // change of action is never counted as a sudden jump within a motion.
    let previous = new Float32Array(mesh.positions.length), older = previous.slice();
    for (let frame=0; frame<=last; frame++) {
      action.time = Math.min(clip.duration, frame/rate);
      mixer.update(0);
      const contacts = every || frame === last || frame % Math.max(1, Math.ceil(last/6)) === 0;
      const sample = mesh.measure(contacts);
      if (frame > 1) {
        let sum = 0;
        for (let i = 0; i < previous.length; i++) {
          const dd = mesh.positions[i] - 2 * previous[i] + older[i];
          sum += dd*dd;
        }
        const rms = Math.sqrt(3 * sum / previous.length);
        row.peakAcceleration = Math.max(row.peakAcceleration, rms);
        all.peakAcceleration = Math.max(all.peakAcceleration, rms);
      }
      older.set(mesh.positions);
      [older,previous] = [previous,older];
      let bottom = Infinity;
      for (let k = 1; k < mesh.positions.length; k += 3) bottom = Math.min(bottom,mesh.positions[k]);
      floorDrift = Math.max(floorDrift, Math.abs(bottom-low));
      record(row,sample);
      record(all,sample);
      for (const key of ['collapsed','chest','stretched','crossings','chestCrossings','loss']) {
        if (sample[key] != null && (!row.worst[key] || sample[key] > row.worst[key].value)) {
          row.worst[key] = {frame, value:sample[key]};
        }
      }
    }
    clips.push(finish(row));
    mixer.stopAllAction();
    progress(clips.length/animations.length);
  }
  return {version:2, fps:rate, faces:mesh.check.flags.length, chestFaces:mesh.check.region.reduce((a,b)=>a+b,0),
    floorDrift, ...finish(all), clips};
}

export async function compareFiles(before, after, progress) {
  const reference = await openAnimation(before);
  const candidate = await openAnimation(after, reference.mesh.check);
  const baseline = audit(reference, part => progress?.(part/2));
  const result = audit(candidate, part => progress?.(.5+part/2));
  return {before:baseline, after:result};
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [before,after,out] = process.argv.slice(2);
  const results = await compareFiles(before,after,value=>console.log('PAWS_AUDIT',Math.round(100*value)));
  await writeFile(out, JSON.stringify(results));
}

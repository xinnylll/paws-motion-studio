import express from 'express';
import multer from 'multer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspectGlb } from './scripts/glb.mjs';
import { plateOptions } from './public/print-options.js';
import { chooseExport, improvesMotion } from './scripts/quality.mjs';
import { loadKey, saveKey } from './scripts/tripo-key.mjs';
import { requestReview, reviewModel, ReviewError, validateMoves } from './scripts/review.mjs';

const root = import.meta.dirname;
const data = resolve(process.env.PAWS_DATA_DIR || join(root, '.data'));
const blender = process.env.BLENDER_BIN || 'C:/Program Files/Blender Foundation/Blender 5.2/blender.exe';
const addon = process.env.QAR_ROOT || 'D:/sw/quadruped_auto_rig';
const library = process.env.QAR_LIBRARY || 'D:/sw/beagle_retarget_work/animation_library/贵宾犬_Beagle_动作库.blend';
const demoSource = process.env.PAWS_DEMO_SOURCE || 'D:/sw/poodle+dog+3d+model1019/tripo_convert_553ec948-5811-462c-a6e6-6f971a856d76.fbx';
const demoOutput = join(data, 'demo.glb');
const tripoBase = 'https://openapi.tripo3d.com/v3';
const model = process.env.TRIPO_MODEL || 'v3.1-20260211';
const port = Number(process.env.PORT || 4317);
const maxImageBytes = 20 * 1024 * 1024;
const views = ['front', 'left', 'back', 'right'];
const terminal = new Set(['failed', 'cancelled', 'banned', 'expired', 'unknown']);
const runningStages = new Set(['uploading', 'generating', 'rigging', 'refining', 'animating']);
const invalidImage = '请上传 JPEG 或 PNG 格式的图片，每张不超过 20 MB。';
await mkdir(data, { recursive: true });

async function restoreKey(provider, fallback) {
  const saved = await loadKey(data, provider).catch(() => {
    console.warn('Could not restore saved key for ' + provider);
    return '';
  });
  return saved || fallback?.trim() || '';
}
let apiKey = await restoreKey('tripo', process.env.TRIPO_API_KEY);
let reviewKey = await restoreKey('168hours', process.env.PAWS_168HOURS_KEY);
let savingReviewKey = false;
let savingTripoKey = false;
let activeJob = null;

class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function readyToRig() {
  return existsSync(blender) && existsSync(library) && existsSync(join(addon, 'quadruped_auto_rig', 'core.py'));
}

function jobFolder(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new RequestError('找不到这个任务。', 404);
  return join(data, id);
}

async function loadJob(id) {
  try {
    return JSON.parse(await readFile(join(jobFolder(id), 'job.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new RequestError('找不到这个任务。', 404);
  }
}

async function saveJob(job, patch) {
  const folder = jobFolder(job.id);
  const temporary = join(folder, 'job.tmp');
  await writeFile(temporary, JSON.stringify({ ...job, ...patch }));
  // A Windows file reader can briefly hold the previous status during a poll.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, join(folder, 'job.json'));
      Object.assign(job, patch);
      return;
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
      await sleep(30 * (attempt + 1));
    }
  }
}

function present(job) {
  const folder = jobFolder(job.id);
  const raw = existsSync(join(folder, 'source.glb'));
  const rigged = existsSync(join(folder, 'rigged.glb')) && existsSync(join(folder, 'rigged.blend'));
  const reviewed = statSync(join(folder, 'reviewed.glb'), { throwIfNoEntry: false });
  const restart = job.id !== activeJob && runningStages.has(job.stage);
  const interruptedReview = restart && job.stage === 'refining' && rigged;
  const failedStage = restart ? job.stage : job.failedStage;
  const canResume = !interruptedReview && (restart || job.stage === 'failed') && (
    failedStage === 'animating' ? rigged && readyToRig() :
    failedStage === 'rigging' ? raw && readyToRig() :
    raw || Boolean(job.taskId && apiKey) || (job.kind === 'demo' && existsSync(blender))
  );
  return {
    id: job.id, kind: job.kind, clipCount: job.clipCount, triangles: job.triangles,
    stage: interruptedReview ? 'rig_ready' : restart ? 'failed' : job.stage, progress: job.progress,
    joints: job.joints, weights: job.weights, draftWeights: job.draftWeights, review: job.review, approvedDraft: job.approvedDraft,
    correctives: job.correctives, audit: job.audit, substage: job.substage,
    parentId: job.parentId, name: job.name, method: job.method, canReplay: canReplay(job),
    favorite: Boolean(job.favorite),
    referenceUrl: job.audit?.accepted && !reviewed && existsSync(join(folder,'reference.glb'))
      ? `/api/jobs/${job.id}/reference.glb` : null,
    skinReviewed: Boolean(job.skinReviewed),
    reviewRound: job.reviewRound, reviewLimit: job.reviewLimit, passes: job.passes,
    refinedUrl: job.revision ? `/api/jobs/${job.id}/${job.revision}.glb` : null,
    failedStage, modelApproved: Boolean(job.modelApproved || job.stage === 'complete'),
    rigApproved: Boolean(job.rigApproved || job.stage === 'complete'),
    message: interruptedReview ? '校正已中断，请检查当前骨架后再决定是否重试。' :
      restart ? '本地服务已重启。可以继续上次的处理。' : job.message,
    canResume,
    sourceUrl: raw ? `/api/jobs/${job.id}/source.glb` : null,
    riggedUrl: rigged ? `/api/jobs/${job.id}/rigged.glb` : null,
    resultUrl: job.stage === 'complete' ? `/api/jobs/${job.id}/animated.glb` : null,
    reviewedUrl: reviewed?.isFile() ? `/api/jobs/${job.id}/reviewed.glb?v=${Math.floor(reviewed.mtimeMs)}` : null,
  };
}

async function tripo(path, key, options = {}) {
  const { headers, ...request } = options;
  let response;
  try {
    response = await fetch(tripoBase + path, {
      ...request, headers: { ...headers, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(45000), redirect: 'error',
    });
  } catch {
    throw new RequestError('暂时连不上 Tripo，请检查本机网络。', 503);
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.code !== 0) {
    if (response.status === 402 || result?.code === 2010) {
      throw new RequestError('Tripo 账号余额不足。充值后可重新提交照片。', 402);
    }
    if (response.status === 401 || response.status === 403) {
      throw new RequestError('Tripo 拒绝了请求，请检查密钥和账号权限。', response.status);
    }
    const code = Number.isInteger(result?.code) ? `，错误码 ${result.code}` : '';
    throw new RequestError(`Tripo 请求失败（HTTP ${response.status}${code}）。`, response.status >= 400 ? response.status : 502);
  }
  return result.data;
}

function imageInfo(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return ['png', 'image/png'];
  if (buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return ['jpg', 'image/jpeg'];
  throw new RequestError(invalidImage);
}

async function upload(file, key) {
  const [extension, mime] = imageInfo(file.buffer);
  const body = new FormData();
  body.set('file', new Blob([file.buffer], { type: mime }), `reference.${extension}`);
  const result = await tripo('/files', key, { method: 'POST', body });
  if (!result?.file_token) throw new RequestError('Tripo 上传成功后没有返回文件编号。', 502);
  return result.file_token;
}

async function newTask(job, files, key) {
  const inputs = [];
  for (const { fieldname, ...file } of files) {
    const token = await upload(file, key);
    inputs.push({ [fieldname]: token });
    await saveJob(job, { progress: Math.round(100 * inputs.length / files.length) });
  }
  const multi = inputs.length > 1;
  const body = {
    model, face_limit: 30000, texture: true, pbr: true,
    ...(multi ? { inputs } : { input: Object.values(inputs[0])[0] }),
  };
  await saveJob(job, { stage: 'generating', progress: 0 });
  const result = await tripo(`/generation/${multi ? 'multiview' : 'image'}-to-model`, key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!result?.task_id) throw new RequestError('Tripo 没有返回任务编号。', 502);
  await saveJob(job, { taskId: result.task_id });
}

async function waitForModel(job, key) {
  const deadline = Date.now() + 18 * 60 * 1000;
  let failures = 0;
  while (Date.now() < deadline) {
    let task;
    try {
      task = await tripo(`/tasks/${encodeURIComponent(job.taskId)}`, key);
      failures = 0;
    } catch (error) {
      if ((error.status !== 429 && error.status < 500) || ++failures >= 5) throw error;
      await sleep(4000 * failures);
      continue;
    }
    if (task?.status === 'success') {
      if (!task.output?.model_url) throw new RequestError('Tripo 任务完成，但未返回模型链接。', 502);
      return task.output.model_url;
    }
    if (terminal.has(task?.status)) {
      await saveJob(job, { taskId: null });
      throw new RequestError(`Tripo 任务已结束（${task.status}）。`, 422);
    }
    const progress = Math.min(99, Math.max(0, Number(task?.progress) || 0));
    if (progress !== job.progress) await saveJob(job, { progress });
    await sleep(3500);
  }
  throw new RequestError('Tripo 仍在处理。点击继续处理可查询原任务。', 504);
}

async function downloadGlb(url, output) {
  if (new URL(url).protocol !== 'https:') throw new RequestError('Tripo 返回了无效的下载链接。', 502);
  const temporary = output + '.part';
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok || !response.body || !response.url.startsWith('https://')) throw new Error('Download failed');
    let bytes = 0;
    const limit = new Transform({ transform(chunk, encoding, done) {
      bytes += chunk.length;
      if (bytes > 150 * 1024 * 1024) done(new Error('Model is too large'));
      else done(null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(temporary));
    await inspectGlb(temporary);
    await rename(temporary, output);
  } catch {
    throw new RequestError('下载 Tripo 原始 GLB 失败。可以用同一个任务重新下载。', 502);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function runBlender(job, phase, source, output, stem = 'rigged') {
  const folder = jobFolder(job.id);
  const temporary = join(folder, 'export.glb');
  const temporaryBlend = join(folder, 'export.blend');
  const reference = phase === 'animate' && stem === 'reference';
  const log = createWriteStream(join(folder, reference ? 'reference.log' : `${phase}.log`));
  const blenderProfile = join(data, 'blender-profile');
  await mkdir(blenderProfile, { recursive: true });
  await Promise.all([rm(temporary, { force: true }), rm(temporaryBlend, { force: true })]);
  const { TRIPO_API_KEY, OPENAI_API_KEY, PAWS_168HOURS_KEY, ...environment } = process.env;
  const binding = phase === 'rig' || phase === 'refine';
  const child = spawn(blender, [
    '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
    '--python', join(root, 'scripts', 'rig.py'), '--', '--stage', phase, addon, library, source, temporary,
    ...(binding ? [temporaryBlend, stem] : []),
    ...(phase === 'refine' ? [join(folder, stem + '-moves.json')] : []),
    ...(phase === 'animate' ? [reference && !job.referenceEnhanced ? 'reference' : 'surface', temporaryBlend] : []),
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...environment, BLENDER_USER_RESOURCES: blenderProfile, PYTHONUTF8: '1' } });
  let progressWrites = Promise.resolve();
  let expectedClips;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    log.write(line + '\n');
    const match = /^PAWS_PROGRESS (rigging|refining|animating) (\d+)$/.exec(line);
    if (match && match[1] === job.stage) {
      const raw = Number(match[2]);
      const progress = phase !== 'animate' ? raw : Math.round(reference ? raw*.22 : 22 + raw*.42);
      if (progress !== job.progress) progressWrites = progressWrites.then(() => saveJob(job, { progress }));
    }
    const result = /^PAWS_RESULT (\{.*\})$/.exec(line);
    if (result) expectedClips = JSON.parse(result[1]).clips;
  });
  child.stderr.on('data', (line) => log.write(line));
  const timer = setTimeout(() => child.kill(), (phase === 'animate' ? 25 : 12) * 60 * 1000);
  try {
    const code = await new Promise((done, reject) => {
      child.once('error', reject);
      child.once('close', done);
    });
    await progressWrites;
    if (code !== 0) throw new Error(`Blender exit ${code}`);
    const glb = await inspectGlb(temporary);
    if (!glb.meshes?.length || (phase !== 'source' && !glb.skins?.length)) throw new Error('Model or skeleton missing');
    if (phase === 'animate' && (!expectedClips || glb.animations?.length !== expectedClips)) {
      throw new Error('Animation clips missing');
    }
    if (phase === 'animate') {
      const path = join(folder, 'export.correctives.json');
      const report = JSON.parse(await readFile(path, 'utf8'));
      if (report.count && glb.animations.some(clip => !report.clips[clip.name] ||
          !clip.channels.some(channel => channel.target.path === 'weights'))) {
        throw new Error('Corrective animation missing');
      }
      await rename(path, join(folder, stem + '.correctives.json'));
      await rename(temporaryBlend, join(folder, stem + '.blend'));
    }
    if (binding) await rename(temporaryBlend, join(folder, stem + '.blend'));
    await rename(temporary, output);
    return expectedClips;
  } catch (error) {
    log.write(String(error) + '\n');
    const message = {source: 'Blender 没能打开示例模型。', rig: '绑骨失败。请检查模型是否站立且四肢分开。', animate: '套用动作失败。可以重试当前步骤。'};
    throw new RequestError(message[phase] || '校正未通过骨架或蒙皮检查。已保留上次结果，可减小幅度再试。', 422);
  } finally {
    clearTimeout(timer);
    log.end();
    await Promise.all([rm(temporary, { force: true }), rm(temporaryBlend, { force: true })]);
  }
}

async function readRig(folder, stem) {
  return JSON.parse(await readFile(join(folder, stem + '.json'), 'utf8'));
}

// A replay is only valid on the very same pre-review binding. Never pass
// landmarks from a different dog, or even an earlier topology, to this path.
function canReplay(job) {
  const step = job.passes?.[0], edits = job.review?.edits;
  return Boolean(job.stage === 'complete' && !job.approvedDraft && job.passes?.length === 1 &&
    step?.accepted && !job.review?.moves?.length && Array.isArray(edits) && edits.length &&
    Math.abs(step.before - job.draftWeights?.deformation?.loss) < 1e-9 &&
    edits.every(e => job.joints?.includes(e.source) && job.joints.includes(e.target) &&
      Array.isArray(e.center) && e.center.length === 3 && e.center.every(Number.isFinite) &&
      Number.isFinite(e.fraction) && e.fraction > 0 && e.fraction <= .55 &&
      Number.isFinite(e.radius) && e.radius >= .05 && e.radius <= .2));
}

async function polish(job, edits = []) {
  const folder = jobFolder(job.id);
  const revision = 'polished-' + randomUUID();
  const plan = { moves:[], edits, polish:!edits.length };
  await writeFile(join(folder, revision + '-moves.json'), JSON.stringify(plan));
  await runBlender(job, 'refine', join(folder, 'rigged.blend'), join(folder, revision + '.glb'), revision);
  const { weights } = await readRig(folder, revision);
  const before = job.draftWeights.deformation, after = weights.deformation;
  const ok = improvesMotion(before, after);
  const method = edits.length ? 'replay' : 'local';
  const summary = ok ? (edits.length ? '已在原网格上重新筛选上次 AI 的权重建议。' : '已根据动作中的局部挤压重新分配蒙皮权重。')
    : '局部复测没有改善，保留原权重。';
  await saveJob(job, {method, weights:ok ? weights : job.draftWeights, revision:ok ? revision : null,
    review:{...plan, summary}, referenceStem:'rigged'});
}

async function auditExport(job) {
  const folder = jobFolder(job.id);
  const report = join(folder,'motion-audit.json');
  const { TRIPO_API_KEY, OPENAI_API_KEY, PAWS_168HOURS_KEY, ...env } = process.env;
  const proc = spawn(process.execPath, [join(root,'scripts','audit-motion.mjs'),
    join(folder,'reference.glb'), join(folder,'candidate.glb'), report],
    {windowsHide:true, timeout:30*60*1000, stdio:['ignore','pipe','pipe'], env});
  const log = createWriteStream(join(folder,'audit.log'));
  let written = Promise.resolve();
  createInterface({input:proc.stdout}).on('line', line => {
    log.write(line + '\n');
    const match = /^PAWS_AUDIT (\d+)$/.exec(line);
    if (match) {
      const progress = 62 + Math.round(Number(match[1])*.37);
      if (progress > job.progress) written = written.then(() => saveJob(job,{progress}));
    }
  });
  proc.stderr.on('data',chunk => log.write(chunk));
  try {
    const code = await new Promise((done, reject) => {
      proc.once('error',reject);
      proc.once('close',done);
    });
    await written;
    if (code !== 0) throw new RequestError('导出的动画未能完成逐帧复测。已保留原模型，可以重试。',422);
    const result = JSON.parse(await readFile(report,'utf8'));
    return {...result, ...chooseExport(result.before,result.after)};
  } finally {
    log.end();
  }
}

async function animate(job) {
  const folder = jobFolder(job.id);
  const stem = job.approvedDraft ? 'rigged' : job.revision || 'rigged';
  // Explicit manual edits are the baseline for later automatic work.
  const reference = job.approvedDraft ? 'rigged' : job.referenceStem || (job.review?.moves?.length ? stem : 'rigged');
  await saveJob(job, {substage:'reference', progress:1});
  if (!job.reuseAnimation) {
    await runBlender(job,'animate',join(folder,reference+'.blend'),join(folder,'reference.glb'),'reference');
  }
  await saveJob(job, {substage:'surface',progress:22});
  const clipCount = await runBlender(job,'animate',join(folder,stem+'.blend'),join(folder,'candidate.glb'),'candidate');
  await saveJob(job, {substage:'audit',progress:62});
  const audit = await auditExport(job);
  const winner = audit.accepted ? 'candidate' : 'reference';
  const correctives = JSON.parse(await readFile(join(folder,winner+'.correctives.json'),'utf8'));
  // The job is not downloadable until all files for the winning version exist.
  for (const ext of ['.glb','.correctives.json','.blend']) {
    const src = join(folder,winner+ext);
    if (ext === '.blend' && !existsSync(src)) continue;
    if (winner === 'candidate') await rename(src,join(folder,'animated'+ext));
    else await copyFile(src,join(folder,'animated'+ext));
  }
  // Keep rig preview, future copies, and download on the same winning skin.
  let selection = {};
  if (!audit.accepted && reference !== stem) {
    const {weights} = await readRig(folder,reference);
    selection = {approvedDraft:reference === 'rigged', weights,
      revision:reference === 'rigged' ? null : reference,
      method:job.referenceMethod || 'reference', passes:[],
      review:{moves:[], summary:'新版本未通过动画复测，已保留原蒙皮。'}};
  }
  await saveJob(job, {stage:'complete', progress:100, substage:null, clipCount, audit, correctives, ...selection});
}

async function refine(job, manual) {
  const folder = jobFolder(job.id);
  let stem = job.revision || 'rigged';
  let snapshot = await readRig(folder, stem);
  const key = reviewKey;
  async function render(plan, prefix = 'adjusted') {
    const revision = prefix + '-' + randomUUID();
    await writeFile(join(folder, revision + '-moves.json'), JSON.stringify(plan));
    await runBlender(job, 'refine', join(folder, stem + '.blend'), join(folder, revision + '.glb'), revision);
    return { revision, data: await readRig(folder, revision) };
  }
  const ready = { stage: 'rig_ready', progress: 100, reviewRound: null };
  if (manual) {
    const { revision, data } = await render(manual);
    return saveJob(job, { ...ready, revision, weights: data.weights, review: manual, passes: [],
      referenceStem:revision, referenceEnhanced:false, method:'manual', reuseAnimation:false });
  }
  // Re-score older rigs before comparing. Never compare a 6-clip loss to the full library.
  if (snapshot.weights.deformation?.version !== 2 || !existsSync(join(folder, 'geometry.json'))) {
    const prepared = await render({ moves: [], edits: [] }, 'prepared');
    stem = prepared.revision;
    snapshot = prepared.data;
  }
  const passes = [];
  // A new AI pass must beat the most recently confirmed local or manual
  // solution with the same surface correction, not just the original draft.
  const referenceStem = stem, referenceMethod = job.method || 'reference';
  const limit = job.reviewLimit || 1;
  for (let attempt = 1; attempt <= limit; attempt++) {
    await saveJob(job, { reviewRound: attempt, progress: 10, passes });
    const before = snapshot.weights.deformation;
    const review = await requestReview(folder, stem, snapshot, key);
    const pass = { before: before.loss, accepted: false };
    passes.push(pass);
    if (!review.moves.length && !review.edits.length) {
      pass.reason = '没有新建议';
      break;
    }
    await saveJob(job, { progress: 55 });
    let plan = review;
    let result;
    try {
      result = await render(plan);
    } catch (error) {
      if (!review.moves.length || !review.edits.length) throw error;
    }
    if (review.moves.length && review.edits.length &&
        (!result || !improvesMotion(before, result.data.weights.deformation))) {
      plan = { ...review, moves: [], summary: '保留关节位置，仅调整蒙皮。' };
      result = await render(plan);
    }
    const after = result.data.weights.deformation;
    pass.after = after.loss;
    if (!improvesMotion(before, after)) {
      pass.reason = '未通过动作复测，保留原版';
      break;
    }
    pass.accepted = true;
    stem = result.revision;
    snapshot = result.data;
    // Checkpoint each improvement so timeouts in later rounds keep the best rig.
    await saveJob(job, { revision: stem, weights: snapshot.weights, review: plan, passes, method:'ai',
      referenceStem, referenceMethod, referenceEnhanced:true });
    if ((before.loss - after.loss) / before.loss < .001) break;
  }
  if (!passes.some(p => p.accepted) && stem.startsWith('prepared-')) {
    Object.assign(ready, { revision: stem, weights: snapshot.weights, review: null });
  }
  await saveJob(job, { ...ready, passes });
}

async function run(job, phase, files, key, manual) {
  try {
    const folder = jobFolder(job.id);
    const source = join(folder, 'source.glb');
    if (phase === 'source') {
      if (!existsSync(source)) {
        if (job.kind === 'demo') await runBlender(job, 'source', demoSource, source);
        else if (job.kind === 'import') {
          const pending = source + '.part';
          await writeFile(pending, files[0].buffer);
          try {
            const model = await inspectGlb(pending);
            const resources = [...(model.buffers || []), ...(model.images || [])];
            if (!model.meshes?.length || model.skins?.length || model.animations?.length ||
                resources.some(item => item.uri && !item.uri.startsWith('data:'))) throw new Error();
          } catch {
            await rm(pending, { force: true });
            throw new RequestError('请导入贴图内嵌、未绑骨且没有动画的 GLB。');
          }
          await rename(pending, source);
        } else {
          if (!job.taskId) await newTask(job, files, key);
          await downloadGlb(await waitForModel(job, key), source);
        }
      }
      const glb = await inspectGlb(source);
      const primitives = glb.meshes?.flatMap(mesh => mesh.primitives) || [];
      const triangles = primitives.reduce((total, part) => {
        const count = glb.accessors?.[part.indices ?? part.attributes?.POSITION]?.count;
        if (!Number.isInteger(count) || count < 3) return total;
        if (part.mode === 5 || part.mode === 6) return total + count - 2;
        return total + ((part.mode ?? 4) === 4 ? Math.floor(count / 3) : 0);
      }, 0);
      if (!triangles) throw new RequestError('没有找到可用的三角网格，请检查原始模型。');
      await saveJob(job, { stage: 'model_ready', progress: 100, triangles });
    } else if (phase === 'rig') {
      await runBlender(job, 'rig', source, join(folder, 'rigged.glb'));
      const { bones, weights } = await readRig(folder, 'rigged');
      await saveJob(job, {progress:92, joints:Object.keys(bones), weights, draftWeights:weights});
      await polish(job);
      await saveJob(job, {stage:'rig_ready',progress:100});
    } else if (phase === 'refine') {
      await refine(job, manual);
    } else {
      if (job.substage === 'polish') await polish(job,job.replayEdits);
      await animate(job);
    }
  } catch (error) {
    if (phase === 'refine') {
      const message = error instanceof RequestError || error instanceof ReviewError ? error.message : '校正失败，请检查本地文件。';
      await saveJob(job, { stage: 'rig_ready', message, progress: 0, reviewRound: null });
      return;
    }
    await saveJob(job, {
      stage: 'failed', failedStage: job.stage,
      message: error instanceof RequestError ? error.message : '本地处理失败。请检查服务和输出目录。',
    });
  } finally {
    activeJob = null;
  }
}

function launch(job, phase, files = [], manual) {
  activeJob = job.id;
  void run(job, phase, files, apiKey, manual).catch(error => console.error('Could not save job status.', error.code));
}

function checkAvailable() {
  if (activeJob) throw new RequestError('当前已有任务正在处理。', 409);
}

async function createJob(kind, files = []) {
  checkAvailable();
  const id = randomUUID();
  activeJob = id;
  const job = { id, kind, stage: kind === 'demo' ? 'generating' : 'uploading', progress: 0 };
  try {
    await mkdir(jobFolder(id));
    await saveJob(job, {});
  } catch (error) {
    activeJob = null;
    throw error;
  }
  launch(job, 'source', files);
  return present(job);
}

async function optimizeCopy(parent, replay) {
  checkAvailable();
  if (parent.stage !== 'complete' || !readyToRig() || !parent.joints?.length || !parent.correctives) {
    throw new RequestError('这份旧工程缺少可复测的动作或骨架，请从原模型重新绑骨。',409);
  }
  if (replay && !canReplay(parent)) throw new RequestError('没有与该网格匹配的单轮权重建议。',409);
  const source = jobFolder(parent.id);
  const stem = replay || parent.approvedDraft ? 'rigged' : parent.revision || 'rigged';
  const id = randomUUID(), folder = jobFolder(id);
  activeJob = id;
  try {
    const {bones,weights} = await readRig(source,stem);
    if (weights.deformation?.version !== 2) throw new RequestError('这份旧工程需要从原模型重新绑骨。',409);
    await mkdir(folder);
    for (const file of ['source.glb','geometry.json']) await copyFile(join(source,file),join(folder,file));
    for (const ext of ['.blend','.glb','.json','-poses.json']) {
      await copyFile(join(source,stem+ext), join(folder,'rigged'+ext));
    }
    if (!replay) {
      for (const ext of ['.glb','.correctives.json','.blend']) {
        const file = join(source,'animated'+ext);
        if (ext !== '.blend' || existsSync(file)) await copyFile(file, join(folder,'reference'+ext));
      }
    }
    const job = {id, parentId:parent.id, kind:parent.kind, triangles:parent.triangles, joints:Object.keys(bones),
      name:(parent.name || (parent.kind === 'demo' ? '示例犬' : '模型')).slice(0,32) + (replay ? ' · 建议复筛' : ' · 本地精修'),
      stage:'animating', substage:'polish', progress:0, modelApproved:true, rigApproved:true,
      draftWeights:weights, weights, reuseAnimation:!replay, replayEdits:replay ? parent.review.edits : []};
    await saveJob(job,{});
    launch(job,'animate');
    return present(job);
  } catch (error) {
    activeJob = null;
    if (error.code === 'ENOENT') throw new RequestError('以前的工程文件不完整，请从原始模型重新绑骨。',409);
    throw error;
  }
}

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  const host = req.get('host') || '';
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return res.sendStatus(403);
  if (req.get('origin') && req.get('origin') !== `http://${host}`) return res.sendStatus(403);
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.json({ limit: '4kb' }));

let printing = false;
app.post('/api/print', express.raw({ type: 'application/octet-stream', limit: '9mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length < 144 || req.body.length % 36) {
    throw new RequestError('请重新选择要打印的姿势。');
  }
  let options;
  try {
    options = plateOptions(req.query.base, decodeURIComponent(req.get('X-PAWS-Name') || ''), req.get('X-PAWS-Date'));
  } catch (error) {
    throw new RequestError(error instanceof URIError ? '请检查名字。' : error.message);
  }
  if (!existsSync(blender)) throw new RequestError('未找到本机 Blender，请检查安装位置。');
  if (printing) throw new RequestError('正在处理另一份打印模型，请稍后重试。', 409);
  printing = true;
  let folder;
  try {
    folder = await mkdtemp(join(data, 'print-'));
    const input = join(folder, 'pose.bin');
    const output = join(folder, 'solid.bin');
    const config = join(folder, 'plate.json');
    await writeFile(config, JSON.stringify(options));
    await writeFile(input, req.body);
    if (res.destroyed) return;
    const { TRIPO_API_KEY, OPENAI_API_KEY, PAWS_168HOURS_KEY, ...environment } = process.env;
    const child = spawn(blender, [
      '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
      '--python', join(root, 'scripts', 'print_pose.py'), '--', input, output, config,
    ], {
      windowsHide: true, timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...environment, BLENDER_USER_RESOURCES: join(folder, 'profile'), PYTHONUTF8: '1' },
    });
    const cancel = () => child.kill();
    res.once('close', cancel);
    let log = '';
    child.stdout.on('data', chunk => { log = (log + chunk).slice(-4096); });
    const code = await new Promise((resolve) => {
      child.once('error', () => resolve(-1));
      child.once('close', resolve);
    });
    res.off('close', cancel);
    if (res.destroyed) return;
    if (code !== 0) {
      if (log.includes('PRINT_ERROR lettering')) throw new RequestError('底座文字生成失败，请换个名字或清空文字后重试。');
      if (log.includes('PRINT_ERROR separate')) throw new RequestError('检测到分离的网格，请换一个姿势或检查模型部件是否相连。');
      throw new RequestError('这次未能生成封闭实体，请换一帧或检查原始网格。');
    }
    const diagnostics = JSON.parse(await readFile(join(folder, 'checks.json'),'utf8'));
    res.set('X-PAWS-Check', JSON.stringify(diagnostics));
    res.type('application/octet-stream').send(await readFile(output));
  } finally {
    printing = false;
    if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});

app.get('/api/config', (_req, res) => res.json({
  reviewConfigured: Boolean(reviewKey), reviewModel,
  tripoConfigured: Boolean(apiKey), rigReady: readyToRig(), demoReady: existsSync(demoOutput),
  demoSourceReady: existsSync(demoSource) && existsSync(blender), activeJob,
}));
app.post('/api/key', async (req, res) => {
  const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (!key || /\s/.test(key) || key.length > 256) throw new RequestError('请输入有效的 Tripo API Key。');
  if (savingTripoKey) throw new RequestError('正在验证并保存密钥，请稍候。', 409);
  savingTripoKey = true;
  try {
    await tripo('/account/balance', key);
    await saveKey(data, 'tripo', key).catch(() => {
      throw new RequestError('Windows 加密保存密钥失败。请重试。', 500);
    });
    apiKey = key;
    res.json({ tripoConfigured: true });
  } finally {
    savingTripoKey = false;
  }
});

app.post('/api/review-key', async (req, res) => {
  const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (!/^sk-[\w-]{15,500}$/.test(key)) throw new RequestError('请填写以 sk- 开头的 168hours API Key。');
  if (savingReviewKey) throw new RequestError('正在保存密钥，请稍候。', 409);
  savingReviewKey = true;
  try {
    await saveKey(data, '168hours', key);
    reviewKey = key;
    res.json({ reviewConfigured: true });
  } finally {
    savingReviewKey = false;
  }
});

const importGlb = multer({ storage: multer.memoryStorage(), limits: { fileSize: 150 * 1024 * 1024, files: 1, fields: 0 } });
app.post('/api/import', importGlb.single('model'), async (req, res) => {
  if (!req.file || !/\.glb$/i.test(req.file.originalname)) throw new RequestError('请选择一个 GLB 模型。');
  res.status(202).json(await createJob('import', [req.file]));
});

const photos = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxImageBytes, files: 4, fields: 0 } })
  .fields(views.map((name) => ({ name, maxCount: 1 })));
app.post('/api/jobs', (req, _res, next) => {
  checkAvailable();
  if (!apiKey) throw new RequestError('请先在 API 设置中连接 Tripo。');
  next();
}, photos, async (req, res) => {
  const files = views.flatMap((view) => req.files?.[view] || []);
  if (!files.length) throw new RequestError('请先上传参考照片。');
  if (files.length > 1 && files[0].fieldname !== 'front') throw new RequestError('多视图至少需要一张正面照。');
  files.forEach((file) => imageInfo(file.buffer));
  res.status(202).json(await createJob('photo', files));
});
app.post('/api/demo', async (_req, res) => {
  if (!existsSync(demoSource) || !existsSync(blender)) throw new RequestError('本机缺少示例犬模型或 Blender。', 404);
  res.status(202).json(await createJob('demo'));
});
app.get('/api/demo.glb', (_req, res) => res.type('model/gltf-binary').sendFile(demoOutput, { dotfiles: 'allow' }));
app.get('/api/jobs', async (_req, res) => {
  const rows = [];
  for (const id of await readdir(data)) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    const job = await loadJob(id).catch(() => null);
    if (!job || job.id !== id) continue;
    const state = present(job);
    rows.push({ id, kind: job.kind, stage: state.stage, triangles: job.triangles, name:job.name,
      method:job.method, parentId:job.parentId, favorite:Boolean(job.favorite), clipCount:job.clipCount,
      reviewed:Boolean(state.reviewedUrl), audited:Boolean(job.audit?.accepted),
      updated: statSync(join(jobFolder(id), 'job.json')).mtimeMs });
  }
  res.json(rows.sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.updated - a.updated));
});
app.get('/api/jobs/:id', async (req, res) => res.json(present(await loadJob(req.params.id))));
app.post('/api/jobs/:id/profile', async (req, res) => {
  const {name,favorite} = req.body || {};
  const patch = {};
  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 40 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new RequestError('请使用 1 到 40 个字符的名称。');
    }
    patch.name = name.trim();
  }
  if (typeof favorite === 'boolean') patch.favorite = favorite;
  if (!Object.keys(patch).length) throw new RequestError('请选择需要修改的项目。');
  checkAvailable();
  activeJob = req.params.id;
  try {
    const job = await loadJob(req.params.id);
    await saveJob(job,patch);
    res.json({name:job.name, favorite:Boolean(job.favorite)});
  } finally { activeJob = null; }
});
const approvals = {
  'approve-model': { from: 'model_ready', to: 'model_approved', flag: 'modelApproved' },
  'approve-rig': { from: 'rig_ready', to: 'rig_approved', flag: 'rigApproved' },
  'approve-draft': { from: 'rig_ready', to: 'rig_approved', flag: 'rigApproved' },
};
app.post('/api/jobs/:id/:action', async (req, res) => {
  const job = await loadJob(req.params.id);
  checkAvailable();
  const current = present(job);
  const action = req.params.action;
  if (action === 'optimize') {
    return res.status(202).json(await optimizeCopy(job,req.body?.replay === true));
  }
  if (action === 'copy' && current.sourceUrl && !runningStages.has(current.stage)) {
    const source = await readFile(join(jobFolder(job.id), 'source.glb'));
    return res.status(202).json(await createJob('import', [{ buffer: source }]));
  }
  const approval = Object.hasOwn(approvals, action) ? approvals[action] : null;
  let phase;
  let stage;
  let manual;
  if (approval) {
    if (current.stage !== approval.from) throw new RequestError('这一步还没有可确认的结果。', 409);
    stage = approval.to;
    if (approval.flag === 'rigApproved') {
      job.approvedDraft = action === 'approve-draft';
      if (job.approvedDraft) job.referenceEnhanced = false;
    }
  } else if (['refine', 'adjust'].includes(action) && current.stage === 'rig_ready' && current.riggedUrl) {
    if (!job.joints) throw new RequestError('旧版工程缺少关节数据，请重新导入原始 GLB 并绑骨。', 409);
    if (action === 'adjust') {
      const moves = validateMoves([req.body], job.joints);
      if (!moves.length) throw new RequestError('请先设置关节位移。');
      manual = { moves, summary: '已重新计算蒙皮。' };
    } else {
      if (!reviewKey) throw new RequestError('请先在 API 设置中填写 168hours Key。');
      const limit = req.body?.rounds ?? 1;
      if (![1, 2, 3].includes(limit)) throw new RequestError('请选择 1 至 3 轮校正。');
      job.reviewLimit = limit;
      job.passes = [];
    }
    phase = 'refine';
    stage = 'refining';
  } else if (action === 'rig' && job.stage === 'model_approved' && current.sourceUrl) {
    phase = 'rig'; stage = 'rigging';
  } else if (action === 'animate' && job.stage === 'rig_approved' && current.riggedUrl) {
    phase = 'animate'; stage = 'animating';
  } else if (action === 'resume' && current.canResume) {
    stage = current.failedStage === 'uploading' ? 'generating' : current.failedStage;
    phase = stage === 'rigging' ? 'rig' : stage === 'animating' ? 'animate' : 'source';
  } else {
    throw new RequestError('请先确认上一步的结果。', 409);
  }
  if (phase && phase !== 'source' && !readyToRig()) {
    throw new RequestError('请检查本机 Blender、四足绑骨插件和动作库路径。', 503);
  }
  // Reserve the worker before saving so two simultaneous requests cannot start it twice.
  activeJob = job.id;
  try {
    await saveJob(job, { stage, progress: approval ? 100 : 0, message: null, failedStage: null,
      ...(approval ? { [approval.flag]: true } : {}) });
  } catch (error) {
    activeJob = null;
    throw error;
  }
  if (phase) launch(job, phase, [], manual);
  else activeJob = null;
  res.status(phase ? 202 : 200).json(present(job));
});
app.get('/api/jobs/:id/:asset', async (req, res) => {
  const job = await loadJob(req.params.id);
  const asset = req.params.asset;
  const draft = asset === 'animated.glb' && job.stage === 'complete';
  const reference = asset === 'reference.glb' && job.stage === 'complete' && job.audit?.accepted;
  const adjusted = job.revision && asset === job.revision + '.glb';
  if (!draft && !adjusted && !reference && !['source.glb', 'reviewed.glb', 'rigged.glb'].includes(asset)) throw new RequestError('找不到模型文件。', 404);
  res.type('model/gltf-binary');
  if (req.query.download === '1') res.attachment(`paws-${asset}`).type('model/gltf-binary');
  res.sendFile(join(jobFolder(job.id), asset), { dotfiles: 'allow' });
});

app.use('/vendor/three', express.static(join(root, 'node_modules', 'three')));
app.use(express.static(join(root, 'public')));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof multer.MulterError || error instanceof ReviewError ? 400 : Number(error.status) || 500;
  const uploadError = req.path === '/api/import' ? '请选择不超过 150 MB 的 GLB。' : invalidImage;
  const message = error instanceof multer.MulterError ? uploadError :
    error instanceof RequestError || error instanceof ReviewError ? error.message : status === 404 ? '文件不存在。' : '本地服务暂时无法处理请求。';
  res.status(status).json({ error: message });
});

app.listen(port, '127.0.0.1', () => console.log(`PAWS Motion Studio · http://127.0.0.1:${port}`));

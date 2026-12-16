import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export const reviewModel = 'codex-auto-review';

export class ReviewError extends Error {}

function objectSchema(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

function reviewSchema(bones) {
  const offset = { type: 'number', minimum: -0.06, maximum: 0.06 };
  return objectSchema({
    summary: { type: 'string' },
    edits: {
      type: 'array', maxItems: 16,
      items: objectSchema({
        zone: { type: 'integer', minimum: 0, maximum: 15 },
        source: { type: 'string', enum: bones }, target: { type: 'string', enum: bones },
        fraction: { type: 'number', minimum: 0.05, maximum: 0.55 },
        radius: { type: 'number', minimum: 0.05, maximum: 0.2 },
      }),
    },
    moves: {
      type: 'array', maxItems: bones.length,
      items: objectSchema({
        bone: { type: 'string', enum: bones }, dx: offset, dy: offset, dz: offset,
      }),
    },
  });
}

export function validateMoves(moves, names) {
  const seen = new Set();
  if (!Array.isArray(moves)) throw new ReviewError('无法识别校正结果。');
  for (const move of moves) {
    if (!move || !names.includes(move.bone) || seen.has(move.bone)) {
      throw new ReviewError('校正结果包含未知或重复的关节。');
    }
    const delta = [move.dx, move.dy, move.dz];
    if (!delta.every(Number.isFinite) || Math.hypot(...delta) > 0.060001) {
      throw new ReviewError('关节位移超出允许范围，请减小调整幅度。');
    }
    seen.add(move.bone);
  }
  return moves.filter(({ dx, dy, dz }) => Math.hypot(dx, dy, dz) > 0.00001);
}

const instructions = `Inspect this individual standing dog's skeletal fit, using the attached four orthographic projections and rest-pose coordinates.
Panel order: left, right, front, rear. Side views show +Y to the right. Front shows +X to the right. Z is up. Green=.l (+X), pink=.r (-X), yellow=midline. dupli_001 denotes forelegs. Check ear roots, tail base, elbows, knees, hocks, paws and neck. Only suggest confidently visible corrections.
Your primary task is to repaint SKIN WEIGHTS. The second sheet shows stressed poses. weights.deformation.hotspots are local maxima of relative edge length change over motion. Each zone lists the two endpoint weights per bone. Look for abrupt influence changes and twisting, especially at neck, shoulders, elbows, pelvis and knees. Return concrete localized edits even when the skeleton fits. For each affected zone select a source and a different target from that zone's weights. Transfer a fraction (0.05-0.55) of the source into the target within a soft radius (0.05-0.2 of height). Prefer reducing remote influences, restoring volume and smoothing transitions. Address multiple affected zones; the local solver will test each proposal in motion. Do not move weight across limbs. Avoid unrelated edits.
Only if a joint is visibly misplaced, also return a move with bone, dx, dy, dz in units of dog height. Connected parent tails follow moved heads. Preserve symmetry and segment length. Prefer under 0.02, limit norm to 0.06. Empty moves is valid. Return JSON with summary (concise Chinese description of diagnosed issues, under 100 characters), edits and moves.`;

function validateEdits(edits, zones) {
  if (!Array.isArray(edits) || edits.length > 16) throw new ReviewError('未收到有效的蒙皮方案。');
  const result = [];
  for (const edit of edits) {
    const { zone, source, target, fraction, radius } = edit || {};
    const region = zones[zone];
    if (!Number.isInteger(zone) || !region || source === target ||
        !Object.hasOwn(region.weights, source) || !Object.hasOwn(region.weights, target) ||
        !Number.isFinite(fraction) || fraction < .05 || fraction > .55 ||
        !Number.isFinite(radius) || radius < .05 || radius > .2) continue;
    result.push({ zone, center: region.center, source, target, fraction, radius });
  }
  if (edits.length && !result.length) throw new ReviewError('建议的权重调整与当前网格不匹配。');
  return result;
}

export async function requestReview(folder, stem, snapshot, key) {
  const { TRIPO_API_KEY, OPENAI_API_KEY, PAWS_168HOURS_KEY, ...env } = process.env;
  try {
    await execute('python.exe', [join(import.meta.dirname, 'overlay.py'), folder, stem + '.json'],
      { windowsHide: true, env, timeout: 60000 });
  } catch {
    throw new ReviewError('无法生成骨架视图。请检查本机 Python 和 Pillow。');
  }
  const image = await readFile(join(folder, 'overlay.png'), 'base64');
  const motion = await readFile(join(folder, 'motion-review.png'), 'base64');
  const names = Object.keys(snapshot.bones);
  const content = [
    { type: 'text', text: JSON.stringify(snapshot) },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + image, detail: 'high' } },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + motion, detail: 'high' } },
  ];
  const response = await fetch('https://www.168hours.top:20004/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(150000),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: reviewModel,
      messages: [{ role: 'system', content: instructions }, { role: 'user', content }],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'rig_review', strict: true, schema: reviewSchema(names) },
      },
    }),
  }).catch(() => { throw new ReviewError('168hours 连接超时或网络异常，请稍后重试。'); });
  if (response.status === 401) throw new ReviewError('168hours 密钥无效，请在 API 设置中更换。');
  if ([403, 404].includes(response.status)) throw new ReviewError('请检查 168hours 的模型访问权限。');
  if (response.status === 429) throw new ReviewError('168hours 请求受限，请检查 API 额度或稍后重试。');
  if (!response.ok) throw new ReviewError('168hours 请求失败（HTTP ' + response.status + '）。');
  const result = await response.json().catch(() => null);
  const choice = result?.choices?.[0];
  const answer = choice?.message?.content;
  if (typeof answer !== 'string' || choice.finish_reason !== 'stop' || choice.message.refusal) {
    throw new ReviewError('模型未返回完整的校正结果。');
  }
  let review;
  try {
    review = JSON.parse(answer);
  } catch {
    throw new ReviewError('无法读取校正结果。');
  }
  if (typeof review?.summary !== 'string') throw new ReviewError('缺少校正说明。');
  const edits = validateEdits(review.edits, snapshot.weights.deformation.hotspots);
  return { summary: review.summary.slice(0, 300), moves: validateMoves(review.moves, names), edits };
}

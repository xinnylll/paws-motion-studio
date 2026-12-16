import { randomUUID } from 'node:crypto';
import { copyFile, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { inspectGlb } from './glb.mjs';

const [id, file] = process.argv.slice(2);
if (!id || !file || !/^[a-f0-9-]{36}$/.test(id)) {
  throw new Error('用法：node scripts/publish-reviewed.mjs <任务 ID> <校准版 GLB 路径>');
}

const data = resolve(process.env.PAWS_DATA_DIR || join(import.meta.dirname, '..', '.data'));
const folder = join(data, id);
const job = JSON.parse(await readFile(join(folder, 'job.json'), 'utf8'));
if (job.id !== id) throw new Error('任务编号与本地记录不符。');

const pending = join(folder, `reviewed-${randomUUID()}.part`);
try {
  await copyFile(resolve(file), pending);
  const reviewed = await inspectGlb(pending);
  if (!reviewed.skins?.length || !reviewed.animations?.length) throw new Error('校准版需要包含骨架和动作。');
  if (job.clipCount && reviewed.animations.length !== job.clipCount) throw new Error('校准版动作数量与任务不符。');
  await rename(pending, join(folder, 'reviewed.glb'));
  console.log(`已发布 ${reviewed.animations.length} 个动作到任务 ${id}。`);
} finally {
  await rm(pending, { force: true });
}

import { open } from 'node:fs/promises';

export async function inspectGlb(path) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(20);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const bytes = header.readUInt32LE(12);
    const { size } = await file.stat();
    if (bytesRead !== 20 || header.toString('ascii', 0, 4) !== 'glTF' || header.readUInt32LE(4) !== 2 ||
        header.readUInt32LE(8) !== size || header.toString('ascii', 16, 20) !== 'JSON' || bytes > size - 20 || bytes > 12 * 1024 * 1024) {
      throw new Error('无效的 GLB 文件。');
    }
    const json = Buffer.alloc(bytes);
    await file.read(json, 0, bytes, 20);
    return JSON.parse(json.toString('utf8'));
  } finally {
    await file.close();
  }
}

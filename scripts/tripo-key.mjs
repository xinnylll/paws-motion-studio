import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function useWindowsDataProtection(method, base64) {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `$result = [Security.Cryptography.ProtectedData]::${method}($bytes, $null, 'CurrentUser')`,
    '[Console]::Write([Convert]::ToBase64String($result))',
  ].join('; ');
  const { TRIPO_API_KEY, OPENAI_API_KEY, PAWS_168HOURS_KEY, ...env } = process.env;

  return new Promise((resolve, reject) => {
    const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
      { env, windowsHide: true, timeout: 10000 }, (error, stdout) => {
        if (error || !stdout) reject(new Error('Windows data protection failed.'));
        else resolve(stdout);
      });
    child.stdin.on('error', () => reject(new Error('Windows data protection failed.')));
    child.stdin.end(base64, 'ascii');
  });
}

export async function loadKey(data, provider) {
  if (process.platform !== 'win32') return '';

  const encrypted = await readFile(join(data, `${provider}-key.dpapi`), 'ascii').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (encrypted === null) return '';

  const plaintext = await useWindowsDataProtection('Unprotect', encrypted);
  return Buffer.from(plaintext, 'base64').toString('utf8');
}

export async function saveKey(data, provider, key) {
  if (process.platform !== 'win32') return;

  const encrypted = await useWindowsDataProtection('Protect', Buffer.from(key, 'utf8').toString('base64'));
  const destination = join(data, `${provider}-key.dpapi`);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, encrypted, { encoding: 'ascii', flag: 'wx', mode: 0o600 });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function isFileSystemError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function readToken(path: string): Promise<string> {
  const token = (await readFile(path, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/u.test(token)) {
    throw new Error('pairing token file is malformed');
  }
  return token;
}

export async function loadOrCreatePairingToken(path: string): Promise<string> {
  try {
    return await readToken(path);
  } catch (error) {
    if (!isFileSystemError(error, 'ENOENT')) {
      throw error;
    }
  }

  await mkdir(dirname(path), { recursive: true });
  const token = randomBytes(32).toString('hex');
  try {
    await writeFile(path, `${token}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return token;
  } catch (error) {
    if (isFileSystemError(error, 'EEXIST')) {
      return readToken(path);
    }
    throw error;
  }
}

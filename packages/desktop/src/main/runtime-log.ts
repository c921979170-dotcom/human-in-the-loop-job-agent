import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { sanitizeErrorSummary } from '../security/error-summary.js';

export async function appendRuntimeError(
  path: string,
  error: Error,
  at = new Date(),
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${at.toISOString()} ${sanitizeErrorSummary(error.message)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

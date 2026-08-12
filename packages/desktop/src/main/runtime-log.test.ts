import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { appendRuntimeError } from './runtime-log.js';

describe('appendRuntimeError', () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map(async (directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it('writes a timestamped diagnostic without pairing tokens or bearer values', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'boss-auto-runtime-log-'));
    directories.push(directory);
    const path = join(directory, 'runtime-errors.log');
    const token = 'a'.repeat(64);

    await appendRuntimeError(
      path,
      new Error(`startup failed token=${token} Authorization: Bearer secret-value`),
      new Date('2026-07-15T08:00:00.000Z'),
    );

    const text = await readFile(path, 'utf8');
    expect(text).toContain('2026-07-15T08:00:00.000Z startup failed');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(token);
    expect(text).not.toContain('secret-value');
  });

  it('removes URL credentials, queries, and fragments from diagnostics', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'boss-auto-runtime-log-'));
    directories.push(directory);
    const path = join(directory, 'runtime-errors.log');

    await appendRuntimeError(
      path,
      new Error(
        'extension error: UNKNOWN_DOM at https://user:secret@www.zhipin.com/web/geek/jobs?token=private#fragment',
      ),
      new Date('2026-07-15T08:00:00.000Z'),
    );

    const text = await readFile(path, 'utf8');
    expect(text).toContain('extension error: UNKNOWN_DOM at https://www.zhipin.com/web/geek/jobs');
    expect(text).not.toContain('user:secret');
    expect(text).not.toContain('private');
    expect(text).not.toContain('fragment');
  });
});

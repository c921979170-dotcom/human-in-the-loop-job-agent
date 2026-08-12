import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { expect, it } from 'vitest';

it('requests only storage and alarms permissions', async () => {
  const manifest = JSON.parse(
    await readFile(resolve(import.meta.dirname, '../manifest.json'), 'utf8'),
  ) as { permissions?: unknown };

  expect(manifest.permissions).toEqual(['storage', 'alarms']);
});

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const ignoredDirectories = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-types',
  'release',
  'artifacts',
  'test-results',
  'superpowers',
]);
const textExtensions = new Set(['', '.cjs', '.css', '.html', '.js', '.json', '.md', '.mjs', '.ts', '.yml', '.yaml']);

async function textFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    if (ignoredDirectories.has(entry.name)) {
      return [];
    }
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      return textFiles(target);
    }
    return textExtensions.has(path.extname(entry.name).toLowerCase()) ? [target] : [];
  }));
  return nested.flat();
}

describe('public checkout safety', () => {
  it('contains no machine-specific workspace paths', async () => {
    const privateWorkspace = ['E:', 'ai-job-agent-learning'].join(path.sep);
    const privateUser = ['C:', 'Users', '19' + '84'].join(path.sep);
    const findings: string[] = [];

    for (const file of await textFiles(process.cwd())) {
      const content = await readFile(file, 'utf8');
      const normalized = content.replaceAll('/', path.sep);
      if (normalized.includes(privateWorkspace) || normalized.includes(privateUser)) {
        findings.push(path.relative(process.cwd(), file));
      }
    }

    expect(findings).toEqual([]);
  });
});

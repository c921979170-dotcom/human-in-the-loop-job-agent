import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

import { build } from 'esbuild';

const packageRoot = resolve(import.meta.dirname, '..');
const outputDirectory = resolve(packageRoot, 'dist');
const manifestPath = resolve(packageRoot, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

if (manifest.manifest_version !== 3) {
  throw new Error('extension manifest must use Manifest V3');
}

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });
await copyFile(manifestPath, resolve(outputDirectory, 'manifest.json'));
await copyFile(resolve(packageRoot, 'src/options/options.html'), resolve(outputDirectory, 'options.html'));

await build({
  entryPoints: {
    background: resolve(packageRoot, 'src/background.ts'),
    'content-script': resolve(packageRoot, 'src/content/content-script.ts'),
    options: resolve(packageRoot, 'src/options/options.ts'),
  },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  outdir: outputDirectory,
  sourcemap: false,
  minify: false,
});

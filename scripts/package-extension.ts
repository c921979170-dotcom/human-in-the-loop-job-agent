import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const extensionDirectory = resolve(root, 'packages/extension/dist');
const releaseDirectory = resolve(root, 'release');
const manifest = JSON.parse(
  await readFile(resolve(extensionDirectory, 'manifest.json'), 'utf8'),
) as { manifest_version?: unknown; version?: unknown };

if (manifest.manifest_version !== 3 || typeof manifest.version !== 'string') {
  throw new Error('built extension manifest is invalid');
}

await mkdir(releaseDirectory, { recursive: true });
const outputPath = resolve(releaseDirectory, `boss-auto-extension-${manifest.version}.zip`);

type Archive = {
  once: (event: 'error', listener: (error: Error) => void) => void;
  pipe: (destination: NodeJS.WritableStream) => void;
  directory: (source: string, destination: false) => void;
  finalize: () => Promise<void>;
};

type ArchiveConstructor = new (options: { zlib: { level: number } }) => Archive;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const loadedArchiver: unknown = await import('archiver');
if (!isRecord(loadedArchiver) || typeof loadedArchiver.ZipArchive !== 'function') {
  throw new Error('archiver module does not expose ZipArchive');
}
const ZipArchive = loadedArchiver.ZipArchive as ArchiveConstructor;

await new Promise<void>((resolvePromise, reject) => {
  const output = createWriteStream(outputPath);
  const archive = new ZipArchive({ zlib: { level: 9 } });
  output.once('close', resolvePromise);
  output.once('error', reject);
  archive.once('error', reject);
  archive.pipe(output);
  archive.directory(extensionDirectory, false);
  void archive.finalize().catch(reject);
});

process.stdout.write(`${outputPath}\n`);

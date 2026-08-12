import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const builderCli = resolve(root, 'node_modules/electron-builder/out/cli/cli.js');
const electronRebuildCli = resolve(root, 'node_modules/@electron/rebuild/lib/cli.js');
const npmCli = process.env.npm_execpath;
const electronVersion = '43.1.1';

if (npmCli === undefined || npmCli.length === 0) {
  throw new Error('npm_execpath is required to restore native Node dependencies');
}

const electronRebuild = spawnSync(
  process.execPath,
  [
    electronRebuildCli,
    '--version',
    electronVersion,
    '--module-dir',
    root,
    '--which-module',
    'better-sqlite3',
    '--force',
  ],
  { cwd: root, encoding: 'utf8', stdio: 'inherit' },
);
const build =
  electronRebuild.status === 0
    ? spawnSync(
        process.execPath,
        [builderCli, '--config', 'electron-builder.yml', '--win', 'nsis'],
        { cwd: root, encoding: 'utf8', stdio: 'inherit' },
      )
    : null;
let packagedNative: string | null = null;
let electronNativeBytes: Buffer | null = null;
if (build?.status === 0) {
  packagedNative = resolve(
    root,
    'release/desktop/win-unpacked/resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
  );
  if (!existsSync(packagedNative)) {
    throw new Error('packaged better-sqlite3 native module is missing');
  }
  electronNativeBytes = readFileSync(packagedNative);
}
const nodeNativeBuildDirectory = resolve(root, 'node_modules/better-sqlite3/build');
rmSync(nodeNativeBuildDirectory, { recursive: true, force: true });
const restore = spawnSync(
  process.execPath,
  [npmCli, 'rebuild', 'better-sqlite3', '--no-audit', '--no-fund'],
  { cwd: root, encoding: 'utf8', stdio: 'inherit' },
);

if (restore.error !== undefined) {
  throw restore.error;
}
if (restore.status !== 0) {
  throw new Error(`failed to restore better-sqlite3 for Node (exit ${String(restore.status)})`);
}
if (packagedNative !== null && electronNativeBytes !== null) {
  rmSync(packagedNative);
  writeFileSync(packagedNative, electronNativeBytes, { mode: 0o755 });
}
if (electronRebuild.error !== undefined) {
  throw electronRebuild.error;
}
if (electronRebuild.status !== 0) {
  throw new Error(`electron-rebuild failed (exit ${String(electronRebuild.status)})`);
}
if (build?.error !== undefined) {
  throw build.error;
}

if (build?.status !== 0) {
  throw new Error(`electron-builder failed (exit ${String(build?.status)})`);
}

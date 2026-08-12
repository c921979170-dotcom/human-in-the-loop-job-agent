import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import vm from 'node:vm';

import { runActions } from '@boss-auto/shared';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { DashboardState } from '../renderer/app.js';

interface ExposedPreloadApi {
  sendAction(action: unknown): void;
  onState(listener: (state: DashboardState) => void): () => void;
}

type DashboardHandler = (event: unknown, state: DashboardState) => void;

const preloadDirectory = dirname(fileURLToPath(import.meta.url));
const desktopDirectory = resolve(preloadDirectory, '../..');
const preloadSourcePath = resolve(preloadDirectory, 'preload.cts');
const dashboardState = {
  runState: 'SCANNING',
  dryRun: true,
  stageLimit: 1,
  successCount: 0,
  dailyLimit: 30,
  intervalMinutes: 10,
  freshnessDays: 7,
  countdown: '09:59',
  currentJob: null,
  nextJob: null,
  queue: [],
  errorSummary: null,
  logs: ['read-only scan'],
  cityOrder: ['南京', '句容', '镇江其他'],
} satisfies DashboardState;
let cleanBuildDirectory: string;

function compilePreload(): {
  code: string;
  outputPath: string;
  source: string;
  sourcePath: string;
} {
  const source = readFileSync(preloadSourcePath, 'utf8');
  const configPath = resolve(desktopDirectory, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, (fileName) => ts.sys.readFile(fileName));
  if (config.error !== undefined) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, desktopDirectory);
  const program = ts.createProgram(parsed.fileNames, {
    ...parsed.options,
    outDir: cleanBuildDirectory,
    tsBuildInfoFile: resolve(cleanBuildDirectory, '.tsbuildinfo'),
  });
  const sourceFile = program.getSourceFile(preloadSourcePath);
  if (sourceFile === undefined) {
    throw new Error(
      `preload source is outside the desktop TypeScript project: ${preloadSourcePath}`,
    );
  }
  const scriptOutputs: string[] = [];
  const emitted = program.emit(sourceFile, (fileName, contents) => {
    mkdirSync(dirname(fileName), { recursive: true });
    writeFileSync(fileName, contents, 'utf8');
    if (/\.(?:c|m)?js$/u.test(fileName)) {
      scriptOutputs.push(resolve(fileName));
    }
  });
  const errors = [...ts.getPreEmitDiagnostics(program, sourceFile), ...emitted.diagnostics].filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
  );
  if (errors.length > 0) {
    throw new Error(
      errors
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
        .join('\n'),
    );
  }

  if (scriptOutputs.length !== 1) {
    throw new Error(
      `TypeScript emitted ${String(scriptOutputs.length)} preload scripts instead of one`,
    );
  }
  const outputPath = scriptOutputs[0];
  if (outputPath === undefined) {
    throw new Error('TypeScript did not emit a preload JavaScript artifact');
  }
  return {
    code: readFileSync(outputPath, 'utf8'),
    outputPath,
    source,
    sourcePath: preloadSourcePath,
  };
}

function localRunActions(source: string, sourcePath: string): string[] {
  const sourceFile = ts.createSourceFile(
    sourcePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let values: string[] | undefined;

  const unwrap = (expression: ts.Expression): ts.Expression => {
    if (
      ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression) ||
      ts.isParenthesizedExpression(expression)
    ) {
      return unwrap(expression.expression);
    }
    return expression;
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'runActions' &&
      node.initializer !== undefined
    ) {
      const initializer = unwrap(node.initializer);
      if (ts.isArrayLiteralExpression(initializer)) {
        values = initializer.elements.map((element) => {
          if (!ts.isStringLiteral(element)) {
            throw new Error('runActions must contain only string literals');
          }
          return element.text;
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (values === undefined) {
    throw new Error('preload must declare a local runActions allowlist');
  }
  return values;
}

function executePreload(code: string) {
  const ipcOff = vi.fn<(channel: string, handler: DashboardHandler) => void>();
  const ipcOn = vi.fn<(channel: string, handler: DashboardHandler) => void>();
  const ipcSend = vi.fn<(channel: string, action: unknown) => void>();
  let exposedName: string | undefined;
  let exposedApi: ExposedPreloadApi | undefined;
  const requireModule = vi.fn((specifier: string) => {
    if (specifier !== 'electron') {
      throw new Error(`sandboxed preload cannot require ${specifier}`);
    }
    return {
      contextBridge: {
        exposeInMainWorld: (name: string, api: ExposedPreloadApi) => {
          exposedName = name;
          exposedApi = api;
        },
      },
      ipcRenderer: {
        send: ipcSend,
        on: ipcOn,
        off: ipcOff,
      },
    };
  });
  const module = { exports: {} };

  const preloadFactory = new vm.Script(`(function (require, module, exports) {${code}\n})`).runInNewContext() as (
    require: (specifier: string) => unknown,
    module: { exports: object },
    exports: object,
  ) => void;
  preloadFactory(requireModule, module, module.exports);

  if (exposedName === undefined || exposedApi === undefined) {
    throw new Error('preload did not expose its API');
  }
  return { api: exposedApi, exposedName, ipcOff, ipcOn, ipcSend, requireModule };
}

describe('sandboxed preload artifact', () => {
  let compiled: ReturnType<typeof compilePreload>;

  beforeAll(() => {
    cleanBuildDirectory = mkdtempSync(resolve(tmpdir(), 'boss-auto-preload-'));
    compiled = compilePreload();
  });

  afterAll(() => {
    rmSync(cleanBuildDirectory, { force: true, recursive: true });
  });

  it('emits exactly preload/preload.cjs in a clean build directory', () => {
    const normalizedRelativePath = relative(cleanBuildDirectory, compiled.outputPath)
      .split(sep)
      .join('/');

    expect(basename(compiled.outputPath)).toBe('preload.cjs');
    expect(normalizedRelativePath).toBe('preload/preload.cjs');
  });

  it('is executable as a plain CommonJS script and only requires Electron', () => {
    const { requireModule } = executePreload(compiled.code);

    expect(requireModule).toHaveBeenCalledTimes(1);
    expect(requireModule).toHaveBeenCalledWith('electron');
  });

  it('exposes both API methods under bossAuto', () => {
    const { api, exposedName } = executePreload(compiled.code);

    expect(exposedName).toBe('bossAuto');
    expect(typeof api.sendAction).toBe('function');
    expect(typeof api.onState).toBe('function');
  });

  it('sends only validated actions on the run-action channel', () => {
    const { api, ipcSend } = executePreload(compiled.code);

    api.sendAction('START');
    expect(ipcSend).toHaveBeenCalledExactlyOnceWith('run-action', 'START');
    expect(() => api.sendAction('SEND_ARBITRARY_COMMAND')).toThrow();
    expect(ipcSend).toHaveBeenCalledTimes(1);
  });

  it('subscribes to dashboard state and forwards the received object', () => {
    const { api, ipcOn } = executePreload(compiled.code);
    const listener = vi.fn();

    api.onState(listener);
    expect(ipcOn).toHaveBeenCalledTimes(1);
    const [channel, handler] = ipcOn.mock.calls[0] ?? [];
    expect(channel).toBe('dashboard-state');
    expect(handler).toBeTypeOf('function');
    (handler as (event: unknown, nextState: DashboardState) => void)({}, dashboardState);
    expect(listener).toHaveBeenCalledExactlyOnceWith(dashboardState);
  });

  it('removes the same dashboard-state handler during cleanup', () => {
    const { api, ipcOff, ipcOn } = executePreload(compiled.code);
    const cleanup = api.onState(vi.fn());
    const handler = ipcOn.mock.calls[0]?.[1];

    cleanup();
    expect(ipcOff).toHaveBeenCalledExactlyOnceWith('dashboard-state', handler);
    expect(ipcOff.mock.calls[0]?.[1]).toBe(handler);
  });

  it('rejects unknown actions without sending them to IPC', () => {
    const { api, ipcSend } = executePreload(compiled.code);

    expect(() => api.sendAction('SEND_ARBITRARY_COMMAND')).toThrow();
    expect(ipcSend).not.toHaveBeenCalled();
  });

  it('keeps the local action allowlist aligned with the shared contract', () => {
    const { source, sourcePath } = compiled;

    expect(localRunActions(source, sourcePath)).toEqual(runActions);
  });

  it('points BrowserWindow at the CommonJS preload output', () => {
    const mainSource = readFileSync(resolve(desktopDirectory, 'src/main/main.ts'), 'utf8');

    expect(mainSource).toContain("preload: join(currentDirectory, '../preload/preload.cjs')");
  });
});

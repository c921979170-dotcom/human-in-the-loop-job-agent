import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { app, BrowserWindow, ipcMain, Notification, type Tray } from 'electron';

import { RunActionSchema, type RunAction, type StageLimit } from '@boss-auto/shared';

import { SqliteOrchestratorRepository } from '../db/orchestrator-repository.js';
import { Repository } from '../db/repository.js';
import { OllamaProvider } from '../model/ollama-provider.js';
import { Orchestrator, type OrchestratorSnapshot } from '../orchestrator/orchestrator.js';
import { toDashboardState } from '../orchestrator/dashboard-state.js';
import { LocalBridge } from '../server/bridge.js';
import { BridgeExtensionPort } from '../server/extension-port.js';
import { loadOrCreatePairingToken } from '../server/pairing.js';
import { DesktopController } from './controller.js';
import { DailyController } from './daily-controller.js';
import { presentStateNotification } from './notifications.js';
import { appendRuntimeError } from './runtime-log.js';
import { warmReadOnlyQueue } from './startup-warmup.js';
import { createAppTray, shouldHideOnClose } from './tray.js';
import { desktopWindowOptions } from './window-options.js';
import type { DashboardState } from '../renderer/app.js';

const currentDirectory = dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let actionHandler: (action: RunAction) => void = () => undefined;
let localBridge: LocalBridge | null = null;
let extensionPort: BridgeExtensionPort | null = null;
let database: Database.Database | null = null;
let controller: DailyController | null = null;

export function setRunActionHandler(handler: (action: RunAction) => void): void {
  actionHandler = handler;
}

export function showPausedError(errorSummary: string): void {
  presentStateNotification(
    (options) => {
      new Notification(options).show();
    },
    'PAUSED_ERROR',
    errorSummary,
  );
}

export function publishDashboardState(state: DashboardState): void {
  mainWindow?.webContents.send('dashboard-state', state);
}

function showWindow(): void {
  if (mainWindow === null) {
    return;
  }
  mainWindow.show();
  mainWindow.focus();
}

async function createMainWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    ...desktopWindowOptions,
    webPreferences: {
      ...desktopWindowOptions.webPreferences,
      preload: join(currentDirectory, '../preload/preload.cjs'),
    },
  });
  mainWindow.on('ready-to-show', showWindow);
  mainWindow.on('close', (event) => {
    if (shouldHideOnClose(isQuitting)) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  await mainWindow.loadFile(join(currentDirectory, '../renderer/index.html'));
}

async function initializeRuntime(): Promise<void> {
  const userDataDirectory = app.getPath('userData');
  await mkdir(userDataDirectory, { recursive: true });
  database = new Database(join(userDataDirectory, 'boss-auto.sqlite'));
  const repository = new Repository(database);
  repository.initialize();
  const settings = repository.getSettings();
  const token = await loadOrCreatePairingToken(join(userDataDirectory, 'pairing-token'));
  const sessionId = `desktop-${token.slice(0, 16)}`;
  localBridge = new LocalBridge({ token, currentSessionId: sessionId });
  const address = await localBridge.start(32_145);
  extensionPort = new BridgeExtensionPort({ bridge: localBridge, sessionId });
  const pairingPath = join(userDataDirectory, 'pairing.json');
  await writeFile(
    pairingPath,
    `${JSON.stringify({ ...address, token, sessionId }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );

  const model = new OllamaProvider({
    baseUrl: 'http://127.0.0.1:11434',
    model: settings.modelName,
  });
  const loadOrCreateRun = (date: string) => {
    const runId = `run-${date}`;
    try {
      const existing = repository.getRun(runId);
      return ['IDLE', 'COMPLETED', 'STOPPED'].includes(existing.state)
        ? existing
        : repository.recoverRun(runId);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('run not found:')) {
        throw error;
      }
      repository.createRun({
        id: runId,
        date,
        state: 'IDLE',
        stageLimit: 1,
        successCount: 0,
        partialCount: 0,
        skippedCount: 0,
        failedCount: 0,
        unknownCount: 0,
        currentTaskId: null,
        nextAttemptAt: null,
      });
      return repository.getRun(runId);
    }
  };
  const createControllerForDate = (date: string): DesktopController => {
    const run = loadOrCreateRun(date);
    const runId = run.id;
    const persistent = new SqliteOrchestratorRepository(repository, runId);
    const createOrchestrator = (stageLimit: StageLimit): Orchestrator => {
      const persistedRun = repository.getRun(runId);
      return new Orchestrator({
        runId,
        settings,
        stageLimit,
        initialCounters: {
          success: persistedRun.successCount,
          partial: persistedRun.partialCount,
          failed: persistedRun.failedCount,
          unknown: persistedRun.unknownCount,
          skipped: persistedRun.skippedCount,
        },
        initialNextAttemptAt:
          persistedRun.nextAttemptAt === null ? null : new Date(persistedRun.nextAttemptAt),
        extension: extensionPort as BridgeExtensionPort,
        model,
        repository: persistent,
        clock: { now: () => new Date() },
        notifier: {
          error: (message) => {
            void recordRuntimeError(new Error(message));
          },
        },
      });
    };
    const publish = (snapshot: OrchestratorSnapshot): void => {
      repository.saveRunSnapshot(runId, snapshot);
      publishDashboardState(toDashboardState(snapshot, settings));
    };
    const initialSnapshot: OrchestratorSnapshot = {
      state: run.state,
      stageLimit: run.stageLimit,
      rawCount: 0,
      eligibleCount: 0,
      queue: [],
      dryRun: true,
      inFlight: false,
      currentTaskId: run.currentTaskId,
      nextAttemptAt: run.nextAttemptAt === null ? null : new Date(run.nextAttemptAt),
      successCount: run.successCount,
      partialCount: run.partialCount,
      failedCount: run.failedCount,
      unknownCount: run.unknownCount,
      skippedCount: run.skippedCount,
      errorSummary:
        run.state === 'PREFLIGHT'
          ? '上次运行已安全恢复，请停止后重新开始安全检查'
          : null,
    };
    publishDashboardState(toDashboardState(initialSnapshot, settings));
    return new DesktopController({
      createOrchestrator,
      initialStage: run.stageLimit,
      publish,
      now: () => new Date(),
      schedule: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        return { cancel: () => clearTimeout(timer) };
      },
      onError: (error) => {
        void recordRuntimeError(error);
      },
    });
  };
  controller = new DailyController({
    now: () => new Date(),
    createController: createControllerForDate,
    schedule: (callback, delayMs) => {
      const timer = setTimeout(() => {
        void callback();
      }, delayMs);
      return { cancel: () => clearTimeout(timer) };
    },
    onActivated: () => undefined,
    onError: (error) => {
      void recordRuntimeError(error);
    },
  });
  setRunActionHandler((action) => {
    void controller?.handle(action);
  });
  const warmupBridge = localBridge;
  const warmupController = controller;
  void warmReadOnlyQueue({
    waitForClient: (timeoutMs) => warmupBridge.waitForClient(timeoutMs),
    prepare: () => warmupController.handle('PREPARE'),
    timeoutMs: 120_000,
  });
}

async function recordRuntimeError(error: Error): Promise<void> {
  await appendRuntimeError(join(app.getPath('userData'), 'runtime-errors.log'), error);
  showPausedError(error.message);
}

async function stopRuntime(): Promise<void> {
  controller?.dispose();
  controller = null;
  await extensionPort?.dispose();
  extensionPort = null;
  await localBridge?.stop();
  localBridge = null;
  database?.close();
  database = null;
}

app.setAppUserModelId('BossAutoApply.ControlCenter');
app.on('before-quit', () => {
  isQuitting = true;
  void stopRuntime();
  tray?.destroy();
  tray = null;
});
app.on('window-all-closed', () => undefined);
app.on('activate', showWindow);

ipcMain.on('run-action', (event, payload: unknown) => {
  if (mainWindow === null || event.sender !== mainWindow.webContents) {
    return;
  }
  const parsed = RunActionSchema.safeParse(payload);
  if (parsed.success) {
    actionHandler(parsed.data);
  }
});

await app.whenReady();
await createMainWindow();
try {
  await initializeRuntime();
} catch (error) {
  await recordRuntimeError(error instanceof Error ? error : new Error(String(error)));
}
tray = await createAppTray({
  show: showWindow,
  exit: () => {
    isQuitting = true;
    app.quit();
  },
});

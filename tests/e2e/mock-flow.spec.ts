import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import Database from 'better-sqlite3';

import {
  defaultSettings,
  type JobCandidate,
  type ModelDecision,
} from '@boss-auto/shared';
import { Repository } from '../../packages/desktop/src/db/repository.js';
import { SqliteOrchestratorRepository } from '../../packages/desktop/src/db/orchestrator-repository.js';
import { DesktopController } from '../../packages/desktop/src/main/controller.js';
import type { DashboardState } from '../../packages/desktop/src/renderer/app.js';
import {
  Orchestrator,
  type ClockPort,
  type ExtensionPort,
  type ModelPort,
  type OrchestratorSnapshot,
  type QueueItem,
} from '../../packages/desktop/src/orchestrator/orchestrator.js';
import { toDashboardState } from '../../packages/desktop/src/orchestrator/dashboard-state.js';
import { BridgeExtensionPort } from '../../packages/desktop/src/server/extension-port.js';
import { LocalBridge } from '../../packages/desktop/src/server/bridge.js';

const root = resolve(import.meta.dirname, '../..');
const edgeExecutable = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const token = 'e'.repeat(64);
const sessionId = 'mock-e2e-session';

class FixedModel implements ModelPort {
  public readonly calls: string[] = [];

  public health(): Promise<{ reachable: boolean; modelAvailable: boolean }> {
    return Promise.resolve({ reachable: true, modelAvailable: true });
  }

  public classify(job: JobCandidate): Promise<ModelDecision> {
    this.calls.push(job.bossJobId ?? job.url);
    return Promise.resolve({
      decision: 'APPLY',
      score: 80,
      reason: 'mock fixture accepted',
      matchedSignals: ['mock'],
    });
  }

  public unload(): Promise<void> {
    return Promise.resolve();
  }
}

class ImmediateSuccessExtension implements ExtensionPort {
  public readonly delivered: QueueItem[] = [];

  public constructor(private readonly candidates: JobCandidate[]) {}

  public health(): Promise<{ reachable: boolean; loggedIn: boolean }> {
    return Promise.resolve({ reachable: true, loggedIn: true });
  }

  public async *scan(): AsyncIterable<JobCandidate> {
    await Promise.resolve();
    for (const candidate of this.candidates) {
      yield candidate;
    }
  }

  public deliver(item: QueueItem): Promise<'SUCCESS'> {
    this.delivered.push(item);
    return Promise.resolve('SUCCESS');
  }
}

function stageJob(index: number): JobCandidate {
  return {
    bossJobId: `stage-job-${String(index).padStart(2, '0')}`,
    url: `https://www.zhipin.com/job_detail/stage-job-${String(index).padStart(2, '0')}.html`,
    title: 'Operations engineer',
    company: `Stage company ${String(index).padStart(2, '0')}`,
    city: '南京',
    district: '雨花台区',
    description: 'Ollama platform operations and technical support',
    companyDescription: 'Enterprise software services',
    publishedAt: '2026-07-15T07:00:00.000+08:00',
    recruiterActivity: 'TODAY',
    communicationState: 'NEW',
    scanOrder: index,
  };
}

function deliveryMutationScript(): string {
  return `<script>
    const root = document.querySelector('[data-boss-job-detail]');
    const communicate = root.querySelector('[data-communication-state]');
    communicate.addEventListener('click', () => {
      communicate.textContent = '\u7ee7\u7eed\u6c9f\u901a';
      const greeting = document.createElement('span');
      greeting.setAttribute('data-greeting-status', '');
      greeting.textContent = '\u5df2\u53d1\u9001\u62db\u547c';
      root.append(greeting);
      const resume = document.createElement('button');
      resume.setAttribute('data-send-resume', '');
      resume.textContent = '\u53d1\u9001\u7b80\u5386';
      root.append(resume);
      resume.addEventListener('click', () => {
        if (root.querySelector('[data-existing-resume]')) return;
        const existing = document.createElement('button');
        existing.setAttribute('data-existing-resume', '');
        existing.textContent = '\u4f7f\u7528\u5728\u7ebf\u7b80\u5386';
        root.append(existing);
        existing.addEventListener('click', () => {
          const sent = document.createElement('span');
          sent.setAttribute('data-resume-status', '');
          sent.setAttribute('data-resume-kind', 'existing');
          sent.textContent = '\u5728\u7ebf\u7b80\u5386\u5df2\u53d1\u9001';
          root.append(sent);
        }, { once: true });
      });
    }, { once: true });
  </script>`;
}

async function extensionWorker(context: BrowserContext): Promise<Worker> {
  const existing = context.serviceWorkers()[0];
  if (existing !== undefined) {
    return existing;
  }
  return context.waitForEvent('serviceworker');
}

async function pairExtension(
  context: BrowserContext,
  worker: Worker,
  address: { host: string; port: number },
): Promise<void> {
  const extensionId = new URL(worker.url()).host;
  const optionsPage = await context.newPage();
  await optionsPage.goto(`chrome-extension://${extensionId}/options.html`);
  await optionsPage.locator('#port').fill(String(address.port));
  await optionsPage.locator('#token').fill(token);
  await optionsPage.locator('#session').fill(sessionId);
  await optionsPage.getByRole('button', { name: '保存并连接' }).click();
  await expect(optionsPage.getByRole('status')).toHaveText('已连接本地控制台。');
  await optionsPage.close();
}

async function displayDryRun(page: Page, state: ReturnType<typeof toDashboardState>): Promise<void> {
  const rendererRoot = resolve(root, 'packages/desktop/dist/renderer');
  await page.route('http://desktop.local/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\//u, '');
    const filePath = resolve(rendererRoot, relativePath);
    if (!filePath.startsWith(rendererRoot)) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    const contentType = filePath.endsWith('.css')
      ? 'text/css; charset=utf-8'
      : filePath.endsWith('.js')
        ? 'text/javascript; charset=utf-8'
        : 'text/html; charset=utf-8';
    await route.fulfill({ status: 200, contentType, body: await readFile(filePath) });
  });
  await page.addInitScript(() => {
    const target = window as typeof window & {
      __pushDashboardState?: (state: unknown) => void;
    };
    let listener: ((state: DashboardState) => void) | undefined;
    target.bossAuto = {
      sendAction: () => undefined,
      onState: (next: (state: DashboardState) => void) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
    };
    target.__pushDashboardState = (next) => listener?.(next as DashboardState);
  });
  await page.goto('http://desktop.local/');
  await page.evaluate((next) => {
    const target = window as typeof window & { __pushDashboardState?: (state: unknown) => void };
    target.__pushDashboardState?.(next);
  }, state);
}

test('mock extension to desktop flow is paced, staged, persisted, and not replayed', async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'boss-auto-e2e-'));
  const extensionDirectory = resolve(root, 'packages/extension/dist');
  const database = new Database(join(temporaryRoot, 'state.sqlite'));
  const repository = new Repository(database);
  repository.initialize();
  repository.createRun({
    id: 'mock-run',
    date: '2026-07-15',
    state: 'PREFLIGHT',
    stageLimit: 1,
    successCount: 0,
    partialCount: 0,
    skippedCount: 0,
    failedCount: 0,
    unknownCount: 0,
    currentTaskId: null,
    nextAttemptAt: null,
  });

  const bridge = new LocalBridge({ token, currentSessionId: sessionId });
  const address = await bridge.start(0);
  const extension = new BridgeExtensionPort({ bridge, sessionId, timeoutMs: 10_000 });
  let context: BrowserContext | undefined;

  try {
    context = await chromium.launchPersistentContext(join(temporaryRoot, 'edge-profile'), {
      executablePath: edgeExecutable,
      headless: false,
      args: [
        `--disable-extensions-except=${extensionDirectory}`,
        `--load-extension=${extensionDirectory}`,
        '--no-first-run',
        '--disable-default-apps',
      ],
    });
    const searchFixture = await readFile(resolve(root, 'tests/mock-boss/search.html'), 'utf8');
    const firstDetail = await readFile(resolve(root, 'tests/mock-boss/job-detail.html'), 'utf8');
    const secondDetail = firstDetail
      .replaceAll('boss-job-001', 'boss-job-002')
      .replace(/<h1 data-job-title>[\s\S]*?<\/h1>/u, '<h1 data-job-title>Platform support engineer</h1>')
      .replace(/<section data-job-description>[\s\S]*?<\/section>/u, '<section data-job-description>Enterprise platform support and routine operations</section>')
      .replace(/<section data-company-description>[\s\S]*?<\/section>/u, '<section data-company-description>Enterprise software services</section>');
    await context.route('https://www.zhipin.com/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const body = pathname.includes('boss-job-001')
        ? firstDetail.replace('</body>', `${deliveryMutationScript()}</body>`)
        : pathname.includes('boss-job-002')
          ? secondDetail.replace('</body>', `${deliveryMutationScript()}</body>`)
          : searchFixture;
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body });
    });
    const bossPage = context.pages()[0] ?? (await context.newPage());
    await bossPage.goto('https://www.zhipin.com/web/geek/jobs');
    const firstDetailPage = await context.newPage();
    await firstDetailPage.goto('https://www.zhipin.com/job_detail/boss-job-001.html');
    const secondDetailPage = await context.newPage();
    await secondDetailPage.goto('https://www.zhipin.com/job_detail/boss-job-002.html');
    await bossPage.bringToFront();

    const worker = await extensionWorker(context);
    await pairExtension(context, worker, address);
    await bridge.waitForClient(10_000);
    await bossPage.bringToFront();
    const searchProbe = await worker.evaluate(() =>
      new Promise<unknown>((resolve) => {
        type ChromeTabs = {
          query: (
            query: { active: boolean; currentWindow: boolean },
            callback: (tabs: Array<{ id?: number }>) => void,
          ) => void;
          sendMessage: (
            tabId: number,
            message: unknown,
            callback: (response: unknown) => void,
          ) => void;
        };
        const tabsApi = (globalThis as unknown as { chrome: { tabs: ChromeTabs } }).chrome.tabs;
        tabsApi.query({ active: true, currentWindow: true }, (tabs) => {
          const tabId = tabs[0]?.id;
          if (tabId === undefined) {
            resolve({ ok: false, code: 'NO_ACTIVE_TAB' });
            return;
          }
          tabsApi.sendMessage(tabId, { type: 'SCAN_SEARCH_LINKS' }, resolve);
        });
      }),
    );
    expect(searchProbe).toEqual({
      ok: true,
      links: [
        'https://www.zhipin.com/job_detail/boss-job-001.html',
        'https://www.zhipin.com/job_detail/boss-job-002.html',
      ],
    });
    await expect.poll(() => extension.health()).toEqual({ reachable: true, loggedIn: true });

    const now = { value: new Date('2026-07-15T08:00:00.000+08:00') };
    const clock: ClockPort = { now: () => new Date(now.value) };
    const persistent = new SqliteOrchestratorRepository(repository, 'mock-run');
    const screeningModel = new FixedModel();
    const published: OrchestratorSnapshot[] = [];
    const scheduled: Array<{
      delayMs: number;
      cancelled: boolean;
      callback: () => void;
    }> = [];
    const controller = new DesktopController({
      createOrchestrator: (stageLimit) => {
        const persisted = repository.getRun('mock-run');
        return new Orchestrator({
          runId: 'mock-run',
          settings: defaultSettings,
          stageLimit,
          initialCounters: {
            success: persisted.successCount,
            partial: persisted.partialCount,
            failed: persisted.failedCount,
            unknown: persisted.unknownCount,
            skipped: persisted.skippedCount,
          },
          initialNextAttemptAt:
            persisted.nextAttemptAt === null ? null : new Date(persisted.nextAttemptAt),
          extension,
          model: screeningModel,
          repository: persistent,
          clock,
          notifier: { error: (message) => test.info().annotations.push({ type: 'error', description: message }) },
        });
      },
      initialStage: 1,
      publish: (snapshot) => {
        repository.saveRunSnapshot('mock-run', snapshot);
        published.push(snapshot);
      },
      now: clock.now,
      schedule: (callback, delayMs) => {
        const task = { delayMs, cancelled: false, callback };
        scheduled.push(task);
        return { cancel: () => (task.cancelled = true) };
      },
      onError: (error) => test.info().annotations.push({ type: 'error', description: error.message }),
    });

    await controller.handle('PREPARE');
    const dryRun = published.at(-1);
    if (dryRun === undefined) {
      throw new Error('desktop controller did not publish a dry-run snapshot');
    }
    expect(dryRun.state, JSON.stringify(test.info().annotations)).toBe('REVIEW_READY');
    expect(dryRun.queue).toHaveLength(2);
    expect(dryRun.queue.map((item) => item.job.bossJobId)).toEqual([
      'boss-job-001', 'boss-job-002',
    ]);
    expect(screeningModel.calls).toEqual(['boss-job-002']);

    const dashboardPage = await context.newPage();
    await displayDryRun(dashboardPage, toDashboardState(dryRun, defaultSettings));
    await expect(dashboardPage.getByText('0 / 30')).toBeVisible();
    await expect(dashboardPage.locator('.job-company')).toHaveText(
      dryRun.queue[0]?.job.company ?? '',
    );
    await expect(dashboardPage.getByRole('button', {
      name: '正式开始投递（今日最多 30 次）',
    })).toBeEnabled();
    await expect(dashboardPage.locator('[data-action="APPROVE_LIVE"]')).toHaveCount(0);
    await expect(dashboardPage.locator('[data-action="PROMOTE_STAGE"]')).toHaveCount(0);

    await bossPage.bringToFront();
    await controller.handle('START');
    expect(published.at(-1)).toMatchObject({
      state: 'RUNNING', dryRun: false, stageLimit: 3, successCount: 1,
    });
    expect(published.at(-1)?.nextAttemptAt?.toISOString()).toBe('2026-07-15T00:10:00.000Z');
    expect(scheduled.at(-1)?.delayMs).toBe(600_000);
    controller.dispose();
    expect(scheduled.at(-1)?.cancelled).toBe(true);

    now.value = new Date('2026-07-15T08:05:00.000+08:00');
    const restartedPublished: OrchestratorSnapshot[] = [];
    const restartedScheduled: Array<{ delayMs: number; callback: () => void }> = [];
    const restartedController = new DesktopController({
      createOrchestrator: (stageLimit) => {
        const persisted = repository.getRun('mock-run');
        return new Orchestrator({
          runId: 'mock-run',
          settings: defaultSettings,
          stageLimit,
          initialCounters: {
            success: persisted.successCount,
            partial: persisted.partialCount,
            failed: persisted.failedCount,
            unknown: persisted.unknownCount,
            skipped: persisted.skippedCount,
          },
          initialNextAttemptAt:
            persisted.nextAttemptAt === null ? null : new Date(persisted.nextAttemptAt),
          extension,
          model: new FixedModel(),
          repository: new SqliteOrchestratorRepository(repository, 'mock-run'),
          clock,
          notifier: { error: (message) => test.info().annotations.push({ type: 'error', description: message }) },
        });
      },
      initialStage: 3,
      publish: (snapshot) => {
        repository.saveRunSnapshot('mock-run', snapshot);
        restartedPublished.push(snapshot);
      },
      now: clock.now,
      schedule: (callback, delayMs) => {
        const task = { delayMs, callback };
        restartedScheduled.push(task);
        return { cancel: () => undefined };
      },
      onError: (error) => test.info().annotations.push({ type: 'error', description: error.message }),
    });
    await restartedController.handle('START');
    expect(restartedPublished.at(-1)?.queue.map((item) => item.job.bossJobId)).toEqual([
      'boss-job-002',
    ]);
    expect(restartedScheduled.at(-1)?.delayMs).toBe(300_000);
    now.value = new Date('2026-07-15T08:10:00.000+08:00');
    restartedScheduled.at(-1)?.callback();
    await expect.poll(() => restartedPublished.at(-1)?.successCount).toBe(2);
    restartedController.dispose();
    expect(repository.isPermanentlyBlocked(dryRun.queue[0]?.fingerprint ?? '')).toBe(true);
    expect(repository.isPermanentlyBlocked(dryRun.queue[1]?.fingerprint ?? '')).toBe(true);
  } finally {
    await extension.dispose();
    await context?.close();
    await bridge.stop();
    database.close();
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('desktop controller gates and schedules every 1 to 3 to 10 to 30 stage', async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'boss-auto-stage-e2e-'));
  const database = new Database(join(temporaryRoot, 'state.sqlite'));
  const repository = new Repository(database);
  repository.initialize();
  repository.createRun({
    id: 'stage-run',
    date: '2026-07-15',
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
  const extension = new ImmediateSuccessExtension(
    Array.from({ length: 30 }, (_, index) => stageJob(index + 1)),
  );
  const model = new FixedModel();
  const persistent = new SqliteOrchestratorRepository(repository, 'stage-run');
  const now = { value: new Date('2026-07-15T08:00:00.000+08:00') };
  const snapshots: OrchestratorSnapshot[] = [];
  const errors: Error[] = [];
  const scheduled: Array<{
    callback: () => void;
    delayMs: number;
    cancelled: boolean;
    executed: boolean;
  }> = [];
  const controller = new DesktopController({
    createOrchestrator: (stageLimit) => {
      const persisted = repository.getRun('stage-run');
      return new Orchestrator({
        runId: 'stage-run',
        settings: defaultSettings,
        stageLimit,
        initialCounters: {
          success: persisted.successCount,
          partial: persisted.partialCount,
          failed: persisted.failedCount,
          unknown: persisted.unknownCount,
          skipped: persisted.skippedCount,
        },
        initialNextAttemptAt:
          persisted.nextAttemptAt === null ? null : new Date(persisted.nextAttemptAt),
        extension,
        model,
        repository: persistent,
        clock: { now: () => new Date(now.value) },
        notifier: { error: (message) => errors.push(new Error(message)) },
      });
    },
    initialStage: 1,
    publish: (snapshot) => {
      repository.saveRunSnapshot('stage-run', snapshot);
      snapshots.push(snapshot);
    },
    now: () => new Date(now.value),
    schedule: (callback, delayMs) => {
      const task = { callback, delayMs, cancelled: false, executed: false };
      scheduled.push(task);
      return { cancel: () => (task.cancelled = true) };
    },
    onError: (error) => errors.push(error),
  });

  const runNextScheduledAttempt = async (expectedDelayMs = 600_000): Promise<void> => {
    const task = scheduled.findLast((candidate) => !candidate.cancelled && !candidate.executed);
    if (task === undefined) {
      throw new Error('expected a scheduled controller attempt');
    }
    expect(task.delayMs).toBe(expectedDelayMs);
    task.executed = true;
    const nextAttemptAt = snapshots.at(-1)?.nextAttemptAt;
    if (nextAttemptAt === null || nextAttemptAt === undefined) {
      throw new Error('scheduled attempt is missing its persisted deadline');
    }
    now.value = new Date(nextAttemptAt);
    const publishedBefore = snapshots.length;
    task.callback();
    await expect.poll(() => snapshots.length).toBeGreaterThan(publishedBefore);
  };

  try {
    await controller.handle('PREPARE');
    expect(snapshots.at(-1)).toMatchObject({ state: 'REVIEW_READY', stageLimit: 1 });
    expect(snapshots.at(-1)?.queue).toHaveLength(30);
    expect(extension.delivered).toEqual([]);

    const publishedBeforeLegacyActions = snapshots.length;
    await controller.handle('APPROVE_LIVE');
    await controller.handle('PROMOTE_STAGE');
    expect(snapshots).toHaveLength(publishedBeforeLegacyActions);
    expect(extension.delivered).toEqual([]);

    await controller.handle('PAUSE');
    expect(snapshots.at(-1)).toMatchObject({ state: 'PAUSED_USER', dryRun: true });
    await controller.handle('RESUME');
    expect(snapshots.at(-1)).toMatchObject({ state: 'REVIEW_READY', dryRun: true });

    await controller.handle('START');
    expect(snapshots.at(-1)).toMatchObject({
      state: 'RUNNING', stageLimit: 3, successCount: 1,
    });

    const taskCancelledByPause = scheduled.findLast(
      (candidate) => !candidate.cancelled && !candidate.executed,
    );
    if (taskCancelledByPause === undefined) {
      throw new Error('expected a scheduled task before pausing');
    }
    await controller.handle('PAUSE');
    expect(taskCancelledByPause.cancelled).toBe(true);
    expect(snapshots.at(-1)?.state).toBe('PAUSED_USER');
    await controller.handle('RESUME');
    expect(snapshots.at(-1)).toMatchObject({ state: 'RUNNING', stageLimit: 3 });

    const earlyTask = scheduled.findLast(
      (candidate) => !candidate.cancelled && !candidate.executed,
    );
    if (earlyTask === undefined) {
      throw new Error('expected a paced task after resume');
    }
    expect(earlyTask.delayMs).toBe(600_000);
    const deadline = snapshots.at(-1)?.nextAttemptAt;
    if (deadline === null || deadline === undefined) {
      throw new Error('resumed stage is missing its pacing deadline');
    }
    now.value = new Date(deadline.getTime() - 1);
    earlyTask.executed = true;
    const publishedBeforeEarlyAttempt = snapshots.length;
    earlyTask.callback();
    await expect.poll(() => snapshots.length).toBeGreaterThan(publishedBeforeEarlyAttempt);
    expect(extension.delivered).toHaveLength(1);
    await runNextScheduledAttempt(1);

    while ((snapshots.at(-1)?.successCount ?? 0) < 30) {
      await runNextScheduledAttempt();
    }

    const runningStageSequence = snapshots
      .filter((snapshot) => snapshot.state === 'RUNNING')
      .map((snapshot) => snapshot.stageLimit)
      .filter((stage, index, stages) => index === 0 || stage !== stages[index - 1]);
    expect(runningStageSequence).toEqual([1, 3, 10, 30]);
    expect(snapshots.at(-1)).toMatchObject({
      state: 'COMPLETED', stageLimit: 30, successCount: 30,
    });
    expect(extension.delivered).toHaveLength(30);
    expect(errors).toEqual([]);
  } finally {
    controller.dispose();
    database.close();
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

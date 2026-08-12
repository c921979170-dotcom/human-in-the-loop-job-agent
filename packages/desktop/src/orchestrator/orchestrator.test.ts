import { describe, expect, it } from 'vitest';

import {
  defaultSettings,
  fingerprintJob,
  type DeliveryStatus,
  type JobCandidate,
  type ModelDecision,
  type Settings,
} from '@boss-auto/shared';

import {
  Orchestrator,
  type ClockPort,
  type DeliveryAttempt,
  type ExtensionPort,
  type ModelPort,
  type NotifierPort,
  type OrchestratorRepository,
  type QueueItem,
} from './orchestrator.js';

const fixedNow = new Date('2026-07-15T08:00:00.000+08:00');

function job(index: number, overrides: Partial<JobCandidate> = {}): JobCandidate {
  return {
    bossJobId: `job-${index}`,
    url: `https://www.zhipin.com/job_detail/job-${index}.html`,
    title: '技术支持工程师',
    company: `示例公司${index}`,
    city: '南京',
    district: '雨花台区',
    description: '负责企业知识平台的部署与自动化维护。',
    companyDescription: '企业软件服务商。',
    publishedAt: '2026-07-14T09:00:00.000+08:00',
    recruiterActivity: 'TODAY',
    communicationState: 'NEW',
    scanOrder: index,
    ...overrides,
  };
}

class FakeExtension implements ExtensionPort {
  public yielded = 0;
  public readonly delivered: QueueItem[] = [];
  public healthImpl: () => Promise<{ reachable: boolean; loggedIn: boolean }> = () =>
    Promise.resolve({ reachable: true, loggedIn: true });
  public deliverImpl: (item: QueueItem) => Promise<Exclude<DeliveryStatus, 'PENDING'>> = () =>
    Promise.resolve('SUCCESS');

  public constructor(public candidates: JobCandidate[]) {}

  public health(): Promise<{ reachable: boolean; loggedIn: boolean }> {
    return this.healthImpl();
  }

  public async *scan(): AsyncIterable<JobCandidate> {
    await Promise.resolve();
    for (const candidate of this.candidates) {
      this.yielded += 1;
      yield candidate;
    }
  }

  public async deliver(item: QueueItem): Promise<Exclude<DeliveryStatus, 'PENDING'>> {
    this.delivered.push(item);
    return this.deliverImpl(item);
  }
}

class FakeModel implements ModelPort {
  public readonly calls: JobCandidate[] = [];
  public unloadCount = 0;
  public decision: ModelDecision = {
    decision: 'APPLY',
    score: 75,
    reason: '属于智能应用技术支持',
    matchedSignals: ['智能应用'],
  };
  public classifyImpl: (candidate: JobCandidate) => Promise<ModelDecision> = () =>
    Promise.resolve(this.decision);

  public health(): Promise<{ reachable: boolean; modelAvailable: boolean }> {
    return Promise.resolve({ reachable: true, modelAvailable: true });
  }

  public classify(candidate: JobCandidate): Promise<ModelDecision> {
    this.calls.push(candidate);
    return this.classifyImpl(candidate);
  }

  public unload(): Promise<void> {
    this.unloadCount += 1;
    return Promise.resolve();
  }
}

class FakeRepository implements OrchestratorRepository {
  public healthy = true;
  public readonly saved: QueueItem[] = [];
  public readonly attempts: DeliveryAttempt[] = [];
  public readonly checkpoints: Omit<DeliveryAttempt, 'status'>[] = [];
  public readonly permanentlyBlocked = new Set<string>();
  public restoredQueue: QueueItem[] = [];
  public loadQueueError: Error | null = null;
  public clearCount = 0;
  public queueOrderSaveCount = 0;
  public scanClearCount = 0;
  public readonly scanEvents: Array<{
    scanOrder: number;
    stableFingerprint: string;
    cityBucket: 'NANJING' | 'JURONG' | 'ZHENJIANG_OTHER';
    publishedAt: string;
    dedupeOutcome: 'FIRST_SEEN' | 'DUPLICATE_IN_SCAN' | 'PERMANENTLY_BLOCKED';
    hardRuleOutcome: 'APPLY' | 'MODEL' | 'REJECT' | 'NOT_EVALUATED';
    rejectionCode: 'ALREADY_CONTACTED' | 'EXCLUDED_ROLE' | 'OUTSIDE_LOCATION' | 'STALE_JOB' | 'INVALID_DATE' | null;
    modelDecision: 'APPLY' | 'SKIP' | null;
    eligible: boolean;
  }> = [];

  public health(): Promise<boolean> {
    return Promise.resolve(this.healthy);
  }

  public isPermanentlyBlocked(fingerprint: string): Promise<boolean> {
    return Promise.resolve(this.permanentlyBlocked.has(fingerprint));
  }

  public saveEligible(item: QueueItem): Promise<void> {
    this.saved.push(item);
    return Promise.resolve();
  }

  public clearEligibleQueue(): Promise<void> {
    this.clearCount += 1;
    this.saved.length = 0;
    return Promise.resolve();
  }

  public clearScanEvents(): Promise<void> {
    this.scanClearCount += 1;
    this.scanEvents.length = 0;
    return Promise.resolve();
  }

  public recordScanEvent(event: (typeof this.scanEvents)[number]): Promise<void> {
    this.scanEvents.push(event);
    return Promise.resolve();
  }

  public saveQueueOrder(queue: readonly QueueItem[]): Promise<void> {
    this.queueOrderSaveCount += 1;
    const byFingerprint = new Map(this.saved.map((item) => [item.fingerprint, item]));
    this.saved.splice(
      0,
      this.saved.length,
      ...queue.map((item) => byFingerprint.get(item.fingerprint) ?? item),
    );
    return Promise.resolve();
  }

  public beginAttempt(attempt: Omit<DeliveryAttempt, 'status'>): Promise<void> {
    this.checkpoints.push(attempt);
    return Promise.resolve();
  }

  public completeAttempt(attempt: DeliveryAttempt): Promise<void> {
    this.attempts.push(attempt);
    if (['SUCCESS', 'PARTIAL', 'UNKNOWN'].includes(attempt.status)) {
      this.permanentlyBlocked.add(attempt.item.fingerprint);
    }
    return Promise.resolve();
  }

  public loadEligibleQueue(): Promise<QueueItem[]> {
    if (this.loadQueueError !== null) {
      return Promise.reject(this.loadQueueError);
    }
    return Promise.resolve(this.restoredQueue);
  }
}

function makeDependencies(candidates: JobCandidate[] = [job(1, { description: '维护 Ollama 平台。' })]): {
  extension: FakeExtension;
  model: FakeModel;
  repository: FakeRepository;
  clock: ClockPort;
  notifier: NotifierPort & { errors: string[] };
} {
  const errors: string[] = [];
  return {
    extension: new FakeExtension(candidates),
    model: new FakeModel(),
    repository: new FakeRepository(),
    clock: { now: () => new Date(fixedNow) },
    notifier: {
      errors,
      error: (message: string) => errors.push(message),
    },
  };
}

function createOrchestrator(
  dependencies: ReturnType<typeof makeDependencies>,
  options: {
    settings?: Partial<Settings>;
    stageLimit?: 1 | 3 | 10 | 30;
    initialSuccessCount?: number;
    initialCounters?: Partial<{
      success: number; partial: number; failed: number; unknown: number; skipped: number;
    }>;
    initialNextAttemptAt?: Date | null;
  } = {},
): Orchestrator {
  return new Orchestrator({
    runId: 'run-1',
    settings: { ...defaultSettings, ...options.settings },
    stageLimit: options.stageLimit ?? 30,
    initialSuccessCount: options.initialSuccessCount ?? 0,
    ...(options.initialCounters === undefined ? {} : { initialCounters: options.initialCounters }),
    ...(options.initialNextAttemptAt === undefined
      ? {}
      : { initialNextAttemptAt: options.initialNextAttemptAt }),
    ...dependencies,
  });
}

async function prepareApprovedLive(orchestrator: Orchestrator): Promise<void> {
  await orchestrator.prepare({ dryRun: true });
  expect(orchestrator.approveLive()).toBe(true);
  expect(orchestrator.snapshot()).toMatchObject({ state: 'RUNNING', dryRun: false });
}

describe('Orchestrator scanning and screening', () => {
  it('does not start scanning when integrated preflight fails', async () => {
    const dependencies = makeDependencies();
    dependencies.repository.healthy = false;
    const orchestrator = createOrchestrator(dependencies);

    const snapshot = await orchestrator.prepare({ dryRun: true });

    expect(snapshot.state).toBe('PAUSED_ERROR');
    expect(snapshot.errorSummary).toBe('Preflight failed: DATABASE_UNAVAILABLE');
    expect(dependencies.extension.yielded).toBe(0);
    expect(dependencies.notifier.errors).toContain('Preflight failed: DATABASE_UNAVAILABLE');
  });

  it('stops scanning at 120 raw candidates', async () => {
    const candidates = Array.from({ length: 150 }, (_, index) =>
      job(index, { communicationState: 'APPLIED' }),
    );
    const dependencies = makeDependencies(candidates);
    const orchestrator = createOrchestrator(dependencies);

    const snapshot = await orchestrator.prepare({ dryRun: true });

    expect(snapshot.rawCount).toBe(120);
    expect(snapshot.eligibleCount).toBe(0);
    expect(dependencies.extension.yielded).toBe(120);
    expect(dependencies.model.calls).toHaveLength(0);
  });

  it('stops scanning when 40 candidates become eligible', async () => {
    const candidates = Array.from({ length: 80 }, (_, index) =>
      job(index, { description: '负责 Ollama 与 vLLM 模型服务运维。' }),
    );
    const dependencies = makeDependencies(candidates);
    const orchestrator = createOrchestrator(dependencies);

    const snapshot = await orchestrator.prepare({ dryRun: true });

    expect(snapshot.rawCount).toBe(40);
    expect(snapshot.eligibleCount).toBe(40);
    expect(dependencies.extension.yielded).toBe(40);
  });

  it('runs hard rules before Ollama and unloads the model after classification', async () => {
    const strong = job(1, { description: '负责 Ollama 平台运维。' });
    const rejected = job(2, { communicationState: 'CONTACTED' });
    const ambiguous = job(3);
    const dependencies = makeDependencies([strong, rejected, ambiguous]);
    const orchestrator = createOrchestrator(dependencies);

    const snapshot = await orchestrator.prepare({ dryRun: true });

    expect(dependencies.model.calls.map((candidate) => candidate.bossJobId)).toEqual(['job-3']);
    expect(dependencies.model.unloadCount).toBe(1);
    expect(snapshot.queue.map((item) => item.job.bossJobId)).toEqual(['job-1', 'job-3']);
  });

  it('replaces prior scan events and records every raw candidate outcome', async () => {
    const eligible = job(1, { description: '维护 Ollama 平台。', scanOrder: 0 });
    const duplicate = { ...eligible, scanOrder: 1 };
    const rejected = job(2, { communicationState: 'CONTACTED', scanOrder: 2 });
    const modelSkipped = job(3, { scanOrder: 3 });
    const blocked = job(4, { scanOrder: 4 });
    const dependencies = makeDependencies([
      eligible,
      duplicate,
      rejected,
      modelSkipped,
      blocked,
    ]);
    dependencies.model.decision = {
      decision: 'SKIP',
      score: 20,
      reason: '不匹配',
      matchedSignals: [],
    };
    dependencies.repository.permanentlyBlocked.add(fingerprintJob(blocked));
    dependencies.repository.scanEvents.push({
      scanOrder: 99,
      stableFingerprint: 'stale-event',
      cityBucket: 'NANJING',
      publishedAt: eligible.publishedAt,
      dedupeOutcome: 'FIRST_SEEN',
      hardRuleOutcome: 'APPLY',
      rejectionCode: null,
      modelDecision: null,
      eligible: true,
    });
    const orchestrator = createOrchestrator(dependencies);

    const snapshot = await orchestrator.prepare({ dryRun: true });

    expect(snapshot.rawCount).toBe(5);
    expect(dependencies.repository.scanClearCount).toBe(1);
    expect(dependencies.repository.scanEvents).toEqual([
      {
        scanOrder: 0,
        stableFingerprint: fingerprintJob(eligible),
        cityBucket: 'NANJING',
        publishedAt: eligible.publishedAt,
        dedupeOutcome: 'FIRST_SEEN',
        hardRuleOutcome: 'APPLY',
        rejectionCode: null,
        modelDecision: null,
        eligible: true,
      },
      {
        scanOrder: 1,
        stableFingerprint: fingerprintJob(duplicate),
        cityBucket: 'NANJING',
        publishedAt: duplicate.publishedAt,
        dedupeOutcome: 'DUPLICATE_IN_SCAN',
        hardRuleOutcome: 'NOT_EVALUATED',
        rejectionCode: null,
        modelDecision: null,
        eligible: false,
      },
      {
        scanOrder: 2,
        stableFingerprint: fingerprintJob(rejected),
        cityBucket: 'NANJING',
        publishedAt: rejected.publishedAt,
        dedupeOutcome: 'FIRST_SEEN',
        hardRuleOutcome: 'REJECT',
        rejectionCode: 'ALREADY_CONTACTED',
        modelDecision: null,
        eligible: false,
      },
      {
        scanOrder: 3,
        stableFingerprint: fingerprintJob(modelSkipped),
        cityBucket: 'NANJING',
        publishedAt: modelSkipped.publishedAt,
        dedupeOutcome: 'FIRST_SEEN',
        hardRuleOutcome: 'MODEL',
        rejectionCode: null,
        modelDecision: 'SKIP',
        eligible: false,
      },
      {
        scanOrder: 4,
        stableFingerprint: fingerprintJob(blocked),
        cityBucket: 'NANJING',
        publishedAt: blocked.publishedAt,
        dedupeOutcome: 'PERMANENTLY_BLOCKED',
        hardRuleOutcome: 'NOT_EVALUATED',
        rejectionCode: null,
        modelDecision: null,
        eligible: false,
      },
    ]);
    expect(snapshot.queue.map((item) => item.job.bossJobId)).toEqual(['job-1']);
  });

  it('applies stable city, intent-company, activity, freshness, score, and scan ordering', async () => {
    const jurongIntent = job(1, {
      company: '意向公司',
      city: '镇江',
      district: '句容',
      description: '维护 Ollama 平台。',
    });
    const nanjingNormal = job(2, { description: '维护 Ollama 平台。' });
    const nanjingIntent = job(3, {
      company: '意向公司',
      description: '维护 Ollama 平台。',
    });
    const dependencies = makeDependencies([jurongIntent, nanjingNormal, nanjingIntent]);
    const orchestrator = createOrchestrator(dependencies, { settings: { intentCompanies: ['意向公司'] } });

    const snapshot = await orchestrator.prepare({ dryRun: true });

    expect(snapshot.queue.map((item) => item.job.bossJobId)).toEqual(['job-3', 'job-2', 'job-1']);
    expect(dependencies.repository.queueOrderSaveCount).toBe(1);
    expect(dependencies.repository.saved.map((item) => item.job.bossJobId)).toEqual([
      'job-3', 'job-2', 'job-1',
    ]);
  });

  it('records a below-threshold model APPLY as ineligible', async () => {
    const ambiguous = job(1);
    const dependencies = makeDependencies([ambiguous]);
    dependencies.model.decision = {
      decision: 'APPLY',
      score: 59,
      reason: '低于本地阈值',
      matchedSignals: [],
    };
    const orchestrator = createOrchestrator(dependencies);

    const snapshot = await orchestrator.prepare({ dryRun: true });

    expect(snapshot.queue).toEqual([]);
    expect(dependencies.repository.scanEvents[0]).toMatchObject({
      hardRuleOutcome: 'MODEL',
      modelDecision: 'APPLY',
      eligible: false,
    });
  });

  it('records an unresolved model event and pauses when classification fails', async () => {
    const ambiguous = job(1);
    const dependencies = makeDependencies([ambiguous]);
    dependencies.model.classifyImpl = () => Promise.reject(new Error('classification failed'));
    const orchestrator = createOrchestrator(dependencies);

    const snapshot = await orchestrator.prepare({ dryRun: true });

    expect(snapshot.state).toBe('PAUSED_ERROR');
    expect(dependencies.repository.scanEvents[0]).toMatchObject({
      hardRuleOutcome: 'MODEL',
      modelDecision: null,
      eligible: false,
    });
    expect(dependencies.model.unloadCount).toBe(1);
  });
});

describe('Orchestrator delivery safety', () => {
  it('sends zero delivery commands in dry-run mode', async () => {
    const dependencies = makeDependencies();
    const orchestrator = createOrchestrator(dependencies);
    await orchestrator.prepare({ dryRun: true });

    await expect(orchestrator.attemptNext()).resolves.toEqual({
      kind: 'BLOCKED', state: 'REVIEW_READY',
    });
    expect(dependencies.extension.delivered).toHaveLength(0);
  });

  it('blocks delivery while the queue is only ready for review', async () => {
    const dependencies = makeDependencies();
    const orchestrator = createOrchestrator(dependencies);
    await orchestrator.prepare({ dryRun: false });

    await expect(orchestrator.attemptNext()).resolves.toEqual({
      kind: 'BLOCKED',
      state: 'REVIEW_READY',
    });
    expect(dependencies.extension.delivered).toEqual([]);
  });

  it('blocks delivery while paused by the user', async () => {
    const dependencies = makeDependencies();
    const orchestrator = createOrchestrator(dependencies);
    await prepareApprovedLive(orchestrator);
    expect(orchestrator.pauseUser()).toBe(true);

    await expect(orchestrator.attemptNext()).resolves.toEqual({
      kind: 'BLOCKED',
      state: 'PAUSED_USER',
    });
    expect(dependencies.extension.delivered).toEqual([]);
  });

  it('enters RUNNING only after explicit live approval', async () => {
    const dependencies = makeDependencies();
    const orchestrator = createOrchestrator(dependencies);
    await orchestrator.prepare({ dryRun: true });

    expect(orchestrator.approveLive()).toBe(true);

    expect(orchestrator.snapshot()).toMatchObject({ state: 'RUNNING', dryRun: false });
    await expect(orchestrator.attemptNext()).resolves.toMatchObject({ kind: 'ATTEMPTED' });
    expect(dependencies.extension.delivered).toHaveLength(1);
  });

  it('blocks a stale in-memory queue while a new preflight is pending', async () => {
    const dependencies = makeDependencies();
    const orchestrator = createOrchestrator(dependencies);
    await prepareApprovedLive(orchestrator);
    let finishHealth: ((health: { reachable: boolean; loggedIn: boolean }) => void) | undefined;
    dependencies.extension.healthImpl = () => new Promise((resolve) => {
      finishHealth = resolve;
    });

    const preparing = orchestrator.prepare({ dryRun: false });
    for (let index = 0; index < 10 && finishHealth === undefined; index += 1) {
      await Promise.resolve();
    }
    expect(finishHealth).toBeDefined();
    const attempt = await orchestrator.attemptNext();
    finishHealth?.({ reachable: true, loggedIn: true });
    await preparing;

    expect(attempt).toEqual({ kind: 'BLOCKED', state: 'PREFLIGHT' });
    expect(dependencies.extension.delivered).toEqual([]);
  });

  it('allows only one delivery in flight', async () => {
    const dependencies = makeDependencies();
    let finish: ((status: Exclude<DeliveryStatus, 'PENDING'>) => void) | undefined;
    dependencies.extension.deliverImpl = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const orchestrator = createOrchestrator(dependencies);
    await prepareApprovedLive(orchestrator);

    const first = orchestrator.attemptNext();
    while (dependencies.extension.delivered.length === 0) {
      await Promise.resolve();
    }
    await expect(orchestrator.attemptNext()).resolves.toEqual({ kind: 'BUSY' });
    finish?.('SUCCESS');
    await first;

    expect(dependencies.extension.delivered).toHaveLength(1);
  });

  it('advances pacing after every attempted external action, including failure', async () => {
    const dependencies = makeDependencies();
    dependencies.extension.deliverImpl = () => Promise.resolve('FAILED');
    const orchestrator = createOrchestrator(dependencies, { settings: { intervalMinutes: 10 } });
    await prepareApprovedLive(orchestrator);

    await expect(orchestrator.attemptNext()).resolves.toMatchObject({
      kind: 'ATTEMPTED',
      status: 'FAILED',
    });

    expect(dependencies.repository.attempts[0]?.nextAttemptAt.toISOString()).toBe(
      '2026-07-15T00:10:00.000Z',
    );
    expect(orchestrator.snapshot().nextAttemptAt?.toISOString()).toBe('2026-07-15T00:10:00.000Z');
  });

  it('persists a PENDING checkpoint before invoking the external delivery action', async () => {
    const dependencies = makeDependencies();
    dependencies.extension.deliverImpl = () => {
      expect(dependencies.repository.checkpoints).toHaveLength(1);
      expect(dependencies.repository.attempts).toHaveLength(0);
      return Promise.resolve('SUCCESS');
    };
    const orchestrator = createOrchestrator(dependencies);
    await prepareApprovedLive(orchestrator);

    await orchestrator.attemptNext();

    expect(dependencies.repository.checkpoints[0]?.taskId.startsWith('run-1:')).toBe(true);
    expect(dependencies.repository.checkpoints[0]?.idempotencyKey.startsWith('run-1:')).toBe(true);
    expect(dependencies.repository.attempts[0]).toMatchObject({ status: 'SUCCESS' });
  });

  it('records UNKNOWN and advances pacing when the extension throws after an attempted action', async () => {
    const dependencies = makeDependencies();
    dependencies.extension.deliverImpl = () => Promise.reject(new Error('page changed'));
    const orchestrator = createOrchestrator(dependencies, { settings: { intervalMinutes: 5 } });
    await prepareApprovedLive(orchestrator);

    await expect(orchestrator.attemptNext()).resolves.toMatchObject({
      kind: 'ATTEMPTED',
      status: 'UNKNOWN',
    });

    expect(dependencies.repository.attempts[0]).toMatchObject({ status: 'UNKNOWN' });
    expect(dependencies.repository.attempts[0]?.nextAttemptAt.toISOString()).toBe(
      '2026-07-15T00:05:00.000Z',
    );
    expect(dependencies.notifier.errors).toEqual(['page changed']);
    expect(orchestrator.snapshot()).toMatchObject({
      state: 'PAUSED_ERROR',
      errorSummary: 'page changed',
    });
  });

  it('pauses after a PARTIAL result because the external outcome needs manual review', async () => {
    const dependencies = makeDependencies();
    dependencies.extension.deliverImpl = () => Promise.resolve('PARTIAL');
    const orchestrator = createOrchestrator(dependencies);
    await prepareApprovedLive(orchestrator);

    await expect(orchestrator.attemptNext()).resolves.toMatchObject({
      kind: 'ATTEMPTED', status: 'PARTIAL',
    });

    expect(orchestrator.snapshot().state).toBe('PAUSED_ERROR');
  });

  it.each(['PARTIAL', 'UNKNOWN'] as const)('does not replay a restored %s job', async (status) => {
    const blockedJob = job(1, { description: '维护 Ollama 平台。' });
    const nextJob = job(2, { description: '维护 Ollama 平台。' });
    const dependencies = makeDependencies([]);
    const blockedItem: QueueItem = {
      job: blockedJob,
      fingerprint: fingerprintJob(blockedJob),
      aiScore: 90,
    };
    const nextItem: QueueItem = {
      job: nextJob,
      fingerprint: fingerprintJob(nextJob),
      aiScore: 90,
    };
    dependencies.repository.restoredQueue = [blockedItem, nextItem];
    dependencies.repository.permanentlyBlocked.add(blockedItem.fingerprint);
    dependencies.repository.attempts.push({
      item: blockedItem,
      taskId: 'old-task',
      idempotencyKey: 'old-key',
      status,
      attemptedAt: new Date(fixedNow),
      nextAttemptAt: new Date(fixedNow),
    });
    const orchestrator = createOrchestrator(dependencies);

    await orchestrator.restore({ dryRun: false });
    await orchestrator.attemptNext();

    expect(dependencies.extension.delivered.map((item) => item.job.bossJobId)).toEqual(['job-2']);
  });

  it('keeps the persisted final queue order after restart', async () => {
    const persistedFirst = job(1, {
      city: '镇江',
      district: '句容',
      description: '维护 Ollama 平台。',
    });
    const mutableFieldsWouldRankFirst = job(2, {
      city: '南京',
      district: '雨花台区',
      description: '维护 Ollama 平台。',
    });
    const dependencies = makeDependencies([]);
    dependencies.repository.restoredQueue = [persistedFirst, mutableFieldsWouldRankFirst].map(
      (candidate) => ({
        job: candidate,
        fingerprint: fingerprintJob(candidate),
        aiScore: 90,
      }),
    );
    const orchestrator = createOrchestrator(dependencies);

    const restored = await orchestrator.restore({ dryRun: true });

    expect(restored.queue.map((item) => item.job.bossJobId)).toEqual(['job-1', 'job-2']);
  });

  it('pauses safely instead of restoring an unverified legacy queue order', async () => {
    const dependencies = makeDependencies();
    const orchestrator = createOrchestrator(dependencies);
    await orchestrator.prepare({ dryRun: false });
    expect(orchestrator.snapshot().queue).toHaveLength(1);
    dependencies.repository.loadQueueError = new Error(
      'queue order is unverified; rerun the read-only scan before delivery',
    );

    const restored = await orchestrator.restore({ dryRun: false });
    const attempt = await orchestrator.attemptNext();

    expect(restored.state).toBe('PAUSED_ERROR');
    expect(restored.queue).toEqual([]);
    expect(attempt).toEqual({ kind: 'BLOCKED', state: 'PAUSED_ERROR' });
    expect(dependencies.extension.delivered).toEqual([]);
    expect(dependencies.notifier.errors).toEqual([
      expect.stringMatching(/queue order is unverified.*read-only scan/i),
    ]);
  });

  it('restores all counters and the persisted pacing deadline after restart', async () => {
    const dependencies = makeDependencies([]);
    const queuedJob = job(2, { description: 'Ollama platform operations' });
    dependencies.repository.restoredQueue = [{
      job: queuedJob,
      fingerprint: fingerprintJob(queuedJob),
      aiScore: 90,
    }];
    const orchestrator = createOrchestrator(dependencies, {
      initialCounters: { success: 1, partial: 2, failed: 3, unknown: 4, skipped: 5 },
      initialNextAttemptAt: new Date('2026-07-15T00:10:00.000Z'),
    });

    const restored = await orchestrator.restore({ dryRun: false });

    expect(restored).toMatchObject({
      successCount: 1,
      partialCount: 2,
      failedCount: 3,
      unknownCount: 4,
      skippedCount: 5,
      nextAttemptAt: new Date('2026-07-15T00:10:00.000Z'),
    });
    await expect(orchestrator.attemptNext()).resolves.toEqual({
      kind: 'WAIT', until: new Date('2026-07-15T00:10:00.000Z'),
    });
    expect(dependencies.extension.delivered).toHaveLength(0);
  });

  it('stops when the successful-delivery stage cap is reached', async () => {
    const dependencies = makeDependencies();
    const orchestrator = createOrchestrator(dependencies, { stageLimit: 1 });
    await prepareApprovedLive(orchestrator);

    await orchestrator.attemptNext();

    expect(orchestrator.snapshot()).toMatchObject({ state: 'COMPLETED', successCount: 1 });
    await expect(orchestrator.attemptNext()).resolves.toEqual({ kind: 'COMPLETED' });
    expect(dependencies.extension.delivered).toHaveLength(1);
  });

  it('only promotes one completed stage after explicit manual confirmation', async () => {
    const dependencies = makeDependencies([
      job(1, { description: '维护 Ollama 平台。' }),
      job(2, { description: '维护 Ollama 平台。' }),
    ]);
    const orchestrator = createOrchestrator(dependencies, { stageLimit: 1 });
    await prepareApprovedLive(orchestrator);
    await orchestrator.attemptNext();

    expect(orchestrator.snapshot()).toMatchObject({
      state: 'COMPLETED',
      stageLimit: 1,
      successCount: 1,
    });
    expect(orchestrator.promoteStage(10, true)).toBe(false);
    expect(orchestrator.promoteStage(3, false)).toBe(false);
    expect(orchestrator.promoteStage(3, true)).toBe(true);
    expect(orchestrator.snapshot()).toMatchObject({ state: 'RUNNING', stageLimit: 3 });
  });
});

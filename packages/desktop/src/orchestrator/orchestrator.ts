import {
  evaluateHardRules,
  fingerprintJob,
  bucketCity,
  canPromoteStage,
  nextAttemptAt,
  rankCandidates,
  recordDeliveryOutcome,
  stageLimitReached,
  type DeliveryCounters,
  type DeliveryStatus,
  type JobCandidate,
  type ModelDecision,
  type RunScanEvent,
  type RunState,
  type Settings,
  type StageLimit,
} from '@boss-auto/shared';

import { runPreflight } from './preflight.js';
import { sanitizeErrorSummary } from '../security/error-summary.js';

export type QueueItem = {
  job: JobCandidate;
  fingerprint: string;
  aiScore: number;
};

export type DeliveryAttempt = {
  item: QueueItem;
  taskId: string;
  idempotencyKey: string;
  status: Exclude<DeliveryStatus, 'PENDING'>;
  attemptedAt: Date;
  nextAttemptAt: Date;
};

export type ExtensionPort = {
  health: () => Promise<{ reachable: boolean; loggedIn: boolean }>;
  scan: () => AsyncIterable<JobCandidate>;
  deliver: (item: QueueItem) => Promise<Exclude<DeliveryStatus, 'PENDING'>>;
};

export type ModelPort = {
  health: () => Promise<{ reachable: boolean; modelAvailable: boolean }>;
  classify: (job: JobCandidate, ruleSignals: readonly string[]) => Promise<ModelDecision>;
  unload: () => Promise<void>;
};

export type OrchestratorRepository = {
  health: () => Promise<boolean>;
  isPermanentlyBlocked: (fingerprint: string) => Promise<boolean>;
  clearEligibleQueue: () => Promise<void>;
  saveQueueOrder: (queue: readonly QueueItem[]) => Promise<void>;
  clearScanEvents: () => Promise<void>;
  recordScanEvent: (event: RunScanEvent) => Promise<void>;
  saveEligible: (item: QueueItem) => Promise<void>;
  beginAttempt: (attempt: Omit<DeliveryAttempt, 'status'>) => Promise<void>;
  completeAttempt: (attempt: DeliveryAttempt) => Promise<void>;
  loadEligibleQueue: () => Promise<QueueItem[]>;
};

export type ClockPort = {
  now: () => Date;
};

export type NotifierPort = {
  error: (message: string) => void;
};

export type OrchestratorOptions = {
  runId: string;
  settings: Settings;
  stageLimit: StageLimit;
  initialSuccessCount?: number;
  initialCounters?: Partial<DeliveryCounters>;
  initialNextAttemptAt?: Date | null;
  extension: ExtensionPort;
  model: ModelPort;
  repository: OrchestratorRepository;
  clock: ClockPort;
  notifier: NotifierPort;
};

export type OrchestratorSnapshot = {
  state: RunState;
  stageLimit: StageLimit;
  rawCount: number;
  eligibleCount: number;
  queue: QueueItem[];
  dryRun: boolean;
  inFlight: boolean;
  currentTaskId: string | null;
  nextAttemptAt: Date | null;
  successCount: number;
  partialCount: number;
  failedCount: number;
  unknownCount: number;
  skippedCount: number;
  errorSummary: string | null;
};

export type AttemptResult =
  | { kind: 'BUSY' }
  | { kind: 'BLOCKED'; state: RunState }
  | { kind: 'WAIT'; until: Date }
  | { kind: 'COMPLETED' }
  | { kind: 'ATTEMPTED'; status: Exclude<DeliveryStatus, 'PENDING'> };

function rankQueue(queue: readonly QueueItem[], intentCompanies: readonly string[]): QueueItem[] {
  const ranked = rankCandidates(
    queue.map((item) => ({ ...item.job, aiScore: item.aiScore })),
    intentCompanies,
  );
  return ranked.map((candidate) => {
    const { aiScore, ...job } = candidate;
    return { job, aiScore, fingerprint: fingerprintJob(job) };
  });
}

export class Orchestrator {
  private readonly runId: string;
  private readonly settings: Settings;
  private stageLimit: StageLimit;
  private readonly extension: ExtensionPort;
  private readonly model: ModelPort;
  private readonly repository: OrchestratorRepository;
  private readonly clock: ClockPort;
  private readonly notifier: NotifierPort;
  private state: RunState = 'IDLE';
  private rawCount = 0;
  private queue: QueueItem[] = [];
  private dryRun = true;
  private inFlight = false;
  private currentTaskId: string | null = null;
  private scheduledNextAttempt: Date | null;
  private counters: DeliveryCounters;
  private errorSummary: string | null = null;

  public constructor(options: OrchestratorOptions) {
    this.runId = options.runId;
    this.settings = options.settings;
    this.stageLimit = options.stageLimit;
    this.extension = options.extension;
    this.model = options.model;
    this.repository = options.repository;
    this.clock = options.clock;
    this.notifier = options.notifier;
    this.scheduledNextAttempt = options.initialNextAttemptAt ?? null;
    this.counters = {
      success: options.initialCounters?.success ?? options.initialSuccessCount ?? 0,
      partial: options.initialCounters?.partial ?? 0,
      failed: options.initialCounters?.failed ?? 0,
      unknown: options.initialCounters?.unknown ?? 0,
      skipped: options.initialCounters?.skipped ?? 0,
    };
  }

  public async prepare(options: { dryRun: boolean }): Promise<OrchestratorSnapshot> {
    this.dryRun = options.dryRun;
    this.errorSummary = null;
    this.state = 'PREFLIGHT';
    try {
      await this.repository.clearScanEvents();
    } catch (error) {
      this.pauseForError(error);
      return this.snapshot();
    }
    const preflight = await this.preflight();
    if (!preflight) {
      return this.snapshot();
    }

    this.state = 'SCANNING';
    this.rawCount = 0;
    this.queue = [];
    await this.repository.clearEligibleQueue();
    const seen = new Set<string>();
    let modelUsed = false;
    let failed = false;

    try {
      for await (const candidate of this.extension.scan()) {
        this.rawCount += 1;
        const fingerprint = fingerprintJob(candidate);
        const eventBase = {
          scanOrder: candidate.scanOrder,
          stableFingerprint: fingerprint,
          cityBucket: bucketCity(candidate),
          publishedAt: candidate.publishedAt,
        } as const;
        if (seen.has(fingerprint)) {
          await this.repository.recordScanEvent({
            ...eventBase,
            dedupeOutcome: 'DUPLICATE_IN_SCAN',
            hardRuleOutcome: 'NOT_EVALUATED',
            rejectionCode: null,
            modelDecision: null,
            eligible: false,
          });
        } else {
          seen.add(fingerprint);
          if (await this.repository.isPermanentlyBlocked(fingerprint)) {
            await this.repository.recordScanEvent({
              ...eventBase,
              dedupeOutcome: 'PERMANENTLY_BLOCKED',
              hardRuleOutcome: 'NOT_EVALUATED',
              rejectionCode: null,
              modelDecision: null,
              eligible: false,
            });
          } else {
            const hardRule = evaluateHardRules(
              candidate,
              this.clock.now(),
              this.settings.freshnessDays,
              {
                allowUndatedCurrentSearch:
                  this.settings.undatedCurrentSearchPolicy ===
                  'ALLOW_VALIDATED_CURRENT_SEARCH',
              },
            );
            if (hardRule.kind === 'REJECT') {
              await this.repository.recordScanEvent({
                ...eventBase,
                dedupeOutcome: 'FIRST_SEEN',
                hardRuleOutcome: 'REJECT',
                rejectionCode: hardRule.code,
                modelDecision: null,
                eligible: false,
              });
            } else if (hardRule.kind === 'APPLY') {
              await this.repository.recordScanEvent({
                ...eventBase,
                dedupeOutcome: 'FIRST_SEEN',
                hardRuleOutcome: 'APPLY',
                rejectionCode: null,
                modelDecision: null,
                eligible: true,
              });
              const item = { job: candidate, fingerprint, aiScore: hardRule.score };
              this.queue.push(item);
              await this.repository.saveEligible(item);
            } else {
              this.state = 'CLASSIFYING';
              modelUsed = true;
              let decision: ModelDecision;
              try {
                decision = await this.model.classify(candidate, hardRule.signals);
              } catch (error) {
                await this.repository.recordScanEvent({
                  ...eventBase,
                  dedupeOutcome: 'FIRST_SEEN',
                  hardRuleOutcome: 'MODEL',
                  rejectionCode: null,
                  modelDecision: null,
                  eligible: false,
                });
                throw error;
              } finally {
                this.state = 'SCANNING';
              }
              const eligible = decision.decision === 'APPLY' && decision.score >= 60;
              await this.repository.recordScanEvent({
                ...eventBase,
                dedupeOutcome: 'FIRST_SEEN',
                hardRuleOutcome: 'MODEL',
                rejectionCode: null,
                modelDecision: decision.decision,
                eligible,
              });
              if (eligible) {
                const item = { job: candidate, fingerprint, aiScore: decision.score };
                this.queue.push(item);
                await this.repository.saveEligible(item);
              }
            }
          }
        }

        if (
          this.rawCount >= this.settings.rawCandidateLimit ||
          this.queue.length >= this.settings.eligibleQueueLimit
        ) {
          break;
        }
      }
    } catch (error) {
      failed = true;
      this.pauseForError(error);
    } finally {
      if (modelUsed) {
        try {
          await this.model.unload();
        } catch (error) {
          failed = true;
          this.pauseForError(error);
        }
      }
    }

    if (!failed) {
      this.queue = rankQueue(this.queue, this.settings.intentCompanies);
      try {
        await this.repository.saveQueueOrder(this.queue);
        this.state = 'REVIEW_READY';
      } catch (error) {
        this.pauseForError(error);
      }
    }
    return this.snapshot();
  }

  public async restore(options: { dryRun: boolean }): Promise<OrchestratorSnapshot> {
    this.queue = [];
    this.dryRun = options.dryRun;
    this.errorSummary = null;
    this.state = 'PREFLIGHT';
    const preflight = await this.preflight();
    if (!preflight) {
      return this.snapshot();
    }

    let restored: QueueItem[];
    try {
      restored = await this.repository.loadEligibleQueue();
    } catch (error) {
      this.pauseForError(error);
      return this.snapshot();
    }
    const safeQueue: QueueItem[] = [];
    for (const item of restored) {
      if (!(await this.repository.isPermanentlyBlocked(item.fingerprint))) {
        safeQueue.push(item);
      }
    }
    this.queue = safeQueue;
    this.state = options.dryRun ? 'REVIEW_READY' : 'RUNNING';
    return this.snapshot();
  }

  public approveLive(): boolean {
    if (this.state !== 'REVIEW_READY' || !this.dryRun) {
      return false;
    }
    this.dryRun = false;
    this.state = 'RUNNING';
    return true;
  }

  public async attemptNext(): Promise<AttemptResult> {
    if (this.inFlight) {
      return { kind: 'BUSY' };
    }
    if (this.state === 'COMPLETED') {
      return { kind: 'COMPLETED' };
    }
    if (this.state !== 'RUNNING' || this.dryRun) {
      return { kind: 'BLOCKED', state: this.state };
    }
    if (this.successCapReached()) {
      this.state = 'COMPLETED';
      return { kind: 'COMPLETED' };
    }
    const now = this.clock.now();
    if (this.scheduledNextAttempt !== null && now < this.scheduledNextAttempt) {
      return { kind: 'WAIT', until: new Date(this.scheduledNextAttempt) };
    }

    this.inFlight = true;
    try {
      const item = await this.takeNextSafeItem();
      if (item === undefined) {
        this.state = 'COMPLETED';
        return { kind: 'COMPLETED' };
      }

      const taskId = `${this.runId}:${item.fingerprint}`;
      this.currentTaskId = taskId;
      this.state = 'RUNNING';
      const attemptedAt = this.clock.now();
      const scheduled = nextAttemptAt(attemptedAt, this.settings.intervalMinutes);
      this.scheduledNextAttempt = scheduled;
      const checkpoint = {
        item,
        taskId,
        idempotencyKey: taskId,
        attemptedAt,
        nextAttemptAt: scheduled,
      };
      await this.repository.beginAttempt(checkpoint);
      let status: Exclude<DeliveryStatus, 'PENDING'>;
      let uncertainty: unknown = null;
      try {
        status = await this.extension.deliver(item);
      } catch (error) {
        status = 'UNKNOWN';
        uncertainty = error;
      }

      await this.repository.completeAttempt({
        ...checkpoint,
        status,
      });
      this.counters = recordDeliveryOutcome(this.counters, status);

      if (status === 'UNKNOWN' || status === 'PARTIAL') {
        this.pauseForError(
          uncertainty ?? new Error(`Delivery result requires manual review: ${status}`),
        );
        return { kind: 'ATTEMPTED', status };
      }

      if (this.successCapReached() || this.queue.length === 0) {
        this.state = 'COMPLETED';
      }
      return { kind: 'ATTEMPTED', status };
    } catch (error) {
      this.pauseForError(error);
      return { kind: 'ATTEMPTED', status: 'UNKNOWN' };
    } finally {
      this.currentTaskId = null;
      this.inFlight = false;
    }
  }

  public promoteStage(requested: StageLimit, manuallyConfirmed: boolean): boolean {
    if (
      !stageLimitReached(this.counters.success, this.stageLimit) ||
      !canPromoteStage({ current: this.stageLimit, requested, manuallyConfirmed })
    ) {
      return false;
    }
    this.stageLimit = requested;
    if (this.state === 'COMPLETED' && this.queue.length > 0) {
      this.state = this.dryRun ? 'REVIEW_READY' : 'RUNNING';
    }
    return true;
  }

  public pauseUser(): boolean {
    if (['COMPLETED', 'STOPPED', 'IDLE', 'PAUSED_USER'].includes(this.state)) {
      return false;
    }
    this.state = 'PAUSED_USER';
    return true;
  }

  public resumeUser(): boolean {
    if (this.state !== 'PAUSED_USER') {
      return false;
    }
    this.state = this.dryRun ? 'REVIEW_READY' : 'RUNNING';
    return true;
  }

  public stop(): void {
    this.state = 'STOPPED';
  }

  public snapshot(): OrchestratorSnapshot {
    return {
      state: this.state,
      stageLimit: this.stageLimit,
      rawCount: this.rawCount,
      eligibleCount: this.queue.length,
      queue: [...this.queue],
      dryRun: this.dryRun,
      inFlight: this.inFlight,
      currentTaskId: this.currentTaskId,
      nextAttemptAt: this.scheduledNextAttempt === null ? null : new Date(this.scheduledNextAttempt),
      successCount: this.counters.success,
      partialCount: this.counters.partial,
      failedCount: this.counters.failed,
      unknownCount: this.counters.unknown,
      skippedCount: this.counters.skipped,
      errorSummary: this.errorSummary,
    };
  }

  private async preflight(): Promise<boolean> {
    const result = await runPreflight({
      extension: this.extension,
      model: this.model,
      database: this.repository,
    });
    if (!result.ok) {
      this.pauseForError(new Error(`Preflight failed: ${result.failures.join(', ')}`));
      return false;
    }
    return true;
  }

  private async takeNextSafeItem(): Promise<QueueItem | undefined> {
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      if (item !== undefined && !(await this.repository.isPermanentlyBlocked(item.fingerprint))) {
        return item;
      }
    }
    return undefined;
  }

  private successCapReached(): boolean {
    return (
      stageLimitReached(this.counters.success, this.stageLimit) ||
      this.counters.success >= this.settings.dailySuccessLimit
    );
  }

  private pauseForError(error: unknown): void {
    this.state = 'PAUSED_ERROR';
    const summary = sanitizeErrorSummary(error instanceof Error ? error.message : String(error));
    this.errorSummary = summary;
    this.notifier.error(summary);
  }
}

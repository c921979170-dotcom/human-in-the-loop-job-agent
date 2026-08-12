import type { RunAction, StageLimit } from '@boss-auto/shared';

import type {
  AttemptResult,
  OrchestratorSnapshot,
} from '../orchestrator/orchestrator.js';

export type ManagedOrchestrator = {
  prepare: (options: { dryRun: boolean }) => Promise<OrchestratorSnapshot>;
  restore: (options: { dryRun: boolean }) => Promise<OrchestratorSnapshot>;
  approveLive: () => boolean;
  attemptNext: () => Promise<AttemptResult>;
  promoteStage: (requested: StageLimit, manuallyConfirmed: boolean) => boolean;
  pauseUser: () => boolean;
  resumeUser: () => boolean;
  stop: () => void;
  snapshot: () => OrchestratorSnapshot;
};

type ScheduledTask = { cancel: () => void };

export type DesktopControllerOptions = {
  createOrchestrator: (stage: StageLimit) => ManagedOrchestrator;
  initialStage: StageLimit;
  publish: (snapshot: OrchestratorSnapshot) => void;
  now: () => Date;
  schedule: (callback: () => void, delayMs: number) => ScheduledTask;
  onError: (error: Error) => void;
};

function nextStage(current: StageLimit): StageLimit | null {
  return ({ 1: 3, 3: 10, 10: 30, 30: null } as const)[current];
}

export class DesktopController {
  private readonly options: DesktopControllerOptions;
  private current: ManagedOrchestrator | null = null;
  private stage: StageLimit;
  private scheduled: ScheduledTask | null = null;
  private operationTail: Promise<void> = Promise.resolve();

  public constructor(options: DesktopControllerOptions) {
    this.options = options;
    this.stage = options.initialStage;
  }

  public async handle(action: RunAction): Promise<void> {
    await this.enqueue(() => this.handleSerial(action));
  }

  public dispose(): void {
    this.cancelScheduled();
  }

  private async handleSerial(action: RunAction): Promise<void> {
    switch (action) {
      case 'PREPARE':
        await this.prepareReadOnly();
        return;
      case 'START':
        await this.startLiveRun();
        return;
      case 'APPROVE_LIVE':
        // Retained for protocol compatibility. START is the only live authorization.
        return;
      case 'PAUSE':
        this.cancelScheduled();
        if (this.current?.pauseUser() === true) {
          this.publish();
        }
        return;
      case 'RESUME':
        if (this.current?.resumeUser() === true) {
          this.publish();
          this.scheduleFromSnapshot();
        }
        return;
      case 'STOP':
        this.cancelScheduled();
        this.current?.stop();
        this.publish();
        return;
      case 'PROMOTE_STAGE':
        // Retained for protocol compatibility. Healthy stage boundaries promote automatically.
        return;
    }
  }

  private async prepareReadOnly(): Promise<void> {
    const currentState = this.current?.snapshot().state;
    if (
      currentState !== undefined &&
      !['IDLE', 'STOPPED', 'COMPLETED'].includes(currentState)
    ) {
      return;
    }
    this.cancelScheduled();
    this.current = this.options.createOrchestrator(this.stage);
    this.options.publish(await this.current.prepare({ dryRun: true }));
  }

  private async startLiveRun(): Promise<void> {
    const currentState = this.current?.snapshot().state;
    if (
      this.current === null ||
      currentState === 'IDLE' ||
      currentState === 'STOPPED' ||
      currentState === 'COMPLETED'
    ) {
      await this.prepareReadOnly();
    }
    const current = this.current;
    if (current === null) {
      return;
    }
    const snapshot = current.snapshot();
    if (
      snapshot.state !== 'REVIEW_READY' ||
      !snapshot.dryRun ||
      snapshot.queue.length === 0 ||
      !current.approveLive()
    ) {
      return;
    }
    this.publish();
    await this.attemptAndSchedule();
  }

  private async attemptAndSchedule(): Promise<void> {
    if (this.current === null) {
      return;
    }
    this.cancelScheduled();
    const result = await this.current.attemptNext();
    this.publish();
    if (result.kind === 'WAIT') {
      this.scheduleAt(result.until);
      return;
    }
    if (result.kind === 'ATTEMPTED' && result.status === 'SUCCESS') {
      this.promoteHealthyBoundary();
    }
    this.scheduleFromSnapshot();
  }

  private promoteHealthyBoundary(): void {
    const current = this.current;
    if (current === null) {
      return;
    }
    const snapshot = current.snapshot();
    const requested = nextStage(this.stage);
    if (
      requested === null ||
      snapshot.state !== 'COMPLETED' ||
      snapshot.dryRun ||
      snapshot.successCount !== this.stage ||
      snapshot.queue.length === 0 ||
      !current.promoteStage(requested, true)
    ) {
      return;
    }
    this.stage = requested;
    this.publish();
  }

  private scheduleFromSnapshot(): void {
    const snapshot = this.current?.snapshot();
    if (
      snapshot === undefined ||
      snapshot.dryRun ||
      ['COMPLETED', 'STOPPED', 'PAUSED_USER', 'PAUSED_ERROR'].includes(snapshot.state) ||
      snapshot.nextAttemptAt === null
    ) {
      return;
    }
    this.scheduleAt(snapshot.nextAttemptAt);
  }

  private scheduleAt(when: Date): void {
    const delayMs = Math.max(0, when.getTime() - this.options.now().getTime());
    this.scheduled = this.options.schedule(() => {
      this.scheduled = null;
      void this.enqueue(() => this.attemptAndSchedule());
    }, delayMs);
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.operationTail.then(operation);
    const handled = result.catch((error: unknown) => {
      this.cancelScheduled();
      this.options.onError(error instanceof Error ? error : new Error(String(error)));
    });
    this.operationTail = handled;
    return handled;
  }

  private publish(): void {
    if (this.current !== null) {
      this.options.publish(this.current.snapshot());
    }
  }

  private cancelScheduled(): void {
    this.scheduled?.cancel();
    this.scheduled = null;
  }
}

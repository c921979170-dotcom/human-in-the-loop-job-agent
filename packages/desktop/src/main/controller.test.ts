import { describe, expect, it, vi } from 'vitest';

import type { StageLimit } from '@boss-auto/shared';

import type {
  AttemptResult,
  OrchestratorSnapshot,
  QueueItem,
} from '../orchestrator/orchestrator.js';
import { DesktopController, type ManagedOrchestrator } from './controller.js';

function snapshot(overrides: Partial<OrchestratorSnapshot> = {}): OrchestratorSnapshot {
  return {
    state: 'IDLE',
    stageLimit: 1,
    rawCount: 0,
    eligibleCount: 0,
    queue: [] as QueueItem[],
    dryRun: true,
    inFlight: false,
    currentTaskId: null,
    nextAttemptAt: null,
    successCount: 0,
    partialCount: 0,
    failedCount: 0,
    unknownCount: 0,
    skippedCount: 0,
    errorSummary: null,
    ...overrides,
  };
}

const queueItem: QueueItem = {
  fingerprint: 'queue-fingerprint-1',
  aiScore: 90,
  job: {
    bossJobId: 'queue-job-1',
    url: 'https://www.zhipin.com/job_detail/queue-job-1.html',
    title: 'AI技术支持工程师',
    company: '示例公司',
    city: '南京',
    district: '雨花台区',
    description: '负责大模型平台技术支持',
    companyDescription: '软件服务',
    publishedAt: '',
    recruiterActivity: 'TODAY',
    communicationState: 'NEW',
    scanOrder: 0,
  },
};

class FakeManagedRun implements ManagedOrchestrator {
  public readonly prepare = vi.fn(() => {
    this.current = snapshot({
      state: 'REVIEW_READY',
      dryRun: true,
      stageLimit: this.stage,
      eligibleCount: this.preparedQueue.length,
      queue: [...this.preparedQueue],
    });
    return Promise.resolve(this.current);
  });
  public readonly restore = vi.fn(() => {
    this.current = snapshot({ state: 'REVIEW_READY', dryRun: false, stageLimit: this.stage });
    return Promise.resolve(this.current);
  });
  public readonly approveLive = vi.fn(() => {
    this.current = { ...this.current, state: 'RUNNING', dryRun: false };
    return true;
  });
  public attemptImpl = (): Promise<AttemptResult> => {
    this.current = snapshot({
      state: 'RUNNING',
      dryRun: false,
      stageLimit: this.stage,
      nextAttemptAt: new Date('2026-07-15T00:10:00.000Z'),
    });
    return Promise.resolve({ kind: 'ATTEMPTED', status: 'SUCCESS' });
  };
  public readonly attemptNext = vi.fn(() => this.attemptImpl());
  public readonly promoteStage = vi.fn((requested: StageLimit) => {
    this.stage = requested;
    this.current = { ...this.current, state: 'RUNNING', dryRun: false, stageLimit: requested };
    return true;
  });
  public readonly pauseUser = vi.fn(() => {
    this.current = { ...this.current, state: 'PAUSED_USER' };
    return true;
  });
  public readonly resumeUser = vi.fn(() => {
    this.current = { ...this.current, state: 'REVIEW_READY' };
    return true;
  });
  public readonly stop = vi.fn(() => {
    this.current = { ...this.current, state: 'STOPPED' };
  });
  private current: OrchestratorSnapshot;

  public constructor(
    private stage: StageLimit,
    private readonly preparedQueue: QueueItem[] = [queueItem],
  ) {
    this.current = snapshot({ stageLimit: stage });
  }

  public setSnapshot(value: OrchestratorSnapshot): void {
    this.current = value;
  }

  public snapshot(): OrchestratorSnapshot {
    return this.current;
  }
}

describe('DesktopController', () => {
  it('prepares read-only and uses one later START action for the first paced delivery', async () => {
    const runs: FakeManagedRun[] = [];
    const published: OrchestratorSnapshot[] = [];
    const scheduled: Array<{ delayMs: number; cancelled: boolean }> = [];
    const controller = new DesktopController({
      createOrchestrator: (stage) => {
        const run = new FakeManagedRun(stage);
        runs.push(run);
        return run;
      },
      initialStage: 1,
      publish: (state) => published.push(state),
      now: () => new Date('2026-07-15T00:00:00.000Z'),
      schedule: (_callback, delayMs) => {
        const task = { delayMs, cancelled: false };
        scheduled.push(task);
        return { cancel: () => (task.cancelled = true) };
      },
      onError: vi.fn(),
    });

    await controller.handle('PREPARE');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.prepare).toHaveBeenCalledWith({ dryRun: true });
    expect(runs[0]?.attemptNext).not.toHaveBeenCalled();

    await controller.handle('START');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.approveLive).toHaveBeenCalledTimes(1);
    expect(runs[0]?.restore).not.toHaveBeenCalled();
    expect(runs[0]?.attemptNext).toHaveBeenCalledTimes(1);
    expect(scheduled).toEqual([{ delayMs: 600_000, cancelled: false }]);
    expect(published.at(-1)).toMatchObject({ state: 'RUNNING', dryRun: false });

    await controller.handle('PAUSE');
    expect(scheduled[0]?.cancelled).toBe(true);
    expect(published.at(-1)?.state).toBe('PAUSED_USER');
  });

  it('does not enter live mode when a cold START produces an empty queue', async () => {
    let run: FakeManagedRun | undefined;
    const controller = new DesktopController({
      createOrchestrator: (stage) => {
        run = new FakeManagedRun(stage, []);
        return run;
      },
      initialStage: 1,
      publish: vi.fn(),
      now: () => new Date('2026-07-15T00:00:00.000Z'),
      schedule: () => ({ cancel: () => undefined }),
      onError: vi.fn(),
    });

    await controller.handle('START');

    expect(run?.prepare).toHaveBeenCalledWith({ dryRun: true });
    expect(run?.approveLive).not.toHaveBeenCalled();
    expect(run?.attemptNext).not.toHaveBeenCalled();
    expect(run?.snapshot()).toMatchObject({ state: 'REVIEW_READY', dryRun: true, queue: [] });
  });

  it('automatically promotes a healthy completed success boundary and keeps pacing', async () => {
    const scheduled: number[] = [];
    let run: FakeManagedRun | undefined;
    const controller = new DesktopController({
      createOrchestrator: (stage) => {
        run = new FakeManagedRun(stage);
        return run;
      },
      initialStage: 1,
      publish: vi.fn(),
      now: () => new Date('2026-07-15T00:00:00.000Z'),
      schedule: (_callback, delayMs) => {
        scheduled.push(delayMs);
        return { cancel: () => undefined };
      },
      onError: vi.fn(),
    });

    await controller.handle('PREPARE');
    if (run === undefined) {
      throw new Error('managed run was not created');
    }
    run.attemptImpl = () => {
      run?.setSnapshot(snapshot({
        state: 'COMPLETED',
        dryRun: false,
        stageLimit: 1,
        successCount: 1,
        queue: [queueItem],
        eligibleCount: 1,
        nextAttemptAt: new Date('2026-07-15T00:10:00.000Z'),
      }));
      return Promise.resolve({ kind: 'ATTEMPTED', status: 'SUCCESS' });
    };

    await controller.handle('START');

    expect(run.promoteStage).toHaveBeenCalledExactlyOnceWith(3, true);
    expect(run.snapshot()).toMatchObject({ state: 'RUNNING', stageLimit: 3, successCount: 1 });
    expect(scheduled).toEqual([600_000]);
  });

  it('does not promote an uncertain delivery boundary', async () => {
    let run: FakeManagedRun | undefined;
    const controller = new DesktopController({
      createOrchestrator: (stage) => {
        run = new FakeManagedRun(stage);
        return run;
      },
      initialStage: 1,
      publish: vi.fn(),
      now: () => new Date('2026-07-15T00:00:00.000Z'),
      schedule: () => ({ cancel: () => undefined }),
      onError: vi.fn(),
    });

    await controller.handle('PREPARE');
    if (run === undefined) {
      throw new Error('managed run was not created');
    }
    run.attemptImpl = () => {
      run?.setSnapshot(snapshot({
        state: 'PAUSED_ERROR',
        dryRun: false,
        stageLimit: 1,
        unknownCount: 1,
        errorSummary: 'DELIVERY_RESULT_UNKNOWN',
      }));
      return Promise.resolve({ kind: 'ATTEMPTED', status: 'UNKNOWN' });
    };

    await controller.handle('START');

    expect(run.promoteStage).not.toHaveBeenCalled();
  });

  it('queues STOP behind an in-flight external attempt instead of dropping it', async () => {
    let finishAttempt: ((result: AttemptResult) => void) | undefined;
    const attemptGate = new Promise<AttemptResult>((resolve) => {
      finishAttempt = resolve;
    });
    const runs: FakeManagedRun[] = [];
    const published: OrchestratorSnapshot[] = [];
    const controller = new DesktopController({
      createOrchestrator: (stage) => {
        const run = new FakeManagedRun(stage);
        runs.push(run);
        return run;
      },
      initialStage: 1,
      publish: (state) => published.push(state),
      now: () => new Date('2026-07-15T00:00:00.000Z'),
      schedule: () => ({ cancel: () => undefined }),
      onError: vi.fn(),
    });

    await controller.handle('PREPARE');
    const run = runs[0];
    if (run === undefined) {
      throw new Error('managed run was not created');
    }
    run.attemptImpl = () => attemptGate;

    const approving = controller.handle('START');
    await Promise.resolve();
    const stopping = controller.handle('STOP');
    expect(run.stop).not.toHaveBeenCalled();

    finishAttempt?.({ kind: 'ATTEMPTED', status: 'SUCCESS' });
    await Promise.all([approving, stopping]);

    expect(run.stop).toHaveBeenCalledTimes(1);
    expect(published.at(-1)?.state).toBe('STOPPED');
  });
});

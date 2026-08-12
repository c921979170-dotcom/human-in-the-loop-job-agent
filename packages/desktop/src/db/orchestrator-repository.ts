import type { DeliveryRecord, ModelDecision, RunScanEvent } from '@boss-auto/shared';

import type {
  DeliveryAttempt,
  OrchestratorRepository,
  QueueItem,
} from '../orchestrator/orchestrator.js';
import type { Repository } from './repository.js';

function deliveryRecord(
  runId: string,
  attempt: Omit<DeliveryAttempt, 'status'> & { status: DeliveryRecord['finalStatus'] },
): DeliveryRecord {
  const bossJobId = attempt.item.job.bossJobId;
  if (bossJobId === null) {
    throw new Error('cannot persist a delivery without a BOSS job id');
  }

  const statuses: Record<
    Exclude<DeliveryRecord['finalStatus'], 'PENDING'>,
    Pick<DeliveryRecord, 'greetingStatus' | 'resumeStatus'>
  > = {
    SUCCESS: { greetingStatus: 'SENT', resumeStatus: 'SENT' },
    PARTIAL: { greetingStatus: 'SENT', resumeStatus: 'UNKNOWN' },
    FAILED: { greetingStatus: 'FAILED', resumeStatus: 'NOT_STARTED' },
    UNKNOWN: { greetingStatus: 'UNKNOWN', resumeStatus: 'UNKNOWN' },
    SKIPPED: { greetingStatus: 'NOT_STARTED', resumeStatus: 'NOT_STARTED' },
  };
  const actionStatuses =
    attempt.status === 'PENDING'
      ? { greetingStatus: 'NOT_STARTED' as const, resumeStatus: 'NOT_STARTED' as const }
      : statuses[attempt.status];
  return {
    id: attempt.taskId,
    runId,
    bossJobId,
    idempotencyKey: attempt.idempotencyKey,
    ...actionStatuses,
    finalStatus: attempt.status,
    startedAt: attempt.attemptedAt.toISOString(),
    completedAt: attempt.status === 'PENDING' ? null : attempt.attemptedAt.toISOString(),
    failureCode: ['FAILED', 'UNKNOWN'].includes(attempt.status) ? attempt.status : null,
    errorSummary: null,
  };
}

export class SqliteOrchestratorRepository implements OrchestratorRepository {
  public constructor(
    private readonly repository: Repository,
    private readonly runId: string,
  ) {}

  public health(): Promise<boolean> {
    return Promise.resolve(this.repository.health());
  }

  public isPermanentlyBlocked(fingerprint: string): Promise<boolean> {
    return Promise.resolve(this.repository.isPermanentlyBlocked(fingerprint));
  }

  public saveEligible(item: QueueItem): Promise<void> {
    this.repository.upsertJob(item.job, item.fingerprint);
    const decision: ModelDecision = {
      decision: 'APPLY',
      score: item.aiScore,
      reason: 'eligible after deterministic screening',
      matchedSignals: [],
    };
    this.repository.recordDecision(item.fingerprint, decision);
    this.repository.enqueueEligible(this.runId, item.fingerprint, item.aiScore, item.job.scanOrder);
    return Promise.resolve();
  }

  public clearEligibleQueue(): Promise<void> {
    this.repository.clearEligibleQueue(this.runId);
    return Promise.resolve();
  }

  public saveQueueOrder(queue: readonly QueueItem[]): Promise<void> {
    this.repository.updateEligibleQueueOrder(
      this.runId,
      queue.map((item) => item.fingerprint),
    );
    return Promise.resolve();
  }

  public clearScanEvents(): Promise<void> {
    this.repository.clearScanEvents(this.runId);
    return Promise.resolve();
  }

  public recordScanEvent(event: RunScanEvent): Promise<void> {
    this.repository.recordScanEvent(this.runId, event);
    return Promise.resolve();
  }

  public beginAttempt(attempt: Omit<DeliveryAttempt, 'status'>): Promise<void> {
    this.repository.beginDelivery(
      deliveryRecord(this.runId, { ...attempt, status: 'PENDING' }),
      attempt.nextAttemptAt,
    );
    return Promise.resolve();
  }

  public completeAttempt(attempt: DeliveryAttempt): Promise<void> {
    this.repository.completeDelivery(deliveryRecord(this.runId, attempt));
    return Promise.resolve();
  }

  public loadEligibleQueue(): Promise<QueueItem[]> {
    return Promise.resolve(
      this.repository.listEligibleJobs(this.runId).map((entry) => ({
        job: entry.job,
        fingerprint: entry.fingerprint,
        aiScore: entry.score,
      })),
    );
  }
}

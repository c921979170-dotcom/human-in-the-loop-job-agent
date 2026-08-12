import type { DeliveryStatus } from './domain.js';

export type StageLimit = 1 | 3 | 10 | 30;

export interface DeliveryCounters {
  success: number;
  partial: number;
  failed: number;
  unknown: number;
  skipped: number;
}

const stageSequence: readonly StageLimit[] = [1, 3, 10, 30];

export function nextAttemptAt(attemptedAt: Date, intervalMinutes: number): Date {
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 60) {
    throw new Error('intervalMinutes must be an integer between 5 and 60');
  }
  return new Date(attemptedAt.getTime() + intervalMinutes * 60 * 1_000);
}

export function canAttempt(scheduledAt: Date | null, now: Date): boolean {
  return scheduledAt === null || now.getTime() >= scheduledAt.getTime();
}

export function canPromoteStage(input: {
  current: StageLimit;
  requested: StageLimit;
  manuallyConfirmed: boolean;
}): boolean {
  if (!input.manuallyConfirmed) {
    return false;
  }
  const index = stageSequence.indexOf(input.current);
  return stageSequence[index + 1] === input.requested;
}

export function recordDeliveryOutcome(
  counters: Readonly<DeliveryCounters>,
  status: Exclude<DeliveryStatus, 'PENDING'>,
): DeliveryCounters {
  const next = { ...counters };
  switch (status) {
    case 'SUCCESS':
      next.success += 1;
      break;
    case 'PARTIAL':
      next.partial += 1;
      break;
    case 'FAILED':
      next.failed += 1;
      break;
    case 'UNKNOWN':
      next.unknown += 1;
      break;
    case 'SKIPPED':
      next.skipped += 1;
      break;
  }
  return next;
}

export function stageLimitReached(successCount: number, stageLimit: StageLimit): boolean {
  return successCount >= stageLimit;
}

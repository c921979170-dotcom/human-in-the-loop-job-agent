import { describe, expect, it } from 'vitest';

import {
  canAttempt,
  canPromoteStage,
  nextAttemptAt,
  recordDeliveryOutcome,
  stageLimitReached,
} from './scheduler.js';

describe('paced scheduler', () => {
  it('schedules the next attempt from every external attempt', () => {
    expect(nextAttemptAt(new Date('2026-07-15T00:00:00.000Z'), 10).toISOString()).toBe('2026-07-15T00:10:00.000Z');
    expect(canAttempt(new Date('2026-07-15T00:10:00.000Z'), new Date('2026-07-15T00:09:59.999Z'))).toBe(false);
    expect(canAttempt(new Date('2026-07-15T00:10:00.000Z'), new Date('2026-07-15T00:10:00.000Z'))).toBe(true);
  });

  it('requires manual promotion through cumulative stages', () => {
    expect(canPromoteStage({ current: 1, requested: 3, manuallyConfirmed: true })).toBe(true);
    expect(canPromoteStage({ current: 3, requested: 10, manuallyConfirmed: false })).toBe(false);
    expect(canPromoteStage({ current: 3, requested: 30, manuallyConfirmed: true })).toBe(false);
    expect(canPromoteStage({ current: 10, requested: 30, manuallyConfirmed: true })).toBe(true);
  });

  it('increments success only for a fully successful delivery', () => {
    const initial = { success: 0, partial: 0, failed: 0, unknown: 0, skipped: 0 };
    expect(recordDeliveryOutcome(initial, 'SUCCESS')).toEqual({ ...initial, success: 1 });
    expect(recordDeliveryOutcome(initial, 'PARTIAL')).toEqual({ ...initial, partial: 1 });
    expect(recordDeliveryOutcome(initial, 'FAILED')).toEqual({ ...initial, failed: 1 });
    expect(recordDeliveryOutcome(initial, 'UNKNOWN')).toEqual({ ...initial, unknown: 1 });
    expect(recordDeliveryOutcome(initial, 'SKIPPED')).toEqual({ ...initial, skipped: 1 });
  });

  it('stops a rollout stage at its cumulative success limit', () => {
    expect(stageLimitReached(2, 3)).toBe(false);
    expect(stageLimitReached(3, 3)).toBe(true);
    expect(stageLimitReached(31, 30)).toBe(true);
  });
});

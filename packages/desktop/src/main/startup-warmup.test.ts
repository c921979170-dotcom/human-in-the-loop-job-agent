import { describe, expect, it, vi } from 'vitest';

import { warmReadOnlyQueue } from './startup-warmup.js';

describe('startup read-only warmup', () => {
  it('waits for the single extension client and dispatches PREPARE only', async () => {
    const events: string[] = [];
    const result = await warmReadOnlyQueue({
      waitForClient: vi.fn(() => {
        events.push('connected');
        return Promise.resolve();
      }),
      prepare: vi.fn(() => {
        events.push('PREPARE');
        return Promise.resolve();
      }),
      timeoutMs: 30_000,
    });

    expect(result).toBe(true);
    expect(events).toEqual(['connected', 'PREPARE']);
  });

  it('leaves the app safely idle when no extension connects before timeout', async () => {
    const prepare = vi.fn();
    const result = await warmReadOnlyQueue({
      waitForClient: vi.fn(() => Promise.reject(new Error('extension connection timed out'))),
      prepare,
      timeoutMs: 30_000,
    });

    expect(result).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
  });
});

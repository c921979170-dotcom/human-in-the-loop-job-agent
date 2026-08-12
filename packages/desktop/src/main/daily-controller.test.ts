import { describe, expect, it, vi } from 'vitest';

import type { RunAction } from '@boss-auto/shared';

import {
  DailyController,
  localDateKey,
  millisecondsUntilNextLocalDay,
  type DailyManagedController,
} from './daily-controller.js';

class FakeController implements DailyManagedController {
  public readonly actions: RunAction[] = [];
  public disposed = false;

  public handle(action: RunAction): Promise<void> {
    this.actions.push(action);
    return Promise.resolve();
  }

  public dispose(): void {
    this.disposed = true;
  }
}

describe('DailyController', () => {
  it('uses a local YYYY-MM-DD run key and computes the next local midnight', () => {
    const now = new Date(2026, 6, 17, 23, 59, 50, 0);

    expect(localDateKey(now)).toBe('2026-07-17');
    expect(millisecondsUntilNextLocalDay(now)).toBe(10_000);
  });

  it('stops the old run and creates a fresh controller at local midnight', async () => {
    let now = new Date(2026, 6, 17, 23, 59, 50, 0);
    const controllers = new Map<string, FakeController>();
    const scheduled: Array<{
      callback: () => void | Promise<void>;
      delayMs: number;
      cancelled: boolean;
    }> = [];
    const activated: string[] = [];
    const daily = new DailyController({
      now: () => new Date(now),
      createController: (date) => {
        const controller = new FakeController();
        controllers.set(date, controller);
        return controller;
      },
      schedule: (callback, delayMs) => {
        const task = { callback, delayMs, cancelled: false };
        scheduled.push(task);
        return { cancel: () => (task.cancelled = true) };
      },
      onActivated: (date) => activated.push(date),
      onError: vi.fn(),
    });

    await daily.handle('START');
    expect(controllers.get('2026-07-17')?.actions).toEqual(['START']);
    expect(scheduled[0]?.delayMs).toBe(10_000);

    now = new Date(2026, 6, 18, 0, 0, 0, 100);
    await scheduled[0]?.callback();

    expect(scheduled[0]?.cancelled).toBe(true);
    expect(controllers.get('2026-07-17')?.actions).toEqual(['START', 'STOP']);
    expect(controllers.get('2026-07-17')?.disposed).toBe(true);
    expect(activated).toEqual(['2026-07-17', '2026-07-18']);

    await daily.handle('START');
    expect(controllers.get('2026-07-18')?.actions).toEqual(['START']);
    expect(scheduled).toHaveLength(2);
    daily.dispose();
    expect(scheduled[1]?.cancelled).toBe(true);
  });

  it('rotates before routing an action when the app resumes after midnight', async () => {
    let now = new Date(2026, 6, 17, 18, 0, 0, 0);
    const controllers: FakeController[] = [];
    const daily = new DailyController({
      now: () => new Date(now),
      createController: () => {
        const controller = new FakeController();
        controllers.push(controller);
        return controller;
      },
      schedule: () => ({ cancel: () => undefined }),
      onActivated: () => undefined,
      onError: vi.fn(),
    });

    now = new Date(2026, 6, 18, 8, 0, 0, 0);
    await daily.handle('START');

    expect(controllers).toHaveLength(2);
    expect(controllers[0]?.actions).toEqual(['STOP']);
    expect(controllers[0]?.disposed).toBe(true);
    expect(controllers[1]?.actions).toEqual(['START']);
  });
});

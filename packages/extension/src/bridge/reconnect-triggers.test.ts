import { describe, expect, it, vi } from 'vitest';

import {
  reconnectAlarmName,
  registerReconnectTriggers,
  type ReconnectTriggerPort,
} from './reconnect-triggers.js';

function fakeReconnectPort(): ReconnectTriggerPort & {
  created: Array<{ name: string; periodInMinutes: number }>;
  fireAlarm: (name: string) => void;
  fireStartup: () => void;
} {
  const alarmListeners: Array<(name: string) => void> = [];
  const startupListeners: Array<() => void> = [];
  const created: Array<{ name: string; periodInMinutes: number }> = [];
  return {
    created,
    createAlarm: (name, periodInMinutes) => {
      created.push({ name, periodInMinutes });
    },
    onAlarm: (listener) => {
      alarmListeners.push(listener);
    },
    onStartup: (listener) => {
      startupListeners.push(listener);
    },
    fireAlarm: (name) => {
      alarmListeners.forEach((listener) => listener(name));
    },
    fireStartup: () => {
      startupListeners.forEach((listener) => listener());
    },
  };
}

describe('registerReconnectTriggers', () => {
  it('registers the exact 30-second reconnect alarm and restores only for owned triggers', () => {
    const restore = vi.fn(() => Promise.resolve());
    const port = fakeReconnectPort();

    registerReconnectTriggers(port, restore);

    expect(reconnectAlarmName).toBe('bridge-reconnect');
    expect(port.created).toEqual([{ name: 'bridge-reconnect', periodInMinutes: 0.5 }]);
    port.fireAlarm('unrelated');
    expect(restore).not.toHaveBeenCalled();
    port.fireAlarm('bridge-reconnect');
    expect(restore).toHaveBeenCalledTimes(1);
    port.fireStartup();
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it('swallows restore rejection without creating an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const port = fakeReconnectPort();
      registerReconnectTriggers(port, () => Promise.reject(new Error('offline')));

      port.fireAlarm('bridge-reconnect');
      port.fireStartup();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

export const reconnectAlarmName = 'bridge-reconnect';

export type ReconnectTriggerPort = {
  createAlarm: (name: string, periodInMinutes: number) => void;
  onAlarm: (listener: (name: string) => void) => void;
  onStartup: (listener: () => void) => void;
};

export function registerReconnectTriggers(
  port: ReconnectTriggerPort,
  restore: () => Promise<void>,
): void {
  const safelyRestore = (): void => {
    void restore().catch(() => undefined);
  };

  port.createAlarm(reconnectAlarmName, 0.5);
  port.onAlarm((name) => {
    if (name === reconnectAlarmName) {
      safelyRestore();
    }
  });
  port.onStartup(safelyRestore);
}

import type { RunState } from '@boss-auto/shared';

export type DesktopNotificationOptions = {
  title: string;
  body: string;
  silent: true;
};

export function notificationForState(
  state: RunState,
  errorSummary: string,
): DesktopNotificationOptions | null {
  if (state !== 'PAUSED_ERROR') {
    return null;
  }
  return {
    title: '投递流程已安全暂停',
    body: errorSummary,
    silent: true,
  };
}

export function presentStateNotification(
  present: (options: DesktopNotificationOptions) => void,
  state: RunState,
  errorSummary: string,
): boolean {
  const options = notificationForState(state, errorSummary);
  if (options === null) {
    return false;
  }
  present(options);
  return true;
}

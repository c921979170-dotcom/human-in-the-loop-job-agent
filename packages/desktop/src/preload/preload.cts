import type { RunAction } from '@boss-auto/shared';
import electron = require('electron');

import type { DashboardState } from '../renderer/app.js';

const runActions = [
  'PREPARE',
  'START',
  'APPROVE_LIVE',
  'PAUSE',
  'RESUME',
  'STOP',
  'PROMOTE_STAGE',
] as const satisfies readonly RunAction[];

function parseRunAction(action: unknown): RunAction {
  if (
    typeof action !== 'string' ||
    !runActions.some((allowedAction) => allowedAction === action)
  ) {
    throw new TypeError('Unsupported run action');
  }
  return action as RunAction;
}

electron.contextBridge.exposeInMainWorld('bossAuto', {
  sendAction: (action: unknown): void => {
    electron.ipcRenderer.send('run-action', parseRunAction(action));
  },
  onState: (listener: (state: DashboardState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: DashboardState): void => listener(state);
    electron.ipcRenderer.on('dashboard-state', handler);
    return () => electron.ipcRenderer.off('dashboard-state', handler);
  },
});

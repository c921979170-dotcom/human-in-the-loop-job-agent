import { describe, expect, it, vi } from 'vitest';

import { notificationForState, presentStateNotification } from './notifications.js';
import { runTrayCommand, shouldHideOnClose } from './tray.js';
import { desktopWindowOptions } from './window-options.js';

describe('desktop notifications', () => {
  it('creates a silent Windows notification only for PAUSED_ERROR', () => {
    expect(notificationForState('PAUSED_ERROR', 'BOSS 页面结构无法确认')).toEqual({
      title: '投递流程已安全暂停',
      body: 'BOSS 页面结构无法确认',
      silent: true,
    });
    expect(notificationForState('COMPLETED', '今日任务完成')).toBeNull();
    expect(notificationForState('RUNNING', '正在运行')).toBeNull();
  });

  it('calls the Windows notification presenter only for an error pause', () => {
    const present = vi.fn();

    expect(presentStateNotification(present, 'COMPLETED', '完成')).toBe(false);
    expect(presentStateNotification(present, 'PAUSED_ERROR', '需要人工检查')).toBe(true);

    expect(present).toHaveBeenCalledOnce();
    expect(present).toHaveBeenCalledWith({
      title: '投递流程已安全暂停',
      body: '需要人工检查',
      silent: true,
    });
  });
});

describe('tray and window policy', () => {
  it('hides to tray on close unless the user explicitly exits', () => {
    expect(shouldHideOnClose(false)).toBe(true);
    expect(shouldHideOnClose(true)).toBe(false);
  });

  it('routes tray Show and Exit commands to their explicit ports', () => {
    const show = vi.fn();
    const exit = vi.fn();

    runTrayCommand('SHOW', { show, exit });
    runTrayCommand('EXIT', { show, exit });

    expect(show).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });

  it('never creates an always-on-top or Node-enabled renderer window', () => {
    expect(desktopWindowOptions).toMatchObject({
      alwaysOnTop: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
  });
});

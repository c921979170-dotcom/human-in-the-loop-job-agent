// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderApp, type DashboardState, type RunAction } from './app.js';

function state(overrides: Partial<DashboardState> = {}): DashboardState {
  return {
    runState: 'RUNNING',
    dryRun: false,
    stageLimit: 1,
    successCount: 1,
    dailyLimit: 30,
    intervalMinutes: 10,
    freshnessDays: 7,
    countdown: '08:42',
    currentJob: {
      title: 'AI 运维工程师',
      company: '南京示例科技',
      location: '南京 · 雨花台区',
    },
    nextJob: {
      title: '大模型技术支持',
      company: '意向公司',
      location: '南京 · 建邺区',
    },
    queue: [
      { title: '大模型技术支持', company: '意向公司', location: '南京 · 建邺区', score: 90 },
      { title: '智能平台运维', company: '句容示例软件', location: '句容', score: 78 },
    ],
    errorSummary: null,
    logs: ['08:00 预检通过', '08:01 已生成 2 个候选职位'],
    cityOrder: ['南京', '句容', '镇江其他'],
    ...overrides,
  };
}

describe('renderer dashboard', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
  });

  it('renders status, progress, countdown, current/next job, queue, logs, and settings', () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (root === null) {
      throw new Error('test root is missing');
    }

    renderApp(root, state(), { onAction: () => undefined });

    expect(document.body.textContent).toContain('正在投递');
    expect(document.body.textContent).toContain('1 / 30');
    expect(document.body.textContent).toContain('08:42');
    expect(document.body.textContent).toContain('AI 运维工程师');
    expect(document.body.textContent).toContain('大模型技术支持');
    expect(document.body.textContent).toContain('句容示例软件');
    expect(document.body.textContent).toContain('08:00 预检通过');
    expect(document.body.textContent).toContain('每次间隔 10 分钟');
    expect(document.body.textContent).toContain('公开日期最近 7 天');
    expect(document.body.textContent).toContain('未公开时间使用当前已验证搜索结果');
    expect(document.body.textContent).toContain('南京 → 句容 → 镇江其他');
    expect(document.querySelector('main')).not.toBeNull();
    expect(document.querySelector('nav')).not.toBeNull();
    expect(document.querySelector('aside')).not.toBeNull();
    expect(document.querySelector('[role="progressbar"]')).toMatchObject({
      ariaValueNow: '1',
      ariaValueMax: '30',
    });
  });

  it('exposes one truthful production start action plus pause, resume, and stop', () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (root === null) {
      throw new Error('test root is missing');
    }
    const onAction = vi.fn<(action: RunAction) => void>();

    renderApp(root, state({ runState: 'IDLE', successCount: 0, currentJob: null }), { onAction });
    expect(document.querySelector<HTMLButtonElement>('[data-action="START"]')?.textContent)
      .toBe('正式开始投递（今日最多 30 次）');
    expect(document.body.textContent).toContain('使用当前 BOSS 账号');
    expect(document.body.textContent).toContain('现有招呼语和唯一现有简历');
    expect(document.body.textContent).toContain('真实对外求职动作');
    document.querySelector<HTMLButtonElement>('[data-action="START"]')?.click();

    renderApp(root, state(), { onAction });
    document.querySelector<HTMLButtonElement>('[data-action="PAUSE"]')?.click();
    document.querySelector<HTMLButtonElement>('[data-action="STOP"]')?.click();

    renderApp(root, state({ runState: 'REVIEW_READY', dryRun: true, successCount: 0 }), { onAction });
    expect(document.querySelector<HTMLButtonElement>('[data-action="START"]')?.disabled).toBe(false);
    document.querySelector<HTMLButtonElement>('[data-action="START"]')?.click();
    expect(document.querySelector('[data-action="APPROVE_LIVE"]')).toBeNull();
    expect(document.querySelector('[data-action="PROMOTE_STAGE"]')).toBeNull();

    renderApp(root, state({ runState: 'PAUSED_USER' }), { onAction });
    document.querySelector<HTMLButtonElement>('[data-action="RESUME"]')?.click();

    expect(onAction.mock.calls.map(([action]) => action)).toEqual([
      'START',
      'PAUSE',
      'STOP',
      'START',
      'RESUME',
    ]);
  });

  it('shows a safe error summary and does not offer user-resume for an error pause', () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (root === null) {
      throw new Error('test root is missing');
    }

    renderApp(
      root,
      state({
        runState: 'PAUSED_ERROR',
        dryRun: true,
        errorSummary: 'extension error: UNKNOWN_DOM: search root expected exactly one element',
      }),
      { onAction: () => undefined },
    );

    expect(document.body.textContent).toContain('UNKNOWN_DOM');
    expect(document.body.textContent).toContain('请停止后重新开始安全检查');
    expect(document.querySelector<HTMLButtonElement>('[data-action="RESUME"]')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-action="STOP"]')?.disabled).toBe(false);
  });

  it('does not offer live approval when a completed dry run has no eligible candidates', () => {
    const root = document.querySelector<HTMLElement>('#app');
    if (root === null) {
      throw new Error('test root is missing');
    }

    renderApp(
      root,
      state({
        runState: 'REVIEW_READY',
        dryRun: true,
        successCount: 0,
        currentJob: null,
        nextJob: null,
        queue: [],
        logs: ['已筛选 15 个公开职位，候选 0 个'],
      }),
      { onAction: () => undefined },
    );

    expect(document.body.textContent).toContain('无符合条件候选');
    expect(document.body.textContent).toContain('当前扫描结果均未通过硬规则');
    expect(document.querySelector<HTMLButtonElement>('[data-action="START"]')?.disabled).toBe(true);
    expect(document.querySelector('[data-action="APPROVE_LIVE"]')).toBeNull();
  });
});

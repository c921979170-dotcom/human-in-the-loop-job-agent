import type { RunAction, RunState } from '@boss-auto/shared';

export type { RunAction } from '@boss-auto/shared';

export type JobSummary = {
  title: string;
  company: string;
  location: string;
  score?: number;
};

export type DashboardState = {
  runState: RunState;
  dryRun: boolean;
  stageLimit: 1 | 3 | 10 | 30;
  successCount: number;
  dailyLimit: number;
  intervalMinutes: number;
  freshnessDays: 7;
  countdown: string;
  currentJob: JobSummary | null;
  nextJob: JobSummary | null;
  queue: JobSummary[];
  errorSummary: string | null;
  logs: string[];
  cityOrder: string[];
};

export type RendererPorts = {
  onAction: (action: RunAction) => void;
};

declare global {
  interface Window {
    bossAuto?: {
      sendAction: (action: RunAction) => void;
      onState: (listener: (state: DashboardState) => void) => () => void;
    };
  }
}

const stateLabels: Record<RunState, string> = {
  IDLE: '待机',
  PREFLIGHT: '安全检查',
  SCANNING: '扫描职位',
  CLASSIFYING: '本地模型筛选',
  REVIEW_READY: '队列已就绪',
  RUNNING: '正在投递',
  PAUSED_USER: '已手动暂停',
  PAUSED_ERROR: '错误暂停',
  COMPLETED: '阶段完成',
  STOPPED: '已停止',
};

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function jobMarkup(job: JobSummary | null, emptyText: string): string {
  if (job === null) {
    return `<p class="empty-state">${escapeHtml(emptyText)}</p>`;
  }
  return `
    <div class="job-title-row">
      <h3>${escapeHtml(job.title)}</h3>
      ${job.score === undefined ? '' : `<span class="score">${job.score}</span>`}
    </div>
    <p class="job-company">${escapeHtml(job.company)}</p>
    <p class="job-location">${escapeHtml(job.location)}</p>
  `;
}

function actionButton(
  action: RunAction,
  label: string,
  enabled: boolean,
  kind: 'primary' | 'quiet' = 'quiet',
): string {
  return `<button class="action ${kind}" data-action="${action}" ${enabled ? '' : 'disabled'}>${escapeHtml(label)}</button>`;
}

export function renderApp(root: HTMLElement, state: DashboardState, ports: RendererPorts): void {
  const emptyReview = state.runState === 'REVIEW_READY' && state.queue.length === 0;
  const displayStateLabel = emptyReview ? '无符合条件候选' : stateLabels[state.runState];
  const active =
    !emptyReview && ['SCANNING', 'CLASSIFYING', 'REVIEW_READY', 'RUNNING'].includes(state.runState);
  const pausedByUser = state.runState === 'PAUSED_USER';
  const terminal = state.runState === 'COMPLETED' || state.runState === 'STOPPED';
  const startEnabled =
    state.runState === 'IDLE' ||
    terminal ||
    (state.runState === 'REVIEW_READY' && state.dryRun && state.queue.length > 0);
  const progress = Math.min(100, Math.round((state.successCount / state.dailyLimit) * 100));
  const queueMarkup = state.queue
    .map(
      (job, index) => `
        <li class="queue-row">
          <span class="queue-index">${String(index + 1).padStart(2, '0')}</span>
          <div class="queue-copy">
            <strong>${escapeHtml(job.title)}</strong>
            <span>${escapeHtml(job.company)} · ${escapeHtml(job.location)}</span>
          </div>
          <span class="score">${job.score ?? '—'}</span>
        </li>`,
    )
    .join('');
  const logMarkup = state.logs.map((entry) => `<li>${escapeHtml(entry)}</li>`).join('');
  const errorMarkup =
    state.errorSummary === null
      ? ''
      : `<div class="error-summary" role="alert"><strong>${escapeHtml(state.errorSummary)}</strong><p>请停止后重新开始安全检查</p></div>`;

  root.innerHTML = `
    <div class="app-shell">
      <nav class="side-nav" aria-label="主导航">
        <div class="brand-mark" aria-label="BOSS 投递控制台">
          <span class="brand-glyph">B</span>
          <span><strong>投递控制台</strong><small>LOCAL / SAFE</small></span>
        </div>
        <div class="nav-links">
          <button class="nav-link active" type="button"><span>01</span>运行</button>
          <button class="nav-link" type="button"><span>02</span>候选队列</button>
          <button class="nav-link" type="button"><span>03</span>投递记录</button>
          <button class="nav-link" type="button"><span>04</span>设置</button>
        </div>
        <div class="local-note"><span></span>仅连接本机 Ollama</div>
      </nav>

      <main class="workspace">
        <header class="workspace-header">
          <div>
            <p class="eyebrow">今日运行 / ${state.dryRun ? '安全准备' : '正式模式'}</p>
            <h1>${displayStateLabel}</h1>
          </div>
          <div class="status-cluster">
            <span class="status-dot ${active ? 'live' : ''}"></span>
            <span>${displayStateLabel}</span>
          </div>
        </header>

        <section class="run-overview" aria-labelledby="progress-title">
          <div class="progress-copy">
            <p id="progress-title">今日成功投递</p>
            <strong>${state.successCount} / ${state.dailyLimit}</strong>
          </div>
          <div class="countdown-block">
            <span>下一次尝试</span>
            <strong>${escapeHtml(state.countdown)}</strong>
          </div>
          <div class="progress-track" role="progressbar" aria-label="今日成功投递进度" aria-valuenow="${state.successCount}" aria-valuemin="0" aria-valuemax="${state.dailyLimit}">
            <span style="width: ${progress}%"></span>
          </div>
        </section>

        <section class="job-focus" aria-labelledby="current-job-title">
          <div class="section-heading">
            <div><p class="eyebrow">CURRENT</p><h2 id="current-job-title">当前职位</h2></div>
            <span class="stage-label">内部安全边界 ${state.stageLimit}</span>
          </div>
          <div class="current-job">${jobMarkup(state.currentJob, '尚未开始投递')}</div>
          <div class="next-job">
            <span>下一职位</span>
            <div>${jobMarkup(state.nextJob, '队列中暂无下一职位')}</div>
          </div>
        </section>

        <section class="queue-section" aria-labelledby="queue-title">
          <div class="section-heading">
            <div><p class="eyebrow">QUEUE</p><h2 id="queue-title">候选队列</h2></div>
            <span>${state.queue.length} 个待处理</span>
          </div>
          <ol class="queue-list">${queueMarkup || `<li class="empty-state">${emptyReview ? '当前扫描结果均未通过硬规则' : '筛选后职位会显示在这里'}</li>`}</ol>
        </section>

        <section class="log-section" aria-labelledby="log-title">
          <div class="section-heading"><h2 id="log-title">运行日志</h2><span>仅保留公开职位与状态摘要</span></div>
          ${errorMarkup}
          <ul class="log-list">${logMarkup || '<li>暂无运行记录</li>'}</ul>
        </section>
      </main>

      <aside class="inspector" aria-label="运行设置与操作">
        <div class="inspector-heading"><p class="eyebrow">CONTROL</p><h2>运行控制</h2></div>
        <div class="authorization-note">
          <strong>一次点击授权今日运行</strong>
          <p>使用当前 BOSS 账号、现有招呼语和唯一现有简历；南京优先，默认每 10 分钟一次。这是真实对外求职动作。</p>
        </div>
        <div class="actions">
          ${actionButton('START', `正式开始投递（今日最多 ${state.dailyLimit} 次）`, startEnabled, 'primary')}
          ${actionButton('PAUSE', '暂停', active)}
          ${actionButton('RESUME', '恢复', pausedByUser)}
          ${actionButton('STOP', '停止', state.runState !== 'IDLE' && !terminal)}
        </div>

        <section class="settings" aria-labelledby="settings-title">
          <h3 id="settings-title">本次参数</h3>
          <dl>
            <div><dt>每日上限</dt><dd>${state.dailyLimit} 次成功</dd></div>
            <div><dt>发送节奏</dt><dd>每次间隔 ${state.intervalMinutes} 分钟</dd></div>
            <div><dt>发布时间</dt><dd>公开日期最近 ${state.freshnessDays} 天；未公开时间使用当前已验证搜索结果</dd></div>
            <div><dt>城市顺序</dt><dd>${escapeHtml(state.cityOrder.join(' → '))}</dd></div>
            <div><dt>回复处理</dt><dd>不读取、不提醒</dd></div>
          </dl>
        </section>

        <div class="safety-note">
          <span class="safety-icon">✓</span>
          <div><strong>失败即暂停</strong><p>验证码、风控或页面不确定时不会继续操作。</p></div>
        </div>
      </aside>
    </div>
  `;

  root.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.action as RunAction | undefined;
      if (action !== undefined) {
        ports.onAction(action);
      }
    });
  });
}

const initialState: DashboardState = {
  runState: 'IDLE',
  dryRun: true,
  stageLimit: 1,
  successCount: 0,
  dailyLimit: 30,
  intervalMinutes: 10,
  freshnessDays: 7,
  countdown: '--:--',
  currentJob: null,
  nextJob: null,
  queue: [],
  errorSummary: null,
  logs: ['正在等待只读准备或正式开始'],
  cityOrder: ['南京', '句容', '镇江其他'],
};

const appRoot = document.querySelector<HTMLElement>('#app');
if (appRoot !== null) {
  const ports = { onAction: (action: RunAction) => window.bossAuto?.sendAction(action) };
  renderApp(appRoot, initialState, ports);
  window.bossAuto?.onState((state) => renderApp(appRoot, state, ports));
}

import type { Settings } from '@boss-auto/shared';

import type { DashboardState, JobSummary } from '../renderer/app.js';
import type { OrchestratorSnapshot, QueueItem } from './orchestrator.js';

function summary(item: QueueItem | undefined): JobSummary | null {
  if (item === undefined) {
    return null;
  }
  return {
    title: item.job.title,
    company: item.job.company,
    location: [item.job.city, item.job.district].filter(Boolean).join(' · '),
    score: item.aiScore,
  };
}

function countdown(nextAttemptAt: Date | null, now: Date): string {
  if (nextAttemptAt === null) {
    return '--:--';
  }
  const seconds = Math.max(0, Math.ceil((nextAttemptAt.getTime() - now.getTime()) / 1_000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function toDashboardState(
  snapshot: OrchestratorSnapshot,
  settings: Settings,
  now = new Date(),
): DashboardState {
  const logs = [
    snapshot.dryRun ? '安全准备：不会发送任何投递动作' : '正式模式：按内部安全边界与间隔执行',
    `已筛选 ${snapshot.rawCount} 个公开职位，候选 ${snapshot.eligibleCount} 个`,
    '发布时间：公开日期执行最近7天；未公开时间使用当前已验证搜索结果',
  ];
  return {
    runState: snapshot.state,
    dryRun: snapshot.dryRun,
    stageLimit: snapshot.stageLimit,
    successCount: snapshot.successCount,
    dailyLimit: settings.dailySuccessLimit,
    intervalMinutes: settings.intervalMinutes,
    freshnessDays: settings.freshnessDays,
    countdown: countdown(snapshot.nextAttemptAt, now),
    currentJob: snapshot.currentTaskId === null ? null : summary(snapshot.queue[0]),
    nextJob: summary(snapshot.queue[0]),
    queue: snapshot.queue.map((item) => summary(item)).filter((item): item is JobSummary => item !== null),
    errorSummary: snapshot.errorSummary,
    logs,
    cityOrder: ['南京', '句容', '镇江其他'],
  };
}

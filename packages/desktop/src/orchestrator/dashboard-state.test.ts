import { describe, expect, it } from 'vitest';

import { defaultSettings } from '@boss-auto/shared';

import type { OrchestratorSnapshot } from './orchestrator.js';
import { toDashboardState } from './dashboard-state.js';

describe('dashboard state', () => {
  it('describes read-only preparation and the undated-current-search policy truthfully', () => {
    const snapshot: OrchestratorSnapshot = {
      state: 'REVIEW_READY',
      stageLimit: 1,
      rawCount: 15,
      eligibleCount: 4,
      queue: [],
      dryRun: true,
      inFlight: false,
      currentTaskId: null,
      nextAttemptAt: null,
      successCount: 0,
      partialCount: 0,
      failedCount: 0,
      unknownCount: 0,
      skippedCount: 0,
      errorSummary: null,
    };

    const state = toDashboardState(snapshot, defaultSettings);

    expect(state.logs).toContain('安全准备：不会发送任何投递动作');
    expect(state.logs).toContain('发布时间：公开日期执行最近7天；未公开时间使用当前已验证搜索结果');
  });
});

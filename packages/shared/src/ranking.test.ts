import { describe, expect, it } from 'vitest';

import type { JobCandidate } from './contracts.js';
import { rankCandidates, type RankedCandidate } from './ranking.js';

function candidate(
  title: string,
  city: string,
  district: string,
  overrides: Partial<JobCandidate & { aiScore: number }> = {},
): RankedCandidate {
  return {
    bossJobId: title,
    url: `https://www.zhipin.com/job_detail/${encodeURIComponent(title)}.html`,
    title,
    company: '普通公司',
    city,
    district,
    description: '大模型技术支持',
    companyDescription: '',
    publishedAt: '2026-07-15T00:00:00.000Z',
    recruiterActivity: 'OTHER',
    communicationState: 'NEW',
    scanOrder: 0,
    aiScore: 60,
    ...overrides,
  };
}

describe('candidate ranking', () => {
  it('orders Nanjing before Jurong before other Zhenjiang', () => {
    const result = rankCandidates([
      candidate('镇江', '镇江', '京口区', { aiScore: 100 }),
      candidate('句容', '镇江', '句容市', { aiScore: 100 }),
      candidate('南京', '南京', '雨花台区', { aiScore: 60 }),
    ], []);

    expect(result.map(({ title }) => title)).toEqual(['南京', '句容', '镇江']);
  });

  it('uses intent company activity freshness score and scan order as stable tie breakers', () => {
    const result = rankCandidates([
      candidate('普通', '南京', '雨花台区', { company: '普通公司', recruiterActivity: 'NOW', scanOrder: 0 }),
      candidate('意向旧', '南京', '雨花台区', { company: '意向公司', recruiterActivity: 'OTHER', publishedAt: '2026-07-14T00:00:00.000Z', aiScore: 99, scanOrder: 2 }),
      candidate('意向新', '南京', '雨花台区', { company: '意向公司', recruiterActivity: 'NOW', publishedAt: '2026-07-15T01:00:00.000Z', aiScore: 80, scanOrder: 3 }),
      candidate('意向新高分', '南京', '雨花台区', { company: '意向公司', recruiterActivity: 'NOW', publishedAt: '2026-07-15T01:00:00.000Z', aiScore: 90, scanOrder: 4 }),
    ], ['意向公司']);

    expect(result.map(({ title }) => title)).toEqual(['意向新高分', '意向新', '意向旧', '普通']);
  });
});

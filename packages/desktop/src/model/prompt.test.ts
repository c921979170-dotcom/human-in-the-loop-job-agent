import { describe, expect, it } from 'vitest';

import type { JobCandidate } from '@boss-auto/shared';

import { buildClassificationMessages } from './prompt.js';

const job: JobCandidate = {
  bossJobId: 'prompt-fixture',
  url: 'https://www.zhipin.com/job_detail/prompt-fixture.html',
  title: '网络运维工程师',
  company: '脱敏公司',
  city: '南京',
  district: '雨花台区',
  description: '负责交换机、路由器和园区网络维护',
  companyDescription: '企业技术服务',
  publishedAt: '',
  recruiterActivity: 'TODAY',
  communicationState: 'NEW',
  scanOrder: 0,
};

describe('classification prompt', () => {
  it('allows IT operations/support while naming non-IT physical false positives', () => {
    const [system] = buildClassificationMessages(job, []);

    expect(system?.content).toContain('IT系统、软件、网络、数据库、桌面运维或技术支持可以 APPLY');
    expect(system?.content).toContain('物业、机械、产线、电气、弱电、基站现场维护');
    expect(system?.content).toContain('没有明确智能技术关系时必须 SKIP');
  });

  it('does not expose freshness evidence to the relevance model as a rule signal', () => {
    const [, user] = buildClassificationMessages(job, [
      '当前BOSS搜索结果（时间未公开）',
      '智能知识库',
    ]);

    expect(user?.content).not.toContain('当前BOSS搜索结果');
    expect(user?.content).toContain('智能知识库');
  });
});

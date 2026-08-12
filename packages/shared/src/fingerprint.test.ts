import { describe, expect, it } from 'vitest';

import type { JobCandidate } from './contracts.js';
import { fingerprintJob } from './fingerprint.js';

const base: JobCandidate = {
  bossJobId: null,
  url: 'https://www.zhipin.com/job_detail/example.html?ka=search_list_1',
  title: ' AI 技术支持 ',
  company: '示例科技（南京）有限公司',
  city: '南京',
  district: '雨花台区',
  description: '公开职位描述',
  companyDescription: '',
  publishedAt: '2026-07-15T00:00:00.000Z',
  recruiterActivity: 'TODAY',
  communicationState: 'NEW',
  scanOrder: 0,
};

describe('job fingerprint', () => {
  it('uses the stable Boss id when available', () => {
    expect(fingerprintJob({ ...base, bossJobId: 'abc123' })).toBe('boss:abc123');
  });

  it('normalizes whitespace case punctuation and URL query in fallback mode', () => {
    const a = fingerprintJob(base);
    const b = fingerprintJob({
      ...base,
      title: 'ai技术支持',
      company: '示例科技(南京)有限公司',
      url: 'https://www.zhipin.com/job_detail/example.html?from=chat',
    });

    expect(a).toBe(b);
    expect(a).toMatch(/^fallback:[a-f0-9]{64}$/);
  });

  it('changes when the normalized job identity changes', () => {
    expect(fingerprintJob(base)).not.toBe(fingerprintJob({ ...base, title: 'AI运维工程师' }));
  });
});

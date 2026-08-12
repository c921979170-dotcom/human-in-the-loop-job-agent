import { describe, expect, it, vi } from 'vitest';

import type { JobCandidate, ModelDecision } from '@boss-auto/shared';

import {
  runPipelineQuality,
  type PipelineQualityFixture,
  type PipelineQualityModel,
} from './run-model-quality.js';

function job(overrides: Partial<JobCandidate>): JobCandidate {
  return {
    bossJobId: 'quality-fixture',
    url: 'https://www.zhipin.com/job_detail/quality-fixture.html',
    title: '技术支持工程师',
    company: '脱敏示例公司',
    city: '南京',
    district: '雨花台区',
    description: '负责企业平台部署和故障排查',
    companyDescription: '企业软件服务',
    publishedAt: '',
    recruiterActivity: 'TODAY',
    communicationState: 'NEW',
    scanOrder: 0,
    ...overrides,
  };
}

function modelWith(
  classify: (job: JobCandidate, signals: readonly string[]) => Promise<ModelDecision>,
): PipelineQualityModel & { classify: ReturnType<typeof vi.fn>; unload: ReturnType<typeof vi.fn> } {
  return {
    classify: vi.fn(classify),
    unload: vi.fn(() => Promise.resolve()),
  };
}

describe('live pipeline model-quality runner', () => {
  it('uses hard rules before Ollama and emits only redacted result fields', async () => {
    const fixtures: PipelineQualityFixture[] = [
      {
        sampleId: 'hard-skip',
        expectedDecision: 'SKIP',
        job: job({ title: 'AI课程销售', description: '负责电话销售和课程顾问转化' }),
      },
      {
        sampleId: 'hard-apply',
        expectedDecision: 'APPLY',
        job: job({ title: 'AI运维工程师', description: '负责大模型平台部署与技术支持' }),
      },
      {
        sampleId: 'model-apply',
        expectedDecision: 'APPLY',
        job: job({ description: '负责企业智能知识库平台部署、排障和客户技术支持' }),
      },
    ];
    const model = modelWith(() => Promise.resolve({
      decision: 'APPLY',
      score: 88,
      reason: '企业智能知识库技术支持',
      matchedSignals: ['智能知识库'],
    }));

    const document = await runPipelineQuality(fixtures, model, new Date('2026-07-20T08:00:00.000Z'));

    expect(model.classify).toHaveBeenCalledTimes(1);
    expect(model.unload).toHaveBeenCalledTimes(1);
    expect(document.samples).toEqual([
      expect.objectContaining({ sampleId: 'hard-skip', hardExcluded: true, observedDecision: 'SKIP' }),
      expect.objectContaining({ sampleId: 'hard-apply', hardExcluded: false, observedDecision: 'APPLY' }),
      expect.objectContaining({ sampleId: 'model-apply', hardExcluded: false, observedDecision: 'APPLY' }),
    ]);
    for (const sample of document.samples) {
      expect(Object.keys(sample).sort()).toEqual([
        'expectedDecision',
        'hardExcluded',
        'observedDecision',
        'sampleId',
        'structuredOutputAttempts',
      ]);
      expect(JSON.stringify(sample)).not.toContain('脱敏示例公司');
      expect(JSON.stringify(sample)).not.toContain('job_detail');
    }
  });

  it('records a closed failure and unloads when Ollama cannot produce a valid decision', async () => {
    const model = modelWith(() => Promise.reject(new Error('invalid decision twice')));

    const document = await runPipelineQuality([
      {
        sampleId: 'model-failure',
        expectedDecision: 'APPLY',
        job: job({ description: '负责企业智能知识库平台部署和故障分析' }),
      },
    ], model, new Date('2026-07-20T08:00:00.000Z'));

    expect(document.samples[0]).toMatchObject({
      observedDecision: 'SKIP',
      structuredOutputAttempts: [false, false],
    });
    expect(model.unload).toHaveBeenCalledTimes(1);
  });
});

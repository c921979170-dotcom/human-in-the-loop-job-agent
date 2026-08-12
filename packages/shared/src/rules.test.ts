import { describe, expect, it } from 'vitest';

import type { JobCandidate } from './contracts.js';
import { evaluateHardRules } from './rules.js';

const now = new Date('2026-07-15T12:00:00.000Z');

function job(overrides: Partial<JobCandidate> = {}): JobCandidate {
  return {
    bossJobId: 'job-1',
    url: 'https://www.zhipin.com/job_detail/job-1.html',
    title: '运维工程师',
    company: '示例公司',
    city: '南京',
    district: '雨花台区',
    description: '负责企业系统运维',
    companyDescription: '',
    publishedAt: now.toISOString(),
    recruiterActivity: 'TODAY',
    communicationState: 'NEW',
    scanOrder: 0,
    ...overrides,
  };
}

describe('hard screening rules', () => {
  it.each([
    ['AI课程销售', '负责电话销售'],
    ['客服专员', '呼叫中心接听'],
    ['贷款推广顾问', '推广金融贷款产品'],
    ['AI培训学员', '入职前需要缴纳培训费'],
  ])('hard rejects excluded work: %s', (title, description) => {
    expect(evaluateHardRules(job({ title, description }), now).kind).toBe('REJECT');
  });

  it.each([
    ['物业运维', '负责园区水电、空调和消防设施巡检'],
    ['设备运维工程师', '负责机械设备点检、润滑、维修和备件管理'],
    ['产线运维工程师', '负责生产线控制柜、传感器和电机维护'],
    ['电气运维工程师', '负责配电柜、变频器和电气图纸'],
    ['弱电技术支持', '负责摄像头、门禁和停车系统安装'],
    ['通信运维工程师', '负责基站巡检、传输设备和线路抢修'],
  ])('rejects non-IT physical operations without an intelligent-technology signal: %s', (title, description) => {
    expect(evaluateHardRules(job({ title, description }), now)).toMatchObject({
      kind: 'REJECT',
      code: 'EXCLUDED_ROLE',
    });
  });

  it('keeps generic IT operations and technical support eligible for model review', () => {
    expect(evaluateHardRules(job({
      title: '网络运维工程师',
      description: '负责交换机、路由器、防火墙和园区网络维护',
    }), now)).toMatchObject({ kind: 'MODEL' });
  });

  it('does not exclude physical operations when the job has an explicit AI platform signal', () => {
    expect(evaluateHardRules(job({
      title: 'AI产线平台运维工程师',
      description: '负责大模型质检平台、推理服务和产线系统集成',
    }), now)).toMatchObject({ kind: 'APPLY' });
  });

  it('rejects a job outside Nanjing and Zhenjiang', () => {
    expect(evaluateHardRules(job({ city: '上海', district: '浦东新区' }), now)).toMatchObject({
      kind: 'REJECT',
      code: 'OUTSIDE_LOCATION',
    });
  });

  it('accepts the exact seven-day freshness boundary', () => {
    const result = evaluateHardRules(job({ publishedAt: '2026-07-08T12:00:00.000Z' }), now);
    expect(result.kind).not.toBe('REJECT');
  });

  it('rejects a job older than seven days', () => {
    expect(evaluateHardRules(job({ publishedAt: '2026-07-08T11:59:59.999Z' }), now)).toMatchObject({
      kind: 'REJECT',
      code: 'STALE_JOB',
    });
  });

  it('allows an undated job from the validated current BOSS search when the policy is enabled', () => {
    expect(evaluateHardRules(
      job({ publishedAt: '' }),
      now,
      7,
      { allowUndatedCurrentSearch: true },
    )).toMatchObject({
      kind: 'MODEL',
      signals: [],
    });
  });

  it('still rejects a non-empty malformed publication time when the undated policy is enabled', () => {
    expect(evaluateHardRules(
      job({ publishedAt: 'not-a-date' }),
      now,
      7,
      { allowUndatedCurrentSearch: true },
    )).toMatchObject({
      kind: 'REJECT',
      code: 'INVALID_DATE',
    });
  });

  it('directly applies on strong AI operations/support signals', () => {
    expect(evaluateHardRules(job({
      title: 'AI技术支持工程师',
      description: '负责大模型、Agent、Ollama和vLLM推理服务部署排障',
    }), now)).toMatchObject({ kind: 'APPLY' });
  });

  it('rejects automation-only industrial context without an explicit AI signal', () => {
    expect(evaluateHardRules(job({
      title: '运维工程师',
      description: '负责自动化产线PLC和MES系统维护',
    }), now)).toMatchObject({ kind: 'REJECT', code: 'EXCLUDED_ROLE' });
  });

  it('rejects jobs that are no longer new', () => {
    expect(evaluateHardRules(job({ communicationState: 'CONTINUE' }), now)).toMatchObject({
      kind: 'REJECT',
      code: 'ALREADY_CONTACTED',
    });
  });
});

import { describe, expect, it } from 'vitest';

import {
  BridgeHeartbeatSchema,
  JobCandidateSchema,
  MessageEnvelopeSchema,
  ModelDecisionSchema,
  RunActionSchema,
  SettingsSchema,
  defaultSettings,
} from './contracts.js';

const validJob = {
  bossJobId: 'abc',
  url: 'https://www.zhipin.com/job_detail/abc.html',
  title: 'AI技术支持',
  company: '示例公司',
  city: '南京',
  district: '雨花台区',
  description: '负责大模型部署',
  companyDescription: 'AI应用公司',
  publishedAt: '2026-07-15T00:00:00.000Z',
  recruiterActivity: 'TODAY',
  communicationState: 'NEW',
  scanOrder: 0,
} as const;

describe('shared contracts', () => {
  it('represents an unverifiable publish time only as an explicit empty string', () => {
    expect(JobCandidateSchema.safeParse({ ...validJob, publishedAt: '' }).success).toBe(true);
    expect(JobCandidateSchema.safeParse({ ...validJob, publishedAt: 'unknown' }).success).toBe(false);
  });

  it('accepts only the strict heartbeat control frame', () => {
    const heartbeat = {
      version: 1,
      type: 'HEARTBEAT',
      nonce: 'heartbeat-1',
    } as const;

    expect(BridgeHeartbeatSchema.parse(heartbeat)).toEqual(heartbeat);
    expect(BridgeHeartbeatSchema.safeParse({ ...heartbeat, nonce: '' }).success).toBe(false);
    expect(BridgeHeartbeatSchema.safeParse({ ...heartbeat, token: 'secret' }).success).toBe(false);
    expect(BridgeHeartbeatSchema.safeParse({ ...heartbeat, type: 'SCAN_REQUEST' }).success).toBe(false);
  });

  it('rejects a model decision outside the APPLY/SKIP protocol', () => {
    const result = ModelDecisionSchema.safeParse({
      decision: 'REVIEW',
      score: 90,
      reason: '需要人工确认',
      matchedSignals: [],
    });

    expect(result.success).toBe(false);
  });

  it('rejects scores outside the integer 0-100 range', () => {
    expect(ModelDecisionSchema.safeParse({ decision: 'APPLY', score: 100.5, reason: 'x', matchedSignals: [] }).success).toBe(false);
    expect(ModelDecisionSchema.safeParse({ decision: 'APPLY', score: 101, reason: 'x', matchedSignals: [] }).success).toBe(false);
  });

  it('applies the confirmed settings defaults', () => {
    expect(defaultSettings).toMatchObject({
      dailySuccessLimit: 30,
      intervalMinutes: 10,
      freshnessDays: 7,
      rawCandidateLimit: 120,
      eligibleQueueLimit: 40,
      cityOrder: ['NANJING', 'JURONG', 'ZHENJIANG_OTHER'],
      modelName: 'gemma3:1b',
    });
    expect(SettingsSchema.parse(defaultSettings)).toEqual(defaultSettings);
  });

  it('rejects an interval outside five to sixty minutes', () => {
    expect(SettingsSchema.safeParse({ ...defaultSettings, intervalMinutes: 4 }).success).toBe(false);
    expect(SettingsSchema.safeParse({ ...defaultSettings, intervalMinutes: 61 }).success).toBe(false);
  });

  it('accepts minimum public job fields', () => {
    expect(JobCandidateSchema.parse(validJob)).toEqual(validJob);
  });

  it('accepts a missing stable Boss job id for fingerprint fallback', () => {
    expect(JobCandidateSchema.safeParse({ ...validJob, bossJobId: null }).success).toBe(true);
  });

  it('rejects private chat data from a job candidate', () => {
    expect(JobCandidateSchema.safeParse({ ...validJob, chatMessages: ['private'] }).success).toBe(false);
  });

  it('accepts only the explicit desktop run actions', () => {
    expect(RunActionSchema.parse('PREPARE')).toBe('PREPARE');
    expect(RunActionSchema.parse('START')).toBe('START');
    expect(RunActionSchema.parse('APPROVE_LIVE')).toBe('APPROVE_LIVE');
    expect(RunActionSchema.safeParse('SEND_ARBITRARY_COMMAND').success).toBe(false);
  });

  it('validates session and task identifiers on wire messages', () => {
    expect(MessageEnvelopeSchema.safeParse({
      version: 1,
      sessionId: 'run-1',
      taskId: 'task-1',
      type: 'SCAN_REQUEST',
      payload: {},
    }).success).toBe(true);
    expect(MessageEnvelopeSchema.safeParse({
      version: 1,
      sessionId: '',
      taskId: 'task-1',
      type: 'SCAN_REQUEST',
      payload: {},
    }).success).toBe(false);
  });
});

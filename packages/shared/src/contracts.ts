import { z } from 'zod';

import {
  communicationStates,
  deliveryStatuses,
  messageTypes,
  recruiterActivities,
  runActions,
  runStates,
} from './domain.js';

export const JobCandidateSchema = z.object({
  bossJobId: z.string().min(1).nullable(),
  url: z.string().url(),
  title: z.string().min(1),
  company: z.string().min(1),
  city: z.string().min(1),
  district: z.string(),
  description: z.string(),
  companyDescription: z.string(),
  publishedAt: z.union([z.string().datetime({ offset: true }), z.literal('')]),
  recruiterActivity: z.enum(recruiterActivities),
  communicationState: z.enum(communicationStates),
  scanOrder: z.number().int().nonnegative(),
}).strict();

export const ModelDecisionSchema = z.object({
  decision: z.enum(['APPLY', 'SKIP']),
  score: z.number().int().min(0).max(100),
  reason: z.string().min(1).max(240),
  matchedSignals: z.array(z.string().min(1).max(80)).max(20),
}).strict();

export const SettingsSchema = z.object({
  dailySuccessLimit: z.number().int().min(1).max(30),
  intervalMinutes: z.number().int().min(5).max(60),
  freshnessDays: z.literal(7),
  undatedCurrentSearchPolicy: z
    .literal('ALLOW_VALIDATED_CURRENT_SEARCH')
    .default('ALLOW_VALIDATED_CURRENT_SEARCH'),
  rawCandidateLimit: z.number().int().min(1).max(120),
  eligibleQueueLimit: z.number().int().min(1).max(40),
  cityOrder: z.tuple([
    z.literal('NANJING'),
    z.literal('JURONG'),
    z.literal('ZHENJIANG_OTHER'),
  ]),
  intentCompanies: z.array(z.string().min(1)).default([]),
  modelName: z.string().min(1),
}).strict();

export type Settings = z.infer<typeof SettingsSchema>;

export const defaultSettings = {
  dailySuccessLimit: 30,
  intervalMinutes: 10,
  freshnessDays: 7,
  undatedCurrentSearchPolicy: 'ALLOW_VALIDATED_CURRENT_SEARCH',
  rawCandidateLimit: 120,
  eligibleQueueLimit: 40,
  cityOrder: ['NANJING', 'JURONG', 'ZHENJIANG_OTHER'],
  intentCompanies: [],
  modelName: 'gemma3:1b',
} as const satisfies Settings;

export const RunRecordSchema = z.object({
  id: z.string().min(1),
  date: z.string().date(),
  state: z.enum(runStates),
  stageLimit: z.union([z.literal(1), z.literal(3), z.literal(10), z.literal(30)]),
  successCount: z.number().int().nonnegative(),
  partialCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  unknownCount: z.number().int().nonnegative(),
  currentTaskId: z.string().min(1).nullable(),
  nextAttemptAt: z.string().datetime({ offset: true }).nullable(),
}).strict();

export const DeliveryRecordSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  bossJobId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  greetingStatus: z.enum(['NOT_STARTED', 'SENT', 'FAILED', 'UNKNOWN']),
  resumeStatus: z.enum(['NOT_STARTED', 'SENT', 'FAILED', 'UNKNOWN']),
  finalStatus: z.enum(deliveryStatuses),
  startedAt: z.string().datetime({ offset: true }),
  completedAt: z.string().datetime({ offset: true }).nullable(),
  failureCode: z.string().min(1).nullable(),
  errorSummary: z.string().max(500).nullable(),
}).strict();

export const BridgeHeartbeatSchema = z.object({
  version: z.literal(1),
  type: z.literal('HEARTBEAT'),
  nonce: z.string().min(1).max(80),
}).strict();

export const MessageEnvelopeSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  taskId: z.string().min(1),
  type: z.enum(messageTypes),
  payload: z.unknown(),
}).strict();

export const RunActionSchema = z.enum(runActions);

export type JobCandidate = z.infer<typeof JobCandidateSchema>;
export type ModelDecision = z.infer<typeof ModelDecisionSchema>;
export type RunRecord = z.infer<typeof RunRecordSchema>;
export type DeliveryRecord = z.infer<typeof DeliveryRecordSchema>;
export type BridgeHeartbeat = z.infer<typeof BridgeHeartbeatSchema>;
export type MessageEnvelope = z.infer<typeof MessageEnvelopeSchema>;
export type RunAction = z.infer<typeof RunActionSchema>;

export type RunScanEvent = {
  scanOrder: number;
  stableFingerprint: string;
  cityBucket: 'NANJING' | 'JURONG' | 'ZHENJIANG_OTHER';
  publishedAt: string;
  dedupeOutcome: 'FIRST_SEEN' | 'DUPLICATE_IN_SCAN' | 'PERMANENTLY_BLOCKED';
  hardRuleOutcome: 'APPLY' | 'MODEL' | 'REJECT' | 'NOT_EVALUATED';
  rejectionCode:
    | 'ALREADY_CONTACTED'
    | 'EXCLUDED_ROLE'
    | 'OUTSIDE_LOCATION'
    | 'STALE_JOB'
    | 'INVALID_DATE'
    | null;
  modelDecision: 'APPLY' | 'SKIP' | null;
  eligible: boolean;
};

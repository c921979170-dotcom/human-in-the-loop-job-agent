export const runStates = [
  'IDLE',
  'PREFLIGHT',
  'SCANNING',
  'CLASSIFYING',
  'REVIEW_READY',
  'RUNNING',
  'PAUSED_USER',
  'PAUSED_ERROR',
  'COMPLETED',
  'STOPPED',
] as const;

export const recruiterActivities = ['NOW', 'TODAY', 'WEEK', 'OTHER', 'UNKNOWN'] as const;

export const communicationStates = [
  'NEW',
  'CONTACTED',
  'APPLIED',
  'CONTINUE',
  'CLOSED',
  'UNKNOWN',
] as const;

export const cityBuckets = ['NANJING', 'JURONG', 'ZHENJIANG_OTHER'] as const;

export const deliveryStatuses = [
  'PENDING',
  'SUCCESS',
  'PARTIAL',
  'FAILED',
  'UNKNOWN',
  'SKIPPED',
] as const;

export const messageTypes = [
  'HEALTH_REQUEST',
  'HEALTH_RESULT',
  'SCAN_REQUEST',
  'SCAN_RESULT',
  'DELIVERY_REQUEST',
  'DELIVERY_RESULT',
  'PAUSE_REQUEST',
  'ERROR',
] as const;

export const runActions = [
  'PREPARE',
  'START',
  'APPROVE_LIVE',
  'PAUSE',
  'RESUME',
  'STOP',
  'PROMOTE_STAGE',
] as const;

export type RunState = (typeof runStates)[number];
export type RecruiterActivity = (typeof recruiterActivities)[number];
export type CommunicationState = (typeof communicationStates)[number];
export type CityBucket = (typeof cityBuckets)[number];
export type DeliveryStatus = (typeof deliveryStatuses)[number];
export type MessageType = (typeof messageTypes)[number];

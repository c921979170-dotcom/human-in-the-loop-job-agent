import type { RunState } from './domain.js';

export type RunEvent =
  | 'START'
  | 'PREFLIGHT_OK'
  | 'SCAN_COMPLETE'
  | 'CLASSIFICATION_COMPLETE'
  | 'BEGIN_DELIVERY'
  | 'DELIVERY_SUCCEEDED'
  | 'DELIVERY_FAILED'
  | 'COMPLETE'
  | 'PAUSE_USER'
  | 'PAUSE_ERROR'
  | 'RESUME'
  | 'STOP';

const transitions: Partial<Record<RunState, Partial<Record<RunEvent, RunState>>>> = {
  IDLE: { START: 'PREFLIGHT', STOP: 'STOPPED' },
  PREFLIGHT: { PREFLIGHT_OK: 'SCANNING', PAUSE_ERROR: 'PAUSED_ERROR', STOP: 'STOPPED' },
  SCANNING: { SCAN_COMPLETE: 'CLASSIFYING', PAUSE_USER: 'PAUSED_USER', PAUSE_ERROR: 'PAUSED_ERROR', STOP: 'STOPPED' },
  CLASSIFYING: { CLASSIFICATION_COMPLETE: 'REVIEW_READY', PAUSE_USER: 'PAUSED_USER', PAUSE_ERROR: 'PAUSED_ERROR', STOP: 'STOPPED' },
  REVIEW_READY: { BEGIN_DELIVERY: 'RUNNING', PAUSE_USER: 'PAUSED_USER', PAUSE_ERROR: 'PAUSED_ERROR', STOP: 'STOPPED' },
  RUNNING: {
    DELIVERY_SUCCEEDED: 'RUNNING',
    DELIVERY_FAILED: 'RUNNING',
    COMPLETE: 'COMPLETED',
    PAUSE_USER: 'PAUSED_USER',
    PAUSE_ERROR: 'PAUSED_ERROR',
    STOP: 'STOPPED',
  },
  PAUSED_USER: { RESUME: 'PREFLIGHT', STOP: 'STOPPED' },
  PAUSED_ERROR: { RESUME: 'PREFLIGHT', STOP: 'STOPPED' },
};

export function transition(state: RunState, event: RunEvent): RunState {
  const next = transitions[state]?.[event];
  if (!next) {
    throw new Error(`Invalid transition: ${state} + ${event}`);
  }
  return next;
}

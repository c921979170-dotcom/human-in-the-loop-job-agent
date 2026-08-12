import { describe, expect, it } from 'vitest';

import { transition } from './state-machine.js';

describe('run state machine', () => {
  it('follows the required happy path', () => {
    expect(transition('IDLE', 'START')).toBe('PREFLIGHT');
    expect(transition('PREFLIGHT', 'PREFLIGHT_OK')).toBe('SCANNING');
    expect(transition('SCANNING', 'SCAN_COMPLETE')).toBe('CLASSIFYING');
    expect(transition('CLASSIFYING', 'CLASSIFICATION_COMPLETE')).toBe('REVIEW_READY');
    expect(transition('REVIEW_READY', 'BEGIN_DELIVERY')).toBe('RUNNING');
    expect(transition('RUNNING', 'COMPLETE')).toBe('COMPLETED');
  });

  it('rejects an event that is invalid for the current state', () => {
    expect(() => transition('IDLE', 'DELIVERY_SUCCEEDED')).toThrow('Invalid transition');
  });

  it.each(['PREFLIGHT', 'SCANNING', 'CLASSIFYING', 'REVIEW_READY', 'RUNNING'] as const)(
    'fails closed from %s on an operational error',
    (state) => {
      expect(transition(state, 'PAUSE_ERROR')).toBe('PAUSED_ERROR');
    },
  );

  it('resumes through preflight rather than replaying the last action', () => {
    expect(transition('PAUSED_ERROR', 'RESUME')).toBe('PREFLIGHT');
    expect(transition('PAUSED_USER', 'RESUME')).toBe('PREFLIGHT');
  });

  it('keeps delivery outcomes inside RUNNING until an explicit completion event', () => {
    expect(transition('RUNNING', 'DELIVERY_SUCCEEDED')).toBe('RUNNING');
    expect(transition('RUNNING', 'DELIVERY_FAILED')).toBe('RUNNING');
  });

  it('supports explicit user pause and stop', () => {
    expect(transition('RUNNING', 'PAUSE_USER')).toBe('PAUSED_USER');
    expect(transition('SCANNING', 'STOP')).toBe('STOPPED');
  });
});

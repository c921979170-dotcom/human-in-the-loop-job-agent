import { describe, expect, it, vi } from 'vitest';

import { handleBridgeFrame } from './frame-handler.js';

describe('handleBridgeFrame', () => {
  it('echoes a valid heartbeat without dispatching a business envelope', () => {
    const send = vi.fn();
    const onEnvelope = vi.fn();
    const raw = JSON.stringify({ nonce: 'nonce-1', type: 'HEARTBEAT', version: 1 });

    expect(handleBridgeFrame(raw, { send, onEnvelope })).toBe(true);
    expect(send).toHaveBeenCalledWith(
      JSON.stringify({ version: 1, type: 'HEARTBEAT', nonce: 'nonce-1' }),
    );
    expect(onEnvelope).not.toHaveBeenCalled();
  });

  it('dispatches a valid business envelope without echoing it', () => {
    const send = vi.fn();
    const onEnvelope = vi.fn();
    const envelope = {
      version: 1,
      sessionId: 'desktop-session',
      taskId: 'task-1',
      type: 'HEALTH_REQUEST',
      payload: { requestedAt: 'now' },
    } as const;

    expect(handleBridgeFrame(JSON.stringify(envelope), { send, onEnvelope })).toBe(true);
    expect(onEnvelope).toHaveBeenCalledWith(envelope);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed JSON', '{bad-json'],
    [
      'a schema-invalid heartbeat',
      JSON.stringify({ version: 1, type: 'HEARTBEAT', nonce: 'nonce-1', token: 'secret' }),
    ],
    [
      'a schema-invalid business envelope',
      JSON.stringify({
        version: 1,
        sessionId: '',
        taskId: 'task-1',
        type: 'HEALTH_REQUEST',
        payload: null,
      }),
    ],
  ])('rejects %s without echo or business dispatch', (_description, raw) => {
    const send = vi.fn();
    const onEnvelope = vi.fn();

    expect(handleBridgeFrame(raw, { send, onEnvelope })).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(onEnvelope).not.toHaveBeenCalled();
  });
});

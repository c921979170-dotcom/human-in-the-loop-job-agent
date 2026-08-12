import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';

import { BridgeHeartbeatSchema, type MessageEnvelope } from '@boss-auto/shared';

import { LocalBridge } from './bridge.js';
import { loadOrCreatePairingToken } from './pairing.js';

const token = 'a'.repeat(64);

function envelope(overrides: Partial<MessageEnvelope> = {}): MessageEnvelope {
  return {
    version: 1,
    sessionId: 'session-current',
    taskId: 'task-1',
    type: 'SCAN_RESULT',
    payload: { jobs: [] },
    ...overrides,
  };
}

async function waitForOpen(socket: WebSocket): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
}

async function waitForClose(socket: WebSocket): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      socket.off('close', onClose);
      socket.off('error', onError);
    };
    const onClose = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    socket.once('close', onClose);
    socket.once('error', onError);
  });
}

async function waitForCondition(condition: () => boolean, failureMessage: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(failureMessage);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function rawDataToText(data: RawData): string {
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('utf8');
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return data.toString('utf8');
}

async function nextJson<T>(socket: WebSocket): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    socket.once('message', (data) => {
      try {
        resolve(JSON.parse(rawDataToText(data)) as T);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once('error', reject);
  });
}

describe('loadOrCreatePairingToken', () => {
  const tempDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirectories.splice(0).map(async (directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it('creates one persistent 32-byte random token', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'boss-auto-pairing-'));
    tempDirectories.push(directory);
    const path = join(directory, 'pairing-token');

    const first = await loadOrCreatePairingToken(path);
    const second = await loadOrCreatePairingToken(path);

    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(second).toBe(first);
    expect((await readFile(path, 'utf8')).trim()).toBe(first);
  });
});

describe('LocalBridge', () => {
  let bridge: LocalBridge | undefined;

  afterEach(async () => {
    await bridge?.stop();
    bridge = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([0, -1, 1.5])('rejects invalid heartbeat interval %s', (heartbeatIntervalMs) => {
    expect(
      () => new LocalBridge({ token, currentSessionId: 'session-current', heartbeatIntervalMs }),
    ).toThrow('heartbeatIntervalMs must be a positive integer');
  });

  it('binds only to 127.0.0.1 and authenticates the health endpoint', async () => {
    bridge = new LocalBridge({ token, currentSessionId: 'session-current' });
    const address = await bridge.start(0);

    expect(address.host).toBe('127.0.0.1');
    await expect(fetch(`http://${address.host}:${address.port}/health`)).resolves.toMatchObject({
      status: 401,
    });
    await expect(
      fetch(`http://${address.host}:${address.port}/health`, {
        headers: { authorization: 'Bearer wrong-token' },
      }),
    ).resolves.toMatchObject({ status: 401 });
    const response = await fetch(`http://${address.host}:${address.port}/health`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('rejects WebSocket upgrades with a missing or wrong token', async () => {
    bridge = new LocalBridge({ token, currentSessionId: 'session-current' });
    const address = await bridge.start(0);

    for (const query of ['', '?token=wrong-token']) {
      const socket = new WebSocket(`ws://${address.host}:${address.port}/ws${query}`);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        socket.once('unexpected-response', (_request, response) => {
          response.resume();
          resolve(response.statusCode);
        });
        socket.once('error', (error) => {
          if (error.message.includes('Unexpected server response')) {
            return;
          }
          reject(error);
        });
      });
      expect(status).toBe(401);
    }
  });

  it('closes the connection on an invalid message envelope', async () => {
    const received: MessageEnvelope[] = [];
    bridge = new LocalBridge({
      token,
      currentSessionId: 'session-current',
      onMessage: (message) => received.push(message),
    });
    const address = await bridge.start(0);
    const socket = new WebSocket(`ws://${address.host}:${address.port}/ws?token=${token}`);
    await waitForOpen(socket);

    const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
    socket.send(JSON.stringify({ hello: 'world' }));

    await expect(closed).resolves.toBe(1008);
    expect(received).toEqual([]);
  });

  it('silently consumes heartbeat echoes without interrupting business dispatch', async () => {
    const received: MessageEnvelope[] = [];
    const subscribed: MessageEnvelope[] = [];
    let resolveAccepted: (() => void) | undefined;
    const accepted = new Promise<void>((resolve) => {
      resolveAccepted = resolve;
    });
    bridge = new LocalBridge({
      token,
      currentSessionId: 'session-current',
      heartbeatIntervalMs: 10,
      onMessage: (message) => {
        received.push(message);
        resolveAccepted?.();
      },
    });
    bridge.subscribe((message) => subscribed.push(message));
    const address = await bridge.start(0);
    const socket = new WebSocket(`ws://${address.host}:${address.port}/ws?token=${token}`);
    await waitForOpen(socket);

    const heartbeat = BridgeHeartbeatSchema.parse(await nextJson<unknown>(socket));
    socket.send(JSON.stringify(heartbeat));

    expect(received).toEqual([]);
    expect(subscribed).toEqual([]);

    socket.send(JSON.stringify(envelope()));
    await accepted;
    expect(received).toEqual([envelope()]);
    expect(subscribed).toEqual([envelope()]);
  });

  it('owns and clears a heartbeat interval for each authenticated socket', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    bridge = new LocalBridge({
      token,
      currentSessionId: 'session-current',
      heartbeatIntervalMs: 10,
    });
    const address = await bridge.start(0);
    const firstSocket = new WebSocket(`ws://${address.host}:${address.port}/ws?token=${token}`);
    const secondSocket = new WebSocket(`ws://${address.host}:${address.port}/ws?token=${token}`);
    await Promise.all([waitForOpen(firstSocket), waitForOpen(secondSocket)]);

    const firstMessages: unknown[] = [];
    const secondMessages: unknown[] = [];
    firstSocket.on('message', (data) => {
      firstMessages.push(JSON.parse(rawDataToText(data)) as unknown);
    });
    secondSocket.on('message', (data) => {
      secondMessages.push(JSON.parse(rawDataToText(data)) as unknown);
    });

    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(10);
    await waitForCondition(
      () => firstMessages.length === 1 && secondMessages.length === 1,
      'both sockets did not receive their first heartbeat',
    );
    BridgeHeartbeatSchema.parse(firstMessages[0]);
    BridgeHeartbeatSchema.parse(secondMessages[0]);

    const firstClosed = waitForClose(firstSocket);
    firstSocket.close();
    await firstClosed;
    await waitForCondition(
      () => vi.getTimerCount() === 1,
      'the closed socket heartbeat interval was not cleared',
    );

    await vi.advanceTimersByTimeAsync(10);
    await waitForCondition(
      () => secondMessages.length === 2,
      'the remaining socket did not receive another heartbeat',
    );
    expect(firstMessages).toHaveLength(1);
    secondMessages.forEach((message) => BridgeHeartbeatSchema.parse(message));

    const secondClosed = waitForClose(secondSocket);
    await bridge.stop();
    bridge = undefined;
    await secondClosed;

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(firstMessages).toHaveLength(1);
    expect(secondMessages).toHaveLength(2);
  });

  it('shares one shutdown across concurrent stop calls', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    bridge = new LocalBridge({
      token,
      currentSessionId: 'session-current',
      heartbeatIntervalMs: 10,
    });
    const address = await bridge.start(0);
    const socket = new WebSocket(`ws://${address.host}:${address.port}/ws?token=${token}`);
    await waitForOpen(socket);
    BridgeHeartbeatSchema.parse(await nextJson<unknown>(socket));

    const closed = waitForClose(socket);
    const firstStop = bridge.stop();
    const secondStop = bridge.stop();
    await expect(Promise.all([firstStop, secondStop])).resolves.toEqual([undefined, undefined]);
    await closed;

    expect(secondStop).toBe(firstStop);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect(clearIntervalSpy).toHaveBeenCalled();
    await expect(bridge.stop()).resolves.toBeUndefined();
  });

  it('ignores stale sessions and deduplicates task IDs before dispatch', async () => {
    const received: MessageEnvelope[] = [];
    let resolveAccepted: (() => void) | undefined;
    const accepted = new Promise<void>((resolve) => {
      resolveAccepted = resolve;
    });
    bridge = new LocalBridge({
      token,
      currentSessionId: 'session-current',
      onMessage: (message) => {
        received.push(message);
        resolveAccepted?.();
      },
    });
    const address = await bridge.start(0);
    const socket = new WebSocket(`ws://${address.host}:${address.port}/ws?token=${token}`);
    await waitForOpen(socket);

    const staleResponse = nextJson<MessageEnvelope>(socket);
    socket.send(JSON.stringify(envelope({ sessionId: 'session-old', taskId: 'task-stale' })));
    await expect(staleResponse).resolves.toMatchObject({
      type: 'ERROR',
      payload: { code: 'STALE_SESSION' },
    });
    expect(received).toEqual([]);

    socket.send(JSON.stringify(envelope()));
    await accepted;
    expect(received).toEqual([envelope()]);

    const duplicateResponse = nextJson<MessageEnvelope>(socket);
    socket.send(JSON.stringify(envelope()));
    await expect(duplicateResponse).resolves.toMatchObject({
      type: 'ERROR',
      payload: { code: 'DUPLICATE_TASK' },
    });
    expect(received).toHaveLength(1);
  });
});

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import { WebSocket, WebSocketServer, type RawData } from 'ws';

import {
  BridgeHeartbeatSchema,
  MessageEnvelopeSchema,
  type BridgeHeartbeat,
  type MessageEnvelope,
} from '@boss-auto/shared';

export type BridgeAddress = {
  host: '127.0.0.1';
  port: number;
};

export type LocalBridgeOptions = {
  token: string;
  currentSessionId: string;
  heartbeatIntervalMs?: number;
  onMessage?: (message: MessageEnvelope) => void;
};

function tokenMatches(provided: string | null, expected: string): boolean {
  if (provided === null) {
    return false;
  }
  const providedBuffer = Buffer.from(provided, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  return providedBuffer.length === expectedBuffer.length && timingSafeEqual(providedBuffer, expectedBuffer);
}

function bearerToken(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization;
  if (authorization === undefined || !authorization.startsWith('Bearer ')) {
    return null;
  }
  return authorization.slice('Bearer '.length);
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

function rejectUpgrade(socket: Duplex): void {
  socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  socket.destroy();
}

export class LocalBridge {
  private readonly server: Server;
  private readonly webSocketServer = new WebSocketServer({ noServer: true });
  private readonly token: string;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimers = new Map<WebSocket, ReturnType<typeof setInterval>>();
  private readonly onMessage: (message: MessageEnvelope) => void;
  private readonly subscribers = new Set<(message: MessageEnvelope) => void>();
  private currentSessionId: string;
  private readonly processedTaskIds = new Set<string>();
  private started = false;
  private stopping: Promise<void> | null = null;

  public constructor(options: LocalBridgeOptions) {
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs <= 0) {
      throw new Error('heartbeatIntervalMs must be a positive integer');
    }

    this.token = options.token;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.currentSessionId = options.currentSessionId;
    this.onMessage = options.onMessage ?? (() => undefined);
    this.server = createServer((request, response) => this.handleHttp(request, response));
    this.server.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/ws' || !tokenMatches(url.searchParams.get('token'), this.token)) {
        rejectUpgrade(socket);
        return;
      }
      this.webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        this.webSocketServer.emit('connection', webSocket, request);
      });
    });
    this.webSocketServer.on('connection', (webSocket) => this.handleConnection(webSocket));
  }

  public async start(port: number): Promise<BridgeAddress> {
    if (this.started) {
      throw new Error('local bridge is already started');
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      this.server.once('error', onError);
      this.server.listen(port, '127.0.0.1', () => {
        this.server.off('error', onError);
        resolve();
      });
    });
    this.started = true;
    const address = this.server.address() as AddressInfo;
    return { host: '127.0.0.1', port: address.port };
  }

  public setCurrentSessionId(sessionId: string): void {
    if (sessionId !== this.currentSessionId) {
      this.currentSessionId = sessionId;
      this.processedTaskIds.clear();
    }
  }

  public subscribe(listener: (message: MessageEnvelope) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  public async waitForClient(timeoutMs: number): Promise<void> {
    if (this.connectedClientCount() === 1) {
      return;
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('timeoutMs must be a positive integer');
    }

    await new Promise<void>((resolve, reject) => {
      const onConnection = (): void => {
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('extension connection timed out'));
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        this.webSocketServer.off('connection', onConnection);
      };
      this.webSocketServer.on('connection', onConnection);
    });
  }

  public send(messageInput: MessageEnvelope): void {
    const message = MessageEnvelopeSchema.parse(messageInput);
    if (message.sessionId !== this.currentSessionId) {
      throw new Error('cannot send a stale bridge session');
    }
    const clients = [...this.webSocketServer.clients].filter(
      (client) => client.readyState === WebSocket.OPEN,
    );
    if (clients.length !== 1) {
      throw new Error(`expected one extension connection, found ${clients.length}`);
    }
    clients[0]?.send(JSON.stringify(message));
  }

  public stop(): Promise<void> {
    if (this.stopping !== null) {
      return this.stopping;
    }
    this.stopping = this.performStop().finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  private async performStop(): Promise<void> {
    for (const timer of this.heartbeatTimers.values()) {
      clearInterval(timer);
    }
    this.heartbeatTimers.clear();
    if (!this.started) {
      return;
    }
    for (const client of this.webSocketServer.clients) {
      client.terminate();
    }
    try {
      await new Promise<void>((resolve) => this.webSocketServer.close(() => resolve()));
      await new Promise<void>((resolve, reject) => {
        this.server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    } finally {
      this.started = false;
    }
  }

  private handleHttp(request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== 'GET' || request.url !== '/health') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    if (!tokenMatches(bearerToken(request), this.token)) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
  }

  private handleConnection(webSocket: WebSocket): void {
    const heartbeatTimer = setInterval(() => {
      if (webSocket.readyState !== WebSocket.OPEN) {
        return;
      }
      const heartbeat: BridgeHeartbeat = {
        version: 1,
        type: 'HEARTBEAT',
        nonce: randomUUID(),
      };
      webSocket.send(JSON.stringify(heartbeat), (error) => {
        if (error) {
          webSocket.terminate();
        }
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimers.set(webSocket, heartbeatTimer);
    webSocket.once('close', () => {
      clearInterval(heartbeatTimer);
      this.heartbeatTimers.delete(webSocket);
    });
    webSocket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        webSocket.close(1008, 'invalid message');
        return;
      }
      this.handleMessage(webSocket, data);
    });
  }

  private handleMessage(webSocket: WebSocket, data: RawData): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawDataToText(data)) as unknown;
    } catch {
      webSocket.close(1008, 'invalid message');
      return;
    }

    const heartbeatResult = BridgeHeartbeatSchema.safeParse(parsedJson);
    if (heartbeatResult.success) {
      return;
    }

    const result = MessageEnvelopeSchema.safeParse(parsedJson);
    if (!result.success) {
      webSocket.close(1008, 'invalid message');
      return;
    }

    const message = result.data;
    if (message.sessionId !== this.currentSessionId) {
      this.sendError(webSocket, message.taskId, 'STALE_SESSION');
      return;
    }
    if (this.processedTaskIds.has(message.taskId)) {
      this.sendError(webSocket, message.taskId, 'DUPLICATE_TASK');
      return;
    }

    this.processedTaskIds.add(message.taskId);
    this.onMessage(message);
    for (const subscriber of this.subscribers) {
      subscriber(message);
    }
  }

  private sendError(webSocket: WebSocket, taskId: string, code: string): void {
    const message: MessageEnvelope = {
      version: 1,
      sessionId: this.currentSessionId,
      taskId,
      type: 'ERROR',
      payload: { code },
    };
    webSocket.send(JSON.stringify(message));
  }

  private connectedClientCount(): number {
    return [...this.webSocketServer.clients].filter(
      (client) => client.readyState === WebSocket.OPEN,
    ).length;
  }
}

import { randomUUID } from 'node:crypto';

import {
  JobCandidateSchema,
  deliveryStatuses,
  type DeliveryStatus,
  type JobCandidate,
  type MessageEnvelope,
} from '@boss-auto/shared';

import type { ExtensionPort, QueueItem } from '../orchestrator/orchestrator.js';
import type { LocalBridge } from './bridge.js';

export type BridgeExtensionPortOptions = {
  bridge: LocalBridge;
  sessionId: string;
  timeoutMs?: number;
};

type PendingRequest = {
  expectedType: MessageEnvelope['type'];
  resolve: (message: MessageEnvelope) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class BridgeExtensionPort implements ExtensionPort {
  private readonly bridge: LocalBridge;
  private readonly sessionId: string;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly unsubscribe: () => void;

  public constructor(options: BridgeExtensionPortOptions) {
    this.bridge = options.bridge;
    this.sessionId = options.sessionId;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.unsubscribe = this.bridge.subscribe((message) => this.receive(message));
  }

  public async health(): Promise<{ reachable: boolean; loggedIn: boolean }> {
    try {
      const response = await this.request('HEALTH_REQUEST', 'HEALTH_RESULT', {});
      if (!isRecord(response.payload)) {
        return { reachable: true, loggedIn: false };
      }
      return {
        reachable: response.payload.reachable === true,
        loggedIn: response.payload.loggedIn === true,
      };
    } catch {
      return { reachable: false, loggedIn: false };
    }
  }

  public async *scan(): AsyncIterable<JobCandidate> {
    const response = await this.request('SCAN_REQUEST', 'SCAN_RESULT', {});
    const payload = response.payload;
    if (!isRecord(payload) || !Array.isArray(payload.jobs)) {
      throw new Error('extension returned an invalid scan result');
    }
    for (const candidate of payload.jobs) {
      yield JobCandidateSchema.parse(candidate);
    }
  }

  public async deliver(item: QueueItem): Promise<Exclude<DeliveryStatus, 'PENDING'>> {
    const bossJobId = item.job.bossJobId;
    if (bossJobId === null) {
      throw new Error('delivery requires a stable BOSS job id');
    }
    const response = await this.request('DELIVERY_REQUEST', 'DELIVERY_RESULT', {
      bossJobId,
      fingerprint: item.fingerprint,
      url: item.job.url,
    });
    if (!isRecord(response.payload) || typeof response.payload.status !== 'string') {
      throw new Error('extension returned an invalid delivery result');
    }
    const status = response.payload.status;
    if (status === 'PENDING' || !deliveryStatuses.includes(status as DeliveryStatus)) {
      throw new Error('extension returned an unsupported delivery status');
    }
    return status as Exclude<DeliveryStatus, 'PENDING'>;
  }

  public dispose(): Promise<void> {
    this.unsubscribe();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('extension port was disposed'));
    }
    this.pending.clear();
    return Promise.resolve();
  }

  private request(
    type: MessageEnvelope['type'],
    expectedType: MessageEnvelope['type'],
    payload: unknown,
  ): Promise<MessageEnvelope> {
    const taskId = randomUUID();
    return new Promise<MessageEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(taskId);
        reject(new Error(`extension request timed out: ${type}`));
      }, this.timeoutMs);
      this.pending.set(taskId, { expectedType, resolve, reject, timer });
      try {
        this.bridge.send({ version: 1, sessionId: this.sessionId, taskId, type, payload });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(taskId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private receive(message: MessageEnvelope): void {
    const request = this.pending.get(message.taskId);
    if (request === undefined) {
      return;
    }
    clearTimeout(request.timer);
    this.pending.delete(message.taskId);
    if (message.type === 'ERROR') {
      const code =
        isRecord(message.payload) && typeof message.payload.code === 'string'
          ? message.payload.code
          : 'UNKNOWN';
      const summary =
        isRecord(message.payload) && typeof message.payload.summary === 'string'
          ? `: ${message.payload.summary}`
          : '';
      request.reject(new Error(`extension error: ${code}${summary}`));
      return;
    }
    if (message.type !== request.expectedType) {
      request.reject(
        new Error(`extension response type mismatch: expected ${request.expectedType}, got ${message.type}`),
      );
      return;
    }
    request.resolve(message);
  }
}

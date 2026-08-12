import {
  ModelDecisionSchema,
  type JobCandidate,
  type ModelDecision,
} from '@boss-auto/shared';

import { buildClassificationMessages, modelDecisionJsonSchema } from './prompt.js';

export type OllamaProviderOptions = {
  baseUrl: string;
  model: string;
  keepAlive?: string;
  minimumApplyScore?: number;
  requestTimeoutMs?: number;
  maximumOutputTokens?: number;
};

export type ModelHealth = {
  reachable: boolean;
  modelAvailable: boolean;
};

export class OllamaProtocolError extends Error {
  public readonly code = 'MODEL_INVALID_RESPONSE';
  public readonly pauseRequired = true;

  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OllamaProtocolError';
  }
}

export class OllamaTransportError extends Error {
  public readonly pauseRequired = true;

  public constructor(
    message: string,
    public readonly code: 'MODEL_UNAVAILABLE' | 'MODEL_TIMEOUT' = 'MODEL_UNAVAILABLE',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'OllamaTransportError';
  }
}

export class OllamaProvider {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly keepAlive: string;
  private readonly minimumApplyScore: number;
  private readonly requestTimeoutMs: number;
  private readonly maximumOutputTokens: number;

  public constructor(options: OllamaProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/u, '');
    this.model = options.model;
    this.keepAlive = options.keepAlive ?? '10m';
    this.minimumApplyScore = options.minimumApplyScore ?? 60;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.maximumOutputTokens = options.maximumOutputTokens ?? 256;
  }

  public async classify(job: JobCandidate, ruleSignals: readonly string[] = []): Promise<ModelDecision> {
    let lastError: unknown;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await this.postJson('/api/chat', {
          model: this.model,
          messages: buildClassificationMessages(job, ruleSignals, this.minimumApplyScore),
          stream: false,
          think: false,
          format: modelDecisionJsonSchema,
          options: { temperature: 0, num_predict: this.maximumOutputTokens },
          keep_alive: this.keepAlive,
        });
        const decision = this.parseDecision(response);
        if (decision.decision === 'APPLY' && decision.score < this.minimumApplyScore) {
          return { ...decision, decision: 'SKIP' };
        }
        return decision;
      } catch (error) {
        if (error instanceof OllamaTransportError) {
          throw error;
        }
        lastError = error;
      }
    }

    throw new OllamaProtocolError('Ollama returned an invalid decision twice', {
      cause: lastError,
    });
  }

  public async health(): Promise<ModelHealth> {
    try {
      const response = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!response.ok) {
        return { reachable: false, modelAvailable: false };
      }
      const payload: unknown = await response.json();
      const models =
        typeof payload === 'object' && payload !== null && 'models' in payload
          ? (payload as { models?: unknown }).models
          : undefined;
      const modelList: unknown[] = Array.isArray(models) ? models : [];
      const modelAvailable =
        modelList.some(
          (entry) =>
            typeof entry === 'object' &&
            entry !== null &&
            (('name' in entry && entry.name === this.model) ||
              ('model' in entry && entry.model === this.model)),
        );
      return { reachable: true, modelAvailable };
    } catch {
      return { reachable: false, modelAvailable: false };
    }
  }

  public async unload(): Promise<void> {
    await this.postJson('/api/generate', {
      model: this.model,
      prompt: '',
      stream: false,
      keep_alive: 0,
    });
  }

  private parseDecision(payload: unknown): ModelDecision {
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !('message' in payload) ||
      typeof payload.message !== 'object' ||
      payload.message === null ||
      !('content' in payload.message) ||
      typeof payload.message.content !== 'string'
    ) {
      throw new Error('missing Ollama message content');
    }

    return ModelDecisionSchema.parse(JSON.parse(payload.message.content) as unknown);
  }

  private async postJson(path: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    const signal = AbortSignal.timeout(this.requestTimeoutMs);
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw new OllamaTransportError(
          `Ollama request timed out after ${this.requestTimeoutMs}ms: ${path}`,
          'MODEL_TIMEOUT',
          { cause: error },
        );
      }
      throw new OllamaTransportError(`Ollama request failed: ${path}`, 'MODEL_UNAVAILABLE', {
        cause: error,
      });
    }

    if (!response.ok) {
      throw new OllamaTransportError(`Ollama request failed with HTTP ${response.status}: ${path}`);
    }

    try {
      return await response.json();
    } catch (error) {
      throw new Error('Ollama response was not JSON', { cause: error });
    }
  }
}

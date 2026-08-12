import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import type { JobCandidate } from '@boss-auto/shared';

import { OllamaProtocolError, OllamaProvider } from './ollama-provider.js';

const positiveAmbiguousJob: JobCandidate = {
  bossJobId: 'fixture-positive-1',
  url: 'https://www.zhipin.com/job_detail/fixture-positive-1.html',
  title: '技术支持工程师',
  company: '南京示例软件有限公司',
  city: '南京',
  district: '雨花台区',
  description: '负责企业智能知识库平台的部署、故障分析、客户技术支持和自动化脚本维护。',
  companyDescription: '提供企业知识管理和智能应用解决方案。',
  publishedAt: '2026-07-14T09:00:00.000+08:00',
  recruiterActivity: 'TODAY',
  communicationState: 'NEW',
  scanOrder: 0,
};

type RecordedRequest = {
  path: string;
  body: Record<string, unknown> | null;
};

type ResponseSpec = {
  status?: number;
  delayMs?: number;
  body: unknown;
};

async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  request.setEncoding('utf8');
  let text = '';
  for await (const rawChunk of request) {
    const chunk: unknown = rawChunk;
    if (typeof chunk !== 'string') {
      throw new Error('expected a UTF-8 request chunk');
    }
    text += chunk;
  }
  if (text.length === 0) {
    return null;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

async function startServer(responses: ResponseSpec[]): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  let responseIndex = 0;
  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const body = await readJson(request);
    requests.push({ path: request.url ?? '', body });
    const spec = responses[responseIndex] ?? responses.at(-1);
    responseIndex += 1;
    if (spec === undefined) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'no response configured' }));
      return;
    }
    if (spec.delayMs !== undefined) {
      await new Promise<void>((resolve) => setTimeout(resolve, spec.delayMs));
    }
    response.writeHead(spec.status ?? 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(spec.body));
  };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void handleRequest(request, response);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

describe('OllamaProvider', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
  });

  it('classifies one job with deterministic structured output and public fields only', async () => {
    const server = await startServer([
      {
        body: {
          message: {
            content: JSON.stringify({
              decision: 'APPLY',
              score: 82,
              reason: '岗位涉及智能知识库平台部署与支持',
              matchedSignals: ['智能知识库'],
            }),
          },
        },
      },
    ]);
    cleanups.push(server.close);
    const provider = new OllamaProvider({
      baseUrl: server.baseUrl,
      model: 'test-model',
      keepAlive: '10m',
    });

    const decision = await provider.classify(positiveAmbiguousJob, ['自动化']);

    expect(decision).toMatchObject({ decision: 'APPLY', score: 82 });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.path).toBe('/api/chat');
    const requestBody = server.requests[0]?.body;
    expect(requestBody).toMatchObject({
      model: 'test-model',
      stream: false,
      think: false,
      keep_alive: '10m',
      options: { temperature: 0, num_predict: 256 },
      format: {
        type: 'object',
        required: ['decision', 'score', 'reason', 'matchedSignals'],
      },
    });

    const serialized = JSON.stringify(requestBody);
    expect(serialized).toContain('技术支持工程师');
    expect(serialized).toContain('自动化');
    expect(serialized).toContain('智能知识库应判断为 APPLY');
    expect(serialized).toContain('SKIP 的 score 必须低于 60');
    expect(serialized).not.toContain('fixture-positive-1');
    expect(serialized).not.toContain('雨花台区');
    expect(serialized).not.toContain('publishedAt');
    expect(serialized).not.toContain('resume');
    expect(serialized).not.toContain('chat');
    expect(serialized).not.toContain('cookie');
    const messages = requestBody?.messages;
    expect(Array.isArray(messages)).toBe(true);
    expect(serialized).not.toContain('"jobs"');
  });

  it('retries exactly once after invalid model JSON', async () => {
    const server = await startServer([
      { body: { message: { content: 'not-json' } } },
      {
        body: {
          message: {
            content: JSON.stringify({
              decision: 'SKIP',
              score: 20,
              reason: '岗位核心是传统设备运维',
              matchedSignals: [],
            }),
          },
        },
      },
    ]);
    cleanups.push(server.close);
    const provider = new OllamaProvider({ baseUrl: server.baseUrl, model: 'test-model' });

    await expect(provider.classify(positiveAmbiguousJob)).resolves.toMatchObject({
      decision: 'SKIP',
    });
    expect(server.requests).toHaveLength(2);
  });

  it('accepts a high-confidence SKIP without retrying because only APPLY is score-gated', async () => {
    const server = await startServer([
      {
        body: {
          message: {
            content: JSON.stringify({
              decision: 'SKIP',
              score: 100,
              reason: 'contradictory result',
              matchedSignals: ['智能知识库'],
            }),
          },
        },
      },
    ]);
    cleanups.push(server.close);
    const provider = new OllamaProvider({ baseUrl: server.baseUrl, model: 'test-model' });

    await expect(provider.classify(positiveAmbiguousJob)).resolves.toMatchObject({
      decision: 'SKIP',
      score: 100,
    });
    expect(server.requests).toHaveLength(1);
  });

  it('raises a pause-required protocol error after the second invalid response', async () => {
    const server = await startServer([
      { body: { message: { content: 'not-json-1' } } },
      { body: { message: { content: 'not-json-2' } } },
    ]);
    cleanups.push(server.close);
    const provider = new OllamaProvider({ baseUrl: server.baseUrl, model: 'test-model' });

    const error = await provider.classify(positiveAmbiguousJob).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OllamaProtocolError);
    expect(error).toMatchObject({ code: 'MODEL_INVALID_RESPONSE', pauseRequired: true });
    expect(server.requests).toHaveLength(2);
  });

  it('fails closed when local inference exceeds the request deadline', async () => {
    const server = await startServer([
      {
        delayMs: 100,
        body: {
          message: {
            content: JSON.stringify({
              decision: 'SKIP',
              score: 0,
              reason: 'late response',
              matchedSignals: [],
            }),
          },
        },
      },
    ]);
    cleanups.push(server.close);
    const provider = new OllamaProvider({
      baseUrl: server.baseUrl,
      model: 'test-model',
      requestTimeoutMs: 20,
    });

    const error = await provider.classify(positiveAmbiguousJob).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'MODEL_TIMEOUT', pauseRequired: true });
    expect(server.requests).toHaveLength(1);
  });

  it('does not accept an APPLY decision below the local score threshold', async () => {
    const server = await startServer([
      {
        body: {
          message: {
            content: JSON.stringify({
              decision: 'APPLY',
              score: 59,
              reason: '相关度不足',
              matchedSignals: ['弱信号'],
            }),
          },
        },
      },
    ]);
    cleanups.push(server.close);
    const provider = new OllamaProvider({ baseUrl: server.baseUrl, model: 'test-model' });

    await expect(provider.classify(positiveAmbiguousJob)).resolves.toMatchObject({
      decision: 'SKIP',
      score: 59,
    });
  });

  it('checks model health and explicitly unloads it after classification', async () => {
    const server = await startServer([
      { body: { models: [{ name: 'test-model:latest' }] } },
      { body: { done: true } },
    ]);
    cleanups.push(server.close);
    const provider = new OllamaProvider({ baseUrl: server.baseUrl, model: 'test-model:latest' });

    await expect(provider.health()).resolves.toEqual({ reachable: true, modelAvailable: true });
    await provider.unload();

    expect(server.requests.map((request) => request.path)).toEqual(['/api/tags', '/api/generate']);
    expect(server.requests[1]?.body).toMatchObject({
      model: 'test-model:latest',
      prompt: '',
      stream: false,
      keep_alive: 0,
    });
  });
});

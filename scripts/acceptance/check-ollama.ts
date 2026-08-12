import assert from 'node:assert/strict';

import { OllamaProvider } from '../../packages/desktop/src/model/ollama-provider.js';
import {
  negativeAmbiguousJob,
  positiveAmbiguousJob,
} from '../../tests/fixtures/jobs.js';
import { runPipelineQuality } from './run-model-quality.js';

const model = process.env.OLLAMA_MODEL ?? 'gemma3:1b';
const baseUrl = process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434';
const provider = new OllamaProvider({ baseUrl, model, keepAlive: '10m' });

const health = await provider.health();
assert.equal(health.reachable, true, `Ollama is not reachable at ${baseUrl}`);
assert.equal(health.modelAvailable, true, `Ollama model is not installed: ${model}`);

const document = await runPipelineQuality(
  [
    {
      sampleId: 'positive-ai-support',
      expectedDecision: 'APPLY',
      job: { ...positiveAmbiguousJob, publishedAt: '' },
    },
    {
      sampleId: 'negative-physical-equipment',
      expectedDecision: 'SKIP',
      job: { ...negativeAmbiguousJob, publishedAt: '' },
    },
  ],
  provider,
  new Date(),
);
const positive = document.samples.find((sample) => sample.sampleId === 'positive-ai-support');
const negative = document.samples.find((sample) => sample.sampleId === 'negative-physical-equipment');

process.stdout.write(
  `${JSON.stringify(
    {
      model,
      positive: { decision: positive?.observedDecision, source: 'MODEL' },
      negative: { decision: negative?.observedDecision, source: 'HARD_RULE' },
    },
    null,
    2,
  )}\n`,
);

assert.equal(positive?.observedDecision, 'APPLY', 'positive AI support fixture must be accepted');
assert.equal(negative?.observedDecision, 'SKIP', 'traditional equipment fixture must be skipped');

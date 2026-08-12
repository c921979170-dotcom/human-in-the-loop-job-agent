import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  evaluateHardRules,
  type JobCandidate,
  type ModelDecision,
} from '@boss-auto/shared';

import { OllamaProvider } from '../../packages/desktop/src/model/ollama-provider.js';
import { curatedModelQualityJobs } from '../../tests/fixtures/model-quality-jobs.js';
import { evaluateModelQuality, type ModelQualityDocument } from './model-quality.js';

export type PipelineQualityFixture = {
  sampleId: string;
  expectedDecision: 'APPLY' | 'SKIP';
  job: JobCandidate;
};

export type PipelineQualityModel = {
  classify: (job: JobCandidate, signals: readonly string[]) => Promise<ModelDecision>;
  unload: () => Promise<void>;
};

export async function runPipelineQuality(
  fixtures: readonly PipelineQualityFixture[],
  model: PipelineQualityModel,
  now: Date,
): Promise<ModelQualityDocument> {
  const samples: ModelQualityDocument['samples'] = [];
  let modelUsed = false;
  try {
    for (const fixture of fixtures) {
      const hardRule = evaluateHardRules(fixture.job, now, 7, {
        allowUndatedCurrentSearch: true,
      });
      if (hardRule.kind === 'REJECT') {
        samples.push({
          sampleId: fixture.sampleId,
          hardExcluded: true,
          expectedDecision: fixture.expectedDecision,
          observedDecision: 'SKIP',
          structuredOutputAttempts: [true],
        });
        continue;
      }
      if (hardRule.kind === 'APPLY') {
        samples.push({
          sampleId: fixture.sampleId,
          hardExcluded: false,
          expectedDecision: fixture.expectedDecision,
          observedDecision: 'APPLY',
          structuredOutputAttempts: [true],
        });
        continue;
      }

      modelUsed = true;
      try {
        const decision = await model.classify(fixture.job, hardRule.signals);
        samples.push({
          sampleId: fixture.sampleId,
          hardExcluded: false,
          expectedDecision: fixture.expectedDecision,
          observedDecision: decision.decision,
          structuredOutputAttempts: [true],
        });
      } catch {
        samples.push({
          sampleId: fixture.sampleId,
          hardExcluded: false,
          expectedDecision: fixture.expectedDecision,
          observedDecision: 'SKIP',
          structuredOutputAttempts: [false, false],
        });
      }
    }
  } finally {
    if (modelUsed) {
      await model.unload();
    }
  }
  return { schemaVersion: 1, samples };
}

export async function runLiveModelQuality(): Promise<number> {
  if (curatedModelQualityJobs.length !== 30) {
    throw new Error(`expected exactly 30 curated quality fixtures, found ${curatedModelQualityJobs.length}`);
  }
  const modelName = process.env.OLLAMA_MODEL ?? 'gemma3:1b';
  const model = new OllamaProvider({
    baseUrl: process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434',
    model: modelName,
    keepAlive: '10m',
  });
  const document = await runPipelineQuality(curatedModelQualityJobs, model, new Date());
  const outputPath = resolve('artifacts/acceptance/model-quality-samples.json');
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  const result = evaluateModelQuality(document);
  process.stdout.write(`${JSON.stringify({ model: modelName, outputPath, ...result }, null, 2)}\n`);
  return result.passed ? 0 : 1;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
  try {
    process.exitCode = await runLiveModelQuality();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

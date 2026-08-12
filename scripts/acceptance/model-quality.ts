import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type ModelQualitySample = {
  sampleId: string;
  hardExcluded: boolean;
  expectedDecision: 'APPLY' | 'SKIP';
  observedDecision: 'APPLY' | 'SKIP';
  structuredOutputAttempts: [boolean] | [boolean, boolean];
};

export type ModelQualityDocument = {
  schemaVersion: 1;
  samples: ModelQualitySample[];
};

type QualityIo = {
  log: (message: string) => void;
};

const sampleFields = new Set([
  'sampleId',
  'hardExcluded',
  'expectedDecision',
  'observedDecision',
  'structuredOutputAttempts',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDecision(value: unknown): value is 'APPLY' | 'SKIP' {
  return value === 'APPLY' || value === 'SKIP';
}

function parseSample(value: unknown, index: number): ModelQualitySample {
  if (!isRecord(value) || Object.keys(value).some((key) => !sampleFields.has(key))) {
    throw new Error(`sample ${index + 1} must contain only redacted sample fields`);
  }
  const attempts = value.structuredOutputAttempts;
  if (
    typeof value.sampleId !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(value.sampleId) ||
    typeof value.hardExcluded !== 'boolean' ||
    !isDecision(value.expectedDecision) ||
    !isDecision(value.observedDecision) ||
    !Array.isArray(attempts) ||
    attempts.length < 1 ||
    attempts.length > 2 ||
    !attempts.every((attempt) => typeof attempt === 'boolean') ||
    (attempts.length === 2 && attempts[0] !== false)
  ) {
    throw new Error(`sample ${index + 1} has an invalid redacted acceptance shape`);
  }
  return {
    sampleId: value.sampleId,
    hardExcluded: value.hardExcluded,
    expectedDecision: value.expectedDecision,
    observedDecision: value.observedDecision,
    structuredOutputAttempts:
      attempts.length === 1
        ? [attempts[0] as boolean]
        : [attempts[0] as boolean, attempts[1] as boolean],
  };
}

function parseDocument(value: unknown): ModelQualityDocument {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !['schemaVersion', 'samples'].includes(key)) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.samples)
  ) {
    throw new Error('model-quality input must be a schemaVersion 1 redacted sample document');
  }
  const samples = value.samples.map(parseSample);
  if (new Set(samples.map((sample) => sample.sampleId)).size !== samples.length) {
    throw new Error('redacted sample IDs must be unique');
  }
  return { schemaVersion: 1, samples };
}

export function evaluateModelQuality(input: ModelQualityDocument) {
  const document = parseDocument(input);
  const sampleCount = document.samples.length;
  const hardExclusionFalseApplies = document.samples.filter(
    (sample) => sample.hardExcluded && sample.observedDecision === 'APPLY',
  ).length;
  const structuredSuccesses = document.samples.filter(
    (sample) => sample.structuredOutputAttempts.at(-1) === true,
  ).length;
  const correct = document.samples.filter(
    (sample) => sample.observedDecision === sample.expectedDecision,
  ).length;
  const structuredOutputSuccessAfterRetryRate =
    sampleCount === 0 ? 0 : structuredSuccesses / sampleCount;
  const accuracy = sampleCount === 0 ? 0 : correct / sampleCount;
  const metrics = {
    sampleCount,
    hardExclusionFalseApplies,
    structuredOutputSuccessAfterRetryRate,
    accuracy,
  };
  return {
    schemaVersion: 1,
    passed:
      sampleCount >= 30 &&
      hardExclusionFalseApplies === 0 &&
      structuredOutputSuccessAfterRetryRate === 1 &&
      accuracy >= 0.9,
    thresholds: {
      minimumSamples: 30,
      maximumHardExclusionFalseApplies: 0,
      minimumStructuredOutputSuccessAfterRetryRate: 1,
      minimumAccuracy: 0.9,
    },
    metrics,
  } as const;
}

function parseCliArgs(args: readonly string[]): string {
  if (args.length !== 2 || args[0] !== '--input' || args[1] === undefined) {
    throw new Error('required option: --input <redacted-samples.json>');
  }
  return resolve(args[1]);
}

export function runModelQualityCli(
  args: readonly string[],
  io: QualityIo = { log: (message) => console.log(message) },
): number {
  const inputPath = parseCliArgs(args);
  const input: unknown = JSON.parse(readFileSync(inputPath, 'utf8'));
  const result = evaluateModelQuality(parseDocument(input));
  io.log(JSON.stringify(result, null, 2));
  return result.passed ? 0 : 1;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
  try {
    process.exitCode = runModelQualityCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

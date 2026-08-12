import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  evaluateModelQuality,
  runModelQualityCli,
  type ModelQualitySample,
} from './model-quality.js';

function passingSamples(): ModelQualitySample[] {
  return Array.from({ length: 30 }, (_, index) => ({
    sampleId: `sample-${String(index + 1).padStart(3, '0')}`,
    hardExcluded: index < 5,
    expectedDecision: index < 5 || index % 2 === 0 ? 'SKIP' : 'APPLY',
    observedDecision: index < 5 || index % 2 === 0 ? 'SKIP' : 'APPLY',
    structuredOutputAttempts: index % 3 === 0 ? [false, true] : [true],
  }));
}

describe('model quality acceptance', () => {
  const temporaryRoots: string[] = [];

  afterEach(() => {
    for (const path of temporaryRoots.splice(0)) {
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('passes 30 redacted labels at zero hard-exclusion applies, 100% structured success, and >=90% accuracy', () => {
    const result = evaluateModelQuality({ schemaVersion: 1, samples: passingSamples() });

    expect(result.passed).toBe(true);
    expect(result.metrics).toEqual({
      sampleCount: 30,
      hardExclusionFalseApplies: 0,
      structuredOutputSuccessAfterRetryRate: 1,
      accuracy: 1,
    });
  });

  it('fails closed when any acceptance threshold is missed', () => {
    const falseApply = passingSamples();
    falseApply[0] = { ...falseApply[0]!, observedDecision: 'APPLY' };
    const invalidOutput = passingSamples();
    invalidOutput[1] = { ...invalidOutput[1]!, structuredOutputAttempts: [false, false] };
    const lowAccuracy = passingSamples().map((sample, index) =>
      index < 4
        ? {
            ...sample,
            observedDecision: sample.expectedDecision === 'APPLY' ? 'SKIP' as const : 'APPLY' as const,
          }
        : sample,
    );

    expect(evaluateModelQuality({ schemaVersion: 1, samples: falseApply }).passed).toBe(false);
    expect(evaluateModelQuality({ schemaVersion: 1, samples: invalidOutput }).passed).toBe(false);
    expect(evaluateModelQuality({ schemaVersion: 1, samples: lowAccuracy }).passed).toBe(false);
    expect(
      evaluateModelQuality({ schemaVersion: 1, samples: passingSamples().slice(0, 29) }).passed,
    ).toBe(false);
  });

  it('returns a non-zero CLI result for failed samples and rejects non-redacted fields', () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), 'boss-auto-model-quality-'));
    temporaryRoots.push(temporaryRoot);
    const failedPath = join(temporaryRoot, 'failed.json');
    writeFileSync(
      failedPath,
      JSON.stringify({ schemaVersion: 1, samples: passingSamples().slice(0, 29) }),
      'utf8',
    );
    const privatePath = join(temporaryRoot, 'private.json');
    writeFileSync(
      privatePath,
      JSON.stringify({
        schemaVersion: 1,
        samples: passingSamples().map((sample, index) =>
          index === 0 ? { ...sample, title: 'raw title must not be accepted' } : sample,
        ),
      }),
      'utf8',
    );

    expect(runModelQualityCli(['--input', failedPath], { log: () => undefined })).toBe(1);
    expect(() =>
      runModelQualityCli(['--input', privatePath], { log: () => undefined }),
    ).toThrow(/redacted sample fields/i);
  });
});

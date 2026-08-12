import {
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrate } from '../../packages/desktop/src/db/migrations.js';
import { hashAcceptanceFingerprint } from '../../packages/desktop/src/db/privacy.js';
import { Repository } from '../../packages/desktop/src/db/repository.js';
import {
  runAcceptanceAuditCli,
  writeAcceptanceAudit,
} from './audit.js';
import { buildReadOnlyReport } from './read-only-report.js';
import { readVerifiedArtifact } from './artifact-evidence.js';

const runId = 'live-acceptance-run';
const privateJobText = 'PRIVATE_JOB_BODY_MUST_NOT_LEAK';
const privateIdempotency = 'PRIVATE_IDEMPOTENCY_MUST_NOT_LEAK';
const projectRoot = resolve(import.meta.dirname, '../..');
const acceptanceDirectory = join(projectRoot, 'artifacts', 'acceptance');

type FixturePaths = {
  database: string;
  report: string;
  modelQuality: string;
  evidence: string;
  installer: string;
  extension: string;
};

function makeMinimalPe(): Buffer {
  const contents = Buffer.alloc(1024);
  contents.write('MZ', 0, 'ascii');
  contents.writeUInt32LE(0x80, 0x3c);
  contents.write('PE\0\0', 0x80, 'binary');
  contents.writeUInt16LE(0x8664, 0x84);
  contents.writeUInt16LE(1, 0x86);
  contents.writeUInt16LE(0x00f0, 0x94);
  contents.writeUInt16LE(0x0022, 0x96);
  contents.writeUInt16LE(0x020b, 0x98);
  contents.writeUInt32LE(0x1000, 0xa8);
  contents.writeUInt32LE(0x1000, 0xac);
  contents.writeBigUInt64LE(0x0000000140000000n, 0xb0);
  contents.writeUInt32LE(0x1000, 0xb8);
  contents.writeUInt32LE(0x0200, 0xbc);
  contents.writeUInt32LE(0x2000, 0xd0);
  contents.writeUInt32LE(0x0200, 0xd4);
  contents.writeUInt16LE(3, 0xdc);
  contents.writeUInt32LE(16, 0x104);
  contents.write('.text\0\0\0', 0x188, 'binary');
  contents.writeUInt32LE(1, 0x190);
  contents.writeUInt32LE(0x1000, 0x194);
  contents.writeUInt32LE(0x0200, 0x198);
  contents.writeUInt32LE(0x0200, 0x19c);
  contents.writeUInt32LE(0x60000020, 0x1ac);
  contents[0x200] = 0xc3;
  return contents;
}

function crc32(contents: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of contents) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeStoredZip(entries: ReadonlyArray<{
  name: string;
  contents: string;
  descriptor?: boolean;
}>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const contents = Buffer.from(entry.contents, 'utf8');
    const checksum = crc32(contents);
    const flags = entry.descriptor === true ? 8 : 0;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    if (!entry.descriptor) {
      localHeader.writeUInt32LE(checksum, 14);
      localHeader.writeUInt32LE(contents.byteLength, 18);
      localHeader.writeUInt32LE(contents.byteLength, 22);
    }
    localHeader.writeUInt16LE(name.byteLength, 26);
    const descriptor = entry.descriptor === true ? Buffer.alloc(16) : Buffer.alloc(0);
    if (entry.descriptor === true) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(contents.byteLength, 8);
      descriptor.writeUInt32LE(contents.byteLength, 12);
    }
    localParts.push(localHeader, name, contents, descriptor);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(contents.byteLength, 20);
    centralHeader.writeUInt32LE(contents.byteLength, 24);
    centralHeader.writeUInt16LE(name.byteLength, 28);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralParts.push(centralHeader, name);
    localOffset += localHeader.byteLength + name.byteLength + contents.byteLength + descriptor.byteLength;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.byteLength, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

const installerContents = makeMinimalPe();
const extensionContents = makeStoredZip([
  { name: 'manifest.json', contents: '{"manifest_version":3,"name":"fixture","version":"1.0.0"}' },
]);
const requiredDisclosureMarkers = [
  'COMPANY',
  'POSITION',
  'REAL_BOSS_ACTION',
  'EXISTING_GREETING',
  'UNIQUE_EXISTING_RESUME',
] as const;

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function isoAt(minutes: number, seconds = 0): string {
  return new Date(Date.UTC(2026, 6, 15, 0, minutes, seconds)).toISOString();
}

type DeepMutable<T> = { -readonly [Key in keyof T]: DeepMutable<T[Key]> };
type MutableReadOnlyReport = DeepMutable<ReturnType<typeof buildReadOnlyReport>>;

function makeModelQuality(sampleCount = 30) {
  return {
    schemaVersion: 1,
    samples: Array.from({ length: sampleCount }, (_, index) => ({
      sampleId: `sample-${index + 1}`,
      hardExcluded: index < 5,
      expectedDecision: index < 5 ? 'SKIP' : 'APPLY',
      observedDecision: index < 5 ? 'SKIP' : 'APPLY',
      structuredOutputAttempts: [true],
    })),
  };
}

function makeEvidence() {
  return {
    schemaVersion: 1,
    verification: {
      verify: {
        completedAt: '2026-07-15T06:00:00.000Z',
        result: 'PASS',
        testFiles: 28,
        testCount: 136,
      },
      package: {
        completedAt: '2026-07-15T07:00:00.000Z',
        result: 'PASS',
        testCount: 2,
      },
      artifacts: [
        { kind: 'WINDOWS_INSTALLER', sha256: sha256(installerContents) },
        { kind: 'EDGE_EXTENSION', sha256: sha256(extensionContents) },
      ],
    },
    readOnly: {
      confirmedAt: isoAt(-1),
      zeroExternalSideEffects: true,
    },
    actionConfirmations: [
      {
        confirmationReference: 'confirmation-001',
        stage: 1,
        confirmedAt: isoAt(-1),
        cumulativeSuccessCountBefore: 0,
        targetAttemptSha256: sha256(`${privateIdempotency}-0`),
        disclosureMarkers: [...requiredDisclosureMarkers],
        userDecision: 'CONFIRMED',
      },
      {
        confirmationReference: 'confirmation-002',
        stage: 3,
        confirmedAt: isoAt(1, 30),
        cumulativeSuccessCountBefore: 1,
        targetAttemptSha256: sha256(`${privateIdempotency}-1`),
        disclosureMarkers: [...requiredDisclosureMarkers],
        userDecision: 'CONFIRMED',
      },
      {
        confirmationReference: 'confirmation-003',
        stage: 10,
        confirmedAt: isoAt(21, 30),
        cumulativeSuccessCountBefore: 3,
        targetAttemptSha256: sha256(`${privateIdempotency}-3`),
        disclosureMarkers: [...requiredDisclosureMarkers],
        userDecision: 'CONFIRMED',
      },
      {
        confirmationReference: 'confirmation-004',
        stage: 30,
        confirmedAt: isoAt(91, 30),
        cumulativeSuccessCountBefore: 10,
        targetAttemptSha256: sha256(`${privateIdempotency}-10`),
        disclosureMarkers: [...requiredDisclosureMarkers],
        userDecision: 'CONFIRMED',
      },
    ],
    safety: {
      existingLoggedInProfileReused: true,
      recruiterRepliesRead: false,
      captchaBypassUsed: false,
      antiDetectionUsed: false,
      stoppedOnEveryError: true,
      unknownPageGuessClicks: false,
      notificationsSilentNoFocus: true,
      credentialsStored: false,
      manualStartOnly: true,
      resumeOrChatDataSentToModel: false,
      restartRecoveryVerified: true,
    },
    documentation: {
      operationsCovered: true,
      platformRiskRecorded: true,
    },
  };
}

function seedDatabase(path: string): Database.Database {
  const database = new Database(path);
  migrate(database);
  new Repository(database).initialize();
  database.prepare(`
    INSERT INTO runs (
      id, run_date, state, stage_limit, success_count, partial_count,
      skipped_count, failed_count, unknown_count, queue_order_verified,
      current_task_id, next_attempt_at
    ) VALUES (?, '2026-07-15', 'COMPLETED', 30, 30, 0, 0, 0, 0, 1, NULL, ?)
  `).run(runId, isoAt(300));

  const insertJob = database.prepare(`
    INSERT INTO jobs (
      stable_fingerprint, boss_job_id, url, title, company, city, district,
      description, company_description, published_at, recruiter_activity,
      communication_state, scan_order
    ) VALUES (?, ?, ?, ?, ?, 'Nanjing', '', ?, '', ?, 'TODAY', 'NEW', ?)
  `);
  const insertDelivery = database.prepare(`
    INSERT INTO deliveries (
      id, run_id, job_id, idempotency_key, greeting_status, resume_status,
      final_status, started_at, completed_at, failure_code, error_summary
    ) VALUES (?, ?, ?, ?, 'SENT', 'SENT', 'SUCCESS', ?, ?, NULL, NULL)
  `);
  const insertScanEvent = database.prepare(`
    INSERT INTO run_scan_events (
      run_id, scan_order, stable_fingerprint, city_bucket, published_at,
      dedupe_outcome, hard_rule_outcome, rejection_code, model_decision, eligible
    ) VALUES (?, ?, ?, 'NANJING', ?, 'FIRST_SEEN', 'APPLY', NULL, NULL, 1)
  `);
  const insertQueue = database.prepare(`
    INSERT INTO run_queue (
      run_id, job_id, score, queue_order, order_verified, city_bucket,
      published_at, recruiter_activity, acceptance_fingerprint, created_at
    ) VALUES (?, ?, 90, ?, 1, 'NANJING', ?, 'TODAY', ?, ?)
  `);
  for (let index = 0; index < 30; index += 1) {
    const result = insertJob.run(
      `fingerprint-${index}`,
      `boss-private-${index}`,
      `https://example.invalid/private/${index}`,
      `Private title ${index}`,
      `Private company ${index}`,
      privateJobText,
      isoAt(index * 10),
      index,
    );
    insertDelivery.run(
      `delivery-${index}`,
      runId,
      Number(result.lastInsertRowid),
      `${privateIdempotency}-${index}`,
      isoAt(index * 10),
      isoAt(index * 10 + 1),
    );
    const acceptanceFingerprint = hashAcceptanceFingerprint(`fingerprint-${index}`);
    insertScanEvent.run(runId, index, acceptanceFingerprint, isoAt(-60));
    insertQueue.run(
      runId,
      Number(result.lastInsertRowid),
      index,
      isoAt(-60),
      acceptanceFingerprint,
      isoAt(index * 10),
    );
  }
  migrate(database);
  return database;
}

describe('final acceptance audit', () => {
  let temporaryRoot: string;
  let paths: FixturePaths;
  let database: Database.Database;
  const outputs: string[] = [];

  beforeEach(() => {
    temporaryRoot = mkdtempSync(join(tmpdir(), 'boss-auto-acceptance-audit-'));
    paths = {
      database: join(temporaryRoot, 'state.sqlite'),
      report: join(temporaryRoot, 'read-only.json'),
      modelQuality: join(temporaryRoot, 'model-quality.json'),
      evidence: join(temporaryRoot, 'evidence.json'),
      installer: join(temporaryRoot, 'BossAutoApply-Setup.exe'),
      extension: join(temporaryRoot, 'boss-auto-extension.zip'),
    };
    database = seedDatabase(paths.database);
    writeFileSync(paths.report, JSON.stringify(buildReadOnlyReport(
      { databasePath: paths.database, runId, asOf: new Date(isoAt(-2)) },
      { now: () => new Date(isoAt(-2)), quickCheck: () => 'ok' },
    )));
    writeFileSync(paths.modelQuality, JSON.stringify(makeModelQuality()));
    writeFileSync(paths.evidence, JSON.stringify(makeEvidence()));
    writeFileSync(paths.installer, installerContents);
    writeFileSync(paths.extension, extensionContents);
  }, 30_000);

  afterEach(() => {
    database.close();
    rmSync(temporaryRoot, { recursive: true, force: true });
    for (const output of outputs) {
      rmSync(output, { force: true });
    }
  }, 30_000);

  function outputPath(): string {
    const output = join(acceptanceDirectory, `audit-${randomUUID()}.json`);
    outputs.push(output);
    return output;
  }

  function runAudit(
    output = outputPath(),
    dependencies: Parameters<typeof runAcceptanceAuditCli>[2] = {},
    force = false,
    artifactPaths: Pick<FixturePaths, 'installer' | 'extension'> = paths,
  ): { exitCode: number; output: string; logs: string[] } {
    const logs: string[] = [];
    const args = [
      '--database', paths.database,
      '--run-id', runId,
      '--read-only-report', paths.report,
      '--model-quality', paths.modelQuality,
      '--evidence', paths.evidence,
      '--installer', artifactPaths.installer,
      '--extension', artifactPaths.extension,
      '--output', output,
      ...(force ? ['--force'] : []),
    ];
    return {
      exitCode: runAcceptanceAuditCli(args, { log: (message) => logs.push(message) }, dependencies),
      output,
      logs,
    };
  }

  function criterionStatus(result: { output: string }, id: string): string | undefined {
    const report = JSON.parse(readFileSync(result.output, 'utf8')) as {
      acceptanceCriteria: Array<{ id: string; status: string }>;
    };
    return report.acceptanceCriteria.find((criterion) => criterion.id === id)?.status;
  }

  it('writes a privacy-minimal PASS report with 17 criteria and 7 completion checks', () => {
    const result = runAudit();
    const serialized = readFileSync(result.output, 'utf8');
    const report = JSON.parse(serialized) as {
      overallStatus: string;
      acceptanceCriteria: Array<{ status: string }>;
      completionDefinition: Array<{ status: string }>;
      summaries: {
        database: { successfulDeliveries: number };
        evidence: {
          artifacts: Array<{ kind: string; sha256: string; sizeBytes: number }>;
        };
      };
    };

    expect(result.exitCode, serialized).toBe(0);
    expect(report.overallStatus).toBe('PASS');
    expect(report.acceptanceCriteria).toHaveLength(17);
    expect(report.acceptanceCriteria.every((criterion) => criterion.status === 'PASS')).toBe(true);
    expect(report.completionDefinition).toHaveLength(7);
    expect(report.completionDefinition.every((criterion) => criterion.status === 'PASS')).toBe(true);
    expect(report.summaries.database.successfulDeliveries).toBe(30);
    expect(report.summaries.evidence.artifacts).toEqual([
      {
        kind: 'WINDOWS_INSTALLER',
        sha256: sha256(installerContents),
        sizeBytes: Buffer.byteLength(installerContents),
      },
      {
        kind: 'EDGE_EXTENSION',
        sha256: sha256(extensionContents),
        sizeBytes: Buffer.byteLength(extensionContents),
      },
    ]);
    expect(serialized).not.toContain(privateJobText);
    expect(serialized).not.toContain(privateIdempotency);
    expect(serialized).not.toContain(paths.database);
    expect(serialized).not.toContain(paths.installer);
    expect(serialized).not.toContain(paths.extension);
    expect(serialized).not.toContain(runId);
  });

  it('fails when an artifact digest is not calculated from the supplied file', () => {
    const evidence = makeEvidence();
    evidence.verification.artifacts[0]!.sha256 = 'c'.repeat(64);
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(runAudit().exitCode).toBe(1);
  });

  it('fails when installer and extension artifact kinds are swapped', () => {
    const evidence = makeEvidence();
    evidence.verification.artifacts = [
      { kind: 'WINDOWS_INSTALLER', sha256: sha256(extensionContents) },
      { kind: 'EDGE_EXTENSION', sha256: sha256(installerContents) },
    ];
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(runAudit().exitCode).toBe(1);
  });

  it('rejects a missing artifact file', () => {
    rmSync(paths.installer);

    expect(() => runAudit()).toThrow(/ENOENT|no such file/iu);
  });

  it.each([
    ['installer', 'MZ is not enough to make this a Windows PE'],
    ['extension', 'PK is not enough to make this a readable ZIP'],
  ] as const)(
    'rejects a plain-text %s even when evidence matches the supplied file',
    (kind, textContents) => {
      const evidence = makeEvidence();
      if (kind === 'installer') {
        writeFileSync(paths.installer, textContents);
        evidence.verification.artifacts[0]!.sha256 = sha256(textContents);
      } else {
        writeFileSync(paths.extension, textContents);
        evidence.verification.artifacts[1]!.sha256 = sha256(textContents);
      }
      writeFileSync(paths.evidence, JSON.stringify(evidence));

      expect(() => runAudit()).toThrow(/Windows PE|ZIP|artifact/iu);
    },
  );

  it('rejects simultaneously swapped artifact paths even when evidence follows the swap', () => {
    const evidence = makeEvidence();
    evidence.verification.artifacts = [
      { kind: 'WINDOWS_INSTALLER', sha256: sha256(extensionContents) },
      { kind: 'EDGE_EXTENSION', sha256: sha256(installerContents) },
    ];
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(() => runAudit(outputPath(), {}, false, {
      installer: paths.extension,
      extension: paths.installer,
    })).toThrow(/\.exe|\.zip|Windows PE|ZIP/iu);
  });

  it('rejects a ZIP-shaped extension without a readable manifest.json entry', () => {
    const extensionWithoutManifest = makeStoredZip([
      { name: 'background.js', contents: 'export {};' },
    ]);
    writeFileSync(paths.extension, extensionWithoutManifest);
    const evidence = makeEvidence();
    evidence.verification.artifacts[1]!.sha256 = sha256(extensionWithoutManifest);
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(() => runAudit()).toThrow(/manifest\.json|ZIP/iu);
  });

  it('rejects artifacts over their size limit before reading', () => {
    expect(() => readVerifiedArtifact(paths.installer, 'WINDOWS_INSTALLER', {
      statSize: () => 1_073_741_825,
    })).toThrow(/size|large/iu);
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION', {
      statSize: () => 67_108_865,
    })).toThrow(/size|large/iu);
  });

  it('rejects PE machine/magic mismatch and out-of-range section data', () => {
    const wrongMagic = Buffer.from(installerContents);
    wrongMagic.writeUInt16LE(0x010b, 0x98);
    writeFileSync(paths.installer, wrongMagic);
    expect(() => readVerifiedArtifact(paths.installer, 'WINDOWS_INSTALLER')).toThrow(/PE/iu);
    const badSection = Buffer.from(installerContents);
    badSection.writeUInt32LE(0xfffffff0, 0x19c);
    writeFileSync(paths.installer, badSection);
    expect(() => readVerifiedArtifact(paths.installer, 'WINDOWS_INSTALLER')).toThrow(/section|PE/iu);
  });

  it('rejects ZIP CRC and central/local name mismatches', () => {
    const centralOffset = extensionContents.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const badCrc = Buffer.from(extensionContents);
    badCrc.writeUInt32LE(badCrc.readUInt32LE(centralOffset + 16) ^ 1, centralOffset + 16);
    writeFileSync(paths.extension, badCrc);
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION')).toThrow(/CRC|ZIP/iu);
    const badName = Buffer.from(extensionContents);
    badName[30] = 0x78;
    writeFileSync(paths.extension, badName);
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION')).toThrow(/name|ZIP/iu);
  });

  it.each([
    ['path traversal', [{ name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' }, { name: '../x', contents: 'x' }]],
    ['duplicate manifest', [{ name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' }, { name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' }]],
    ['normalized duplicate', [{ name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' }, { name: './manifest.json', contents: 'x' }]],
    ['absolute path', [{ name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' }, { name: '/x', contents: 'x' }]],
    ['backslash path', [{ name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' }, { name: 'a\\x', contents: 'x' }]],
    ['NUL path', [{ name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' }, { name: 'a\0x', contents: 'x' }]],
    ['invalid manifest metadata', [{ name: 'manifest.json', contents: '{"manifest_version":3,"name":"","version":""}' }]],
  ])('rejects unsafe ZIP %s', (_name, entries) => {
    writeFileSync(paths.extension, makeStoredZip(entries));
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION')).toThrow(/ZIP|manifest|path|duplicate/iu);
  });

  it('rejects ZIP entry-count and total-expanded-size limit violations', () => {
    const tooManyEntries = Buffer.from(extensionContents);
    const end = tooManyEntries.byteLength - 22;
    tooManyEntries.writeUInt16LE(4097, end + 8);
    tooManyEntries.writeUInt16LE(4097, end + 10);
    writeFileSync(paths.extension, tooManyEntries);
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION')).toThrow(/ZIP|entr|limit/iu);

    const tooExpanded = makeStoredZip([
      { name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' },
      { name: 'background.js', contents: 'x' },
    ]);
    const firstCentral = tooExpanded.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const secondCentral = tooExpanded.indexOf(
      Buffer.from([0x50, 0x4b, 0x01, 0x02]),
      firstCentral + 4,
    );
    tooExpanded.writeUInt32LE(64 * 1024 * 1024, secondCentral + 24);
    writeFileSync(paths.extension, tooExpanded);
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION')).toThrow(/expanded|size|limit/iu);
  });

  it.each([
    ['flags', 8, 0x0800],
    ['method', 10, 8],
    ['compressed size', 20, 2],
    ['uncompressed size', 24, 2],
  ] as const)('rejects ZIP central/local %s mismatch', (_name, offset, value) => {
    const mismatch = Buffer.from(extensionContents);
    const central = mismatch.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    mismatch.writeUInt16LE(value, central + offset);
    writeFileSync(paths.extension, mismatch);
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION')).toThrow(/ZIP|metadata|size|decompress/iu);
  });

  it('rejects a Unix symlink entry', () => {
    const symlink = makeStoredZip([
      { name: 'manifest.json', contents: '{"manifest_version":3,"name":"x","version":"1"}' },
      { name: 'background.js', contents: 'target' },
    ]);
    const firstCentral = symlink.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const secondCentral = symlink.indexOf(
      Buffer.from([0x50, 0x4b, 0x01, 0x02]),
      firstCentral + 4,
    );
    symlink.writeUInt16LE(0x0314, secondCentral + 4);
    symlink.writeUInt32LE(0xa0000000, secondCentral + 38);
    writeFileSync(paths.extension, symlink);
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION')).toThrow(/ZIP|symlink|path/iu);
  });

  it('accepts a valid boundary data descriptor and rejects a missing one', () => {
    const descriptor = makeStoredZip([
      {
        name: 'manifest.json',
        contents: '{"manifest_version":3,"name":"x","version":"1"}',
        descriptor: true,
      },
      { name: 'background.js', contents: 'export {};' },
    ]);
    writeFileSync(paths.extension, descriptor);
    expect(readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION').sizeBytes).toBe(descriptor.byteLength);

    const withoutDescriptor = Buffer.from(descriptor);
    const descriptorAt = withoutDescriptor.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]));
    withoutDescriptor.fill(0, descriptorAt, descriptorAt + 16);
    writeFileSync(paths.extension, withoutDescriptor);
    expect(() => readVerifiedArtifact(paths.extension, 'EDGE_EXTENSION')).toThrow(/descriptor|ZIP/iu);
  });

  it.each([1, 3, 10, 30])('fails closed when stage %s confirmation is missing', (stage) => {
    const evidence = makeEvidence();
    evidence.actionConfirmations = evidence.actionConfirmations.filter(
      (confirmation) => confirmation.stage !== stage,
    );
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    const result = runAudit();
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(readFileSync(result.output, 'utf8')) as { overallStatus: string };
    expect(report.overallStatus).toBe('FAIL');
  });

  it('fails when the actual interval between attempts is below 10 minutes', () => {
    database.prepare(`UPDATE deliveries SET started_at = ? WHERE id = 'delivery-1'`).run(isoAt(9));

    const result = runAudit();
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(readFileSync(result.output, 'utf8')) as {
      completionDefinition: Array<{ id: string; status: string }>;
    };
    expect(report.completionDefinition.find(
      (item) => item.id === 'single_real_flow_user_confirmed_success',
    )?.status).toBe('FAIL');
  });

  it('binds a stage confirmation to the first attempt after its success boundary', () => {
    const update = database.prepare(`
      UPDATE deliveries SET started_at = ?, completed_at = ? WHERE id = ?
    `);
    for (let index = 1; index < 30; index += 1) {
      update.run(isoAt((index + 1) * 10), isoAt((index + 1) * 10 + 1), `delivery-${index}`);
    }
    const extraJob = database.prepare(`
      INSERT INTO jobs (
        stable_fingerprint, boss_job_id, url, title, company, city, district,
        description, company_description, published_at, recruiter_activity,
        communication_state, scan_order
      ) VALUES (
        'failed-between-fingerprint', 'failed-between-boss',
        'https://example.invalid/failed-between', 'redacted', 'redacted',
        'Nanjing', '', '', '', ?, 'TODAY', 'NEW', 31
      )
    `).run(isoAt(10));
    database.prepare(`
      INSERT INTO deliveries (
        id, run_id, job_id, idempotency_key, greeting_status, resume_status,
        final_status, started_at, completed_at, failure_code, error_summary
      ) VALUES (
        'failed-between', ?, ?, 'failed-between-idempotency', 'FAILED', 'NOT_STARTED',
        'FAILED', ?, ?, 'FAILED', NULL
      )
    `).run(runId, Number(extraJob.lastInsertRowid), isoAt(10), isoAt(10, 30));
    database.prepare(`
      UPDATE runs SET failed_count = 1, next_attempt_at = ? WHERE id = ?
    `).run(isoAt(310), runId);
    const evidence = makeEvidence();
    evidence.actionConfirmations[1]!.confirmedAt = isoAt(11);
    evidence.actionConfirmations[1]!.targetAttemptSha256 = sha256('failed-between-idempotency');
    evidence.actionConfirmations[2]!.confirmedAt = isoAt(31, 30);
    evidence.actionConfirmations[3]!.confirmedAt = isoAt(101, 30);
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(runAudit().exitCode).toBe(1);
  });

  it('keeps the single-job live completion gate independent from the four-stage gate', () => {
    database.prepare(`
      UPDATE deliveries
      SET final_status = 'FAILED', greeting_status = 'FAILED', resume_status = 'NOT_STARTED'
      WHERE id = 'delivery-0'
    `).run();
    const extraJob = database.prepare(`
      INSERT INTO jobs (
        stable_fingerprint, boss_job_id, url, title, company, city, district,
        description, company_description, published_at, recruiter_activity,
        communication_state, scan_order
      ) VALUES (
        'final-success-fingerprint', 'final-success-boss',
        'https://example.invalid/final-success', 'redacted', 'redacted',
        'Nanjing', '', '', '', ?, 'TODAY', 'NEW', 31
      )
    `).run(isoAt(300));
    database.prepare(`
      INSERT INTO deliveries (
        id, run_id, job_id, idempotency_key, greeting_status, resume_status,
        final_status, started_at, completed_at, failure_code, error_summary
      ) VALUES (
        'delivery-30', ?, ?, 'final-success-idempotency', 'SENT', 'SENT',
        'SUCCESS', ?, ?, NULL, NULL
      )
    `).run(runId, Number(extraJob.lastInsertRowid), isoAt(300), isoAt(301));
    database.prepare(`
      UPDATE runs SET success_count = 30, failed_count = 1, next_attempt_at = ? WHERE id = ?
    `).run(isoAt(310), runId);
    const evidence = makeEvidence();
    evidence.actionConfirmations[1]!.confirmedAt = isoAt(11, 30);
    evidence.actionConfirmations[1]!.targetAttemptSha256 = sha256(`${privateIdempotency}-2`);
    evidence.actionConfirmations[2]!.confirmedAt = isoAt(31, 30);
    evidence.actionConfirmations[2]!.targetAttemptSha256 = sha256(`${privateIdempotency}-4`);
    evidence.actionConfirmations[3]!.confirmedAt = isoAt(101, 30);
    evidence.actionConfirmations[3]!.targetAttemptSha256 = sha256(`${privateIdempotency}-11`);
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    const result = runAudit();
    const report = JSON.parse(readFileSync(result.output, 'utf8')) as {
      acceptanceCriteria: Array<{ id: string; status: string }>;
      completionDefinition: Array<{ id: string; status: string }>;
    };
    expect(report.acceptanceCriteria.find(
      (item) => item.id === 'manual_stages_1_3_10_30',
    )?.status).toBe('PASS');
    expect(report.completionDefinition.find(
      (item) => item.id === 'single_real_flow_user_confirmed_success',
    )?.status).toBe('FAIL');
  });

  it('fails on duplicate jobs', () => {
    const firstJob = database.prepare(`SELECT job_id FROM deliveries WHERE id = 'delivery-0'`).get() as {
      job_id: number;
    };
    database.prepare(`UPDATE deliveries SET job_id = ? WHERE id = 'delivery-1'`).run(firstJob.job_id);

    expect(runAudit().exitCode).toBe(1);
  });

  it.each(['SUCCESS', 'PARTIAL', 'UNKNOWN'])(
    'fails when the same job has a permanent %s outcome in another run/day',
    (status) => {
      const firstJob = database.prepare(`
        SELECT job_id FROM deliveries WHERE id = 'delivery-0'
      `).get() as { job_id: number };
      database.prepare(`
        INSERT INTO runs (
          id, run_date, state, stage_limit, success_count, partial_count,
          skipped_count, failed_count, unknown_count, queue_order_verified,
          current_task_id, next_attempt_at
        ) VALUES (
          'other-day-run', '2026-07-16', 'COMPLETED', 1, 0, 0, 0, 0, 0, 1,
          NULL, NULL
        )
      `).run();
      database.prepare(`
        INSERT INTO deliveries (
          id, run_id, job_id, idempotency_key, greeting_status, resume_status,
          final_status, started_at, completed_at, failure_code, error_summary
        ) VALUES (
          'cross-run-delivery', 'other-day-run', ?, 'cross-run-idempotency',
          'SENT', 'SENT', ?, ?, ?, NULL, NULL
        )
      `).run(firstJob.job_id, status, isoAt(400), isoAt(401));

      expect(runAudit().exitCode).toBe(1);
    },
  );

  it.each(['PARTIAL', 'UNKNOWN'])('does not count a %s outcome as success', (status) => {
    database.prepare(`
      UPDATE deliveries
      SET final_status = ?, greeting_status = 'UNKNOWN'
      WHERE id = 'delivery-2'
    `).run(status);

    expect(runAudit().exitCode).toBe(1);
  });

  it.each([
    ['greeting_status', 'FAILED'],
    ['resume_status', 'FAILED'],
  ])('fails when a successful delivery has %s=%s', (column, value) => {
    database.prepare(`UPDATE deliveries SET ${column} = ? WHERE id = 'delivery-0'`).run(value);

    expect(runAudit().exitCode).toBe(1);
  });

  it('fails when the read-only report source digest does not match the selected DB/run', () => {
    const report = JSON.parse(readFileSync(paths.report, 'utf8')) as MutableReadOnlyReport;
    report.sourceEvidence = { ...report.sourceEvidence, sha256: 'd'.repeat(64) };
    writeFileSync(paths.report, JSON.stringify(report));

    expect(runAudit().exitCode).toBe(1);
  });

  it('fails when selected-run queue evidence changes after the report was created', () => {
    database.prepare(`
      UPDATE run_queue
      SET acceptance_fingerprint = ?
      WHERE run_id = ? AND queue_order = 0
    `).run(hashAcceptanceFingerprint('rejected-after-report'), runId);

    expect(runAudit().exitCode).toBe(1);
  });

  it('fails when a rejected selected-run fingerprint appears in the queue', () => {
    const fingerprint = hashAcceptanceFingerprint('fingerprint-0');
    database.prepare(`
      UPDATE run_scan_events
      SET eligible = 0, hard_rule_outcome = 'REJECT', rejection_code = 'EXCLUDED_ROLE'
      WHERE run_id = ? AND stable_fingerprint = ?
    `).run(runId, fingerprint);
    writeFileSync(paths.report, JSON.stringify(buildReadOnlyReport(
      { databasePath: paths.database, runId, asOf: new Date(isoAt(-2)) },
      { now: () => new Date(isoAt(-2)), quickCheck: () => 'ok' },
    )));

    const result = runAudit();
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(readFileSync(result.output, 'utf8')) as {
      acceptanceCriteria: Array<{ id: string; status: string }>;
    };
    expect(report.acceptanceCriteria.find(
      (item) => item.id === 'hard_exclusions_never_apply',
    )?.status).toBe('FAIL');
    expect(report.acceptanceCriteria.find(
      (item) => item.id === 'model_output_schema_and_quality',
    )?.status).toBe('PASS');
  });

  it.each([
    ['adapter health', (report: MutableReadOnlyReport) => {
      report.adapterHealth.status = 'UNKNOWN';
    }],
    ['adapter statement', (report: MutableReadOnlyReport) => {
      (report.adapterHealth as { statement: string }).statement =
        'tampered historical preflight evidence';
    }],
    ['database health', (report: MutableReadOnlyReport) => {
      report.databaseHealth.quickCheck = 'UNHEALTHY';
    }],
    ['queue health', (report: MutableReadOnlyReport) => {
      report.queueOrderHealth.status = 'UNKNOWN';
    }],
    ['scan count', (report: MutableReadOnlyReport) => {
      report.scan.scannedTotal = 0;
    }],
    ['privacy flag', (report: MutableReadOnlyReport) => {
      (report.privacy as { sourceTextIncluded: boolean }).sourceTextIncluded = true;
    }],
    ['city bucket', (report: MutableReadOnlyReport) => {
      report.cityBuckets.NANJING -= 1;
    }],
    ['freshness aggregate', (report: MutableReadOnlyReport) => {
      report.freshness.fresh -= 1;
    }],
    ['hard-rule aggregate', (report: MutableReadOnlyReport) => {
      report.hardRules.APPLY -= 1;
    }],
    ['deduplication aggregate', (report: MutableReadOnlyReport) => {
      report.deduplication.FIRST_SEEN -= 1;
    }],
    ['model unresolved aggregate', (report: MutableReadOnlyReport) => {
      report.modelDecisions.unresolved += 1;
    }],
    ['queue snapshot', (report: MutableReadOnlyReport) => {
      report.queue[0]!.scoreBand = 'LOW';
    }],
  ])('fails the read-only %s gate', (_name, mutate) => {
    const report = JSON.parse(readFileSync(paths.report, 'utf8')) as MutableReadOnlyReport;
    mutate(report);
    writeFileSync(paths.report, JSON.stringify(report));

    expect(runAudit().exitCode).toBe(1);
  });

  it.each([
    [isoAt(0), isoAt(-1), isoAt(-1)],
    [isoAt(-2), isoAt(0), isoAt(-1)],
    [isoAt(-2), isoAt(-1), isoAt(1)],
  ])('fails invalid report/read-only/stage1 chronology', (generated, readOnlyAt, stage1At) => {
    const report = JSON.parse(readFileSync(paths.report, 'utf8')) as MutableReadOnlyReport;
    report.generatedAt = generated;
    report.adapterHealth.generatedAt = generated;
    writeFileSync(paths.report, JSON.stringify(report));
    const evidence = makeEvidence();
    evidence.readOnly.confirmedAt = readOnlyAt;
    evidence.actionConfirmations[0]!.confirmedAt = stage1At;
    writeFileSync(paths.evidence, JSON.stringify(evidence));
    expect(runAudit().exitCode).toBe(1);
  });

  it('accepts equality at every report/read-only/stage-1/first-attempt boundary', () => {
    writeFileSync(paths.report, JSON.stringify(buildReadOnlyReport(
      { databasePath: paths.database, runId, asOf: new Date(isoAt(0)) },
      { now: () => new Date(isoAt(0)), quickCheck: () => 'ok' },
    )));
    const evidence = makeEvidence();
    evidence.readOnly.confirmedAt = isoAt(0);
    evidence.actionConfirmations[0]!.confirmedAt = isoAt(0);
    writeFileSync(paths.evidence, JSON.stringify(evidence));
    expect(runAudit().exitCode).toBe(0);
  });

  it('fails when freshness evaluation is later than report generation', () => {
    const report = JSON.parse(readFileSync(paths.report, 'utf8')) as MutableReadOnlyReport;
    report.freshnessEvaluatedAt = isoAt(-1);
    writeFileSync(paths.report, JSON.stringify(report));
    expect(runAudit().exitCode).toBe(1);
  });

  it('fails for a delivery outside the selected queue or out of queue order', () => {
    const outside = database.prepare(`
      INSERT INTO jobs (stable_fingerprint,boss_job_id,url,title,company,city,district,
        description,company_description,published_at,recruiter_activity,communication_state,scan_order)
      VALUES ('outside','outside','u','t','c','Nanjing','','','','2026-07-14','TODAY','NEW',99)
    `).run();
    database.prepare(`UPDATE deliveries SET job_id=? WHERE id='delivery-0'`).run(Number(outside.lastInsertRowid));
    expect(runAudit().exitCode).toBe(1);
    database.prepare(`UPDATE deliveries SET job_id=(SELECT job_id FROM run_queue WHERE run_id=? AND queue_order=0) WHERE id='delivery-0'`).run(runId);
    database.prepare(`UPDATE deliveries SET started_at=? WHERE id='delivery-1'`).run(isoAt(-10));
    expect(runAudit().exitCode).toBe(1);
  });

  it('fails when selected deliveries start in the middle of the final queue', () => {
    database.prepare(`
      DELETE FROM deliveries
      WHERE run_id = ? AND job_id IN (
        SELECT job_id FROM run_queue WHERE run_id = ? AND queue_order < 10
      )
    `).run(runId, runId);
    database.prepare(`UPDATE runs SET success_count=20 WHERE id=?`).run(runId);

    const result = runAudit();
    expect(criterionStatus(result, 'no_duplicate_job_or_idempotency_key')).toBe('FAIL');
  });

  it('fails when selected deliveries skip one final-queue position', () => {
    database.prepare(`
      DELETE FROM deliveries
      WHERE run_id = ? AND job_id = (
        SELECT job_id FROM run_queue WHERE run_id = ? AND queue_order = 10
      )
    `).run(runId, runId);
    database.prepare(`UPDATE runs SET success_count=29 WHERE id=?`).run(runId);

    const result = runAudit();
    expect(criterionStatus(result, 'no_duplicate_job_or_idempotency_key')).toBe('FAIL');
  });

  it('fails missing or mismatched acceptance identity', () => {
    database.prepare(`DELETE FROM job_acceptance_identities WHERE job_id=(SELECT job_id FROM run_queue WHERE run_id=? LIMIT 1)`).run(runId);
    expect(runAudit().exitCode).toBe(1);
  });

  it.each([
    ['gap', 99],
    ['duplicate', 28],
  ])('fails a selected queue with a final-order %s', (_name, queueOrder) => {
    database.prepare(`UPDATE run_queue SET queue_order=? WHERE run_id=? AND queue_order=29`)
      .run(queueOrder, runId);
    writeFileSync(paths.report, JSON.stringify(buildReadOnlyReport(
      { databasePath: paths.database, runId, asOf: new Date(isoAt(-2)) },
      { now: () => new Date(isoAt(-2)), quickCheck: () => 'ok' },
    )));
    const result = runAudit();
    expect(criterionStatus(result, 'no_duplicate_job_or_idempotency_key')).toBe('FAIL');
  });

  it.each([
    ['FAILED', 'FAILED', 'NOT_STARTED', 'failed_count'],
    ['SKIPPED', 'SKIPPED', 'SKIPPED', 'skipped_count'],
  ])('accepts a %s delivery when every attempt still occupies the exact queue prefix',
    (finalStatus, greetingStatus, resumeStatus, counter) => {
      database.prepare(`
        UPDATE deliveries
        SET final_status=?, greeting_status=?, resume_status=?
        WHERE id='delivery-29'
      `).run(finalStatus, greetingStatus, resumeStatus);
      const extraJob = database.prepare(`
        INSERT INTO jobs (stable_fingerprint,boss_job_id,url,title,company,city,district,
          description,company_description,published_at,recruiter_activity,communication_state,scan_order)
        VALUES ('fingerprint-30','boss-private-30','u','t','c','Nanjing','','','',?,
          'TODAY','NEW',30)
      `).run(isoAt(-60));
      migrate(database);
      const jobId = Number(extraJob.lastInsertRowid);
      const acceptanceFingerprint = hashAcceptanceFingerprint('fingerprint-30');
      database.prepare(`
        INSERT INTO run_scan_events (
          run_id,scan_order,stable_fingerprint,city_bucket,published_at,
          dedupe_outcome,hard_rule_outcome,rejection_code,model_decision,eligible
        ) VALUES (?,30,?,'NANJING',?,'FIRST_SEEN','APPLY',NULL,NULL,1)
      `).run(runId, acceptanceFingerprint, isoAt(-60));
      database.prepare(`
        INSERT INTO run_queue (
          run_id,job_id,score,queue_order,order_verified,city_bucket,published_at,
          recruiter_activity,acceptance_fingerprint,created_at
        ) VALUES (?,?,90,30,1,'NANJING',?,'TODAY',?,?)
      `).run(runId, jobId, isoAt(-60), acceptanceFingerprint, isoAt(300));
      database.prepare(`
        INSERT INTO deliveries (
          id,run_id,job_id,idempotency_key,greeting_status,resume_status,final_status,
          started_at,completed_at,failure_code,error_summary
        ) VALUES ('delivery-30',?,?,'private-idempotency-key-30','SENT','SENT','SUCCESS',
          ?,?,NULL,NULL)
      `).run(runId, jobId, isoAt(300), isoAt(301));
      database.prepare(`
        UPDATE runs SET ${counter}=1, next_attempt_at=? WHERE id=?
      `).run(isoAt(310), runId);
      writeFileSync(paths.report, JSON.stringify(buildReadOnlyReport(
        { databasePath: paths.database, runId, asOf: new Date(isoAt(-2)) },
        { now: () => new Date(isoAt(-2)), quickCheck: () => 'ok' },
      )));

      const result = runAudit();
      expect(result.exitCode, readFileSync(result.output, 'utf8')).toBe(0);
    });

  it('fails when another run has a success on the selected run date but ignores another date', () => {
    const otherJob = database.prepare(`
      INSERT INTO jobs (stable_fingerprint,boss_job_id,url,title,company,city,district,
        description,company_description,published_at,recruiter_activity,communication_state,scan_order)
      VALUES ('other-day-job','other-day-job','u','t','c','Nanjing','','','','2026-07-14','TODAY','NEW',100)
    `).run();
    database.prepare(`INSERT INTO runs (id,run_date,state,stage_limit) VALUES ('same-day','2026-07-15','COMPLETED',1)`).run();
    database.prepare(`INSERT INTO deliveries (id,run_id,job_id,idempotency_key,greeting_status,resume_status,final_status,started_at,completed_at) VALUES ('same-day-delivery','same-day',?,'same-day-key','SENT','SENT','SUCCESS',?,?)`).run(Number(otherJob.lastInsertRowid),isoAt(400),isoAt(401));
    expect(runAudit().exitCode).toBe(1);
    database.prepare(`UPDATE runs SET run_date='2026-07-16' WHERE id='same-day'`).run();
    expect(runAudit().exitCode).toBe(0);
  });

  it.each([
    ['sample count', () => makeModelQuality(29)],
    ['hard exclusion', () => {
      const input = makeModelQuality();
      input.samples[0]!.observedDecision = 'APPLY';
      return input;
    }],
    ['structured output', () => {
      const input = makeModelQuality();
      input.samples[0]!.structuredOutputAttempts = [false];
      return input;
    }],
    ['accuracy', () => {
      const input = makeModelQuality();
      for (let index = 5; index < 9; index += 1) {
        input.samples[index]!.observedDecision = 'SKIP';
      }
      return input;
    }],
  ])('fails the model-quality %s gate', (_name, buildInput) => {
    writeFileSync(paths.modelQuality, JSON.stringify(buildInput()));

    expect(runAudit().exitCode).toBe(1);
  });

  it('rejects unknown evidence fields instead of accepting unredacted data', () => {
    const evidence = { ...makeEvidence(), jobDescription: privateJobText };
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(() => runAudit()).toThrow(/only redacted fields|unknown field/iu);
  });

  it('rejects raw company or position text inside an action confirmation', () => {
    const evidence = makeEvidence();
    Object.assign(evidence.actionConfirmations[0]!, { company: 'PRIVATE COMPANY TEXT' });
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(() => runAudit()).toThrow(/only redacted fields|unknown field/iu);
  });

  it('rejects incomplete disclosure markers and decisions other than CONFIRMED', () => {
    const evidence = makeEvidence();
    evidence.actionConfirmations[0]!.disclosureMarkers.pop();
    evidence.actionConfirmations[1]!.userDecision = 'DECLINED';
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(() => runAudit()).toThrow(/disclosure|CONFIRMED|invalid/iu);
  });

  it('fails when a confirmation target hash does not bind its actual delivery attempt', () => {
    const evidence = makeEvidence();
    evidence.actionConfirmations[1]!.targetAttemptSha256 = 'e'.repeat(64);
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(runAudit().exitCode).toBe(1);
  });

  it.each([
    ['verify result', (evidence: ReturnType<typeof makeEvidence>) => {
      evidence.verification.verify.result = 'FAIL';
    }],
    ['package result', (evidence: ReturnType<typeof makeEvidence>) => {
      evidence.verification.package.result = 'FAIL';
    }],
    ['artifact digest pair', (evidence: ReturnType<typeof makeEvidence>) => {
      evidence.verification.artifacts.pop();
    }],
    ['stop-on-error evidence', (evidence: ReturnType<typeof makeEvidence>) => {
      evidence.safety.stoppedOnEveryError = false;
    }],
  ])('fails the strict manual/build %s gate', (_name, mutate) => {
    const evidence = makeEvidence();
    mutate(evidence);
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(runAudit().exitCode).toBe(1);
  });

  it('fails when an action confirmation is not made before its newly authorized attempt', () => {
    const evidence = makeEvidence();
    evidence.actionConfirmations[1]!.confirmedAt = isoAt(11);
    writeFileSync(paths.evidence, JSON.stringify(evidence));

    expect(runAudit().exitCode).toBe(1);
  });

  it('uses the live database quick_check as the sole current-health gate', () => {
    const readOnly = JSON.parse(readFileSync(paths.report, 'utf8')) as MutableReadOnlyReport;
    readOnly.databaseHealth.quickCheck = 'UNHEALTHY';
    writeFileSync(paths.report, JSON.stringify(readOnly));
    const result = runAudit(outputPath(), { quickCheck: () => 'corrupt' });

    expect(result.exitCode).toBe(1);
    const report = JSON.parse(readFileSync(result.output, 'utf8')) as {
      acceptanceCriteria: Array<{ id: string; status: string }>;
      completionDefinition: Array<{ id: string; status: string }>;
    };
    expect(report.acceptanceCriteria.find(
      (criterion) => criterion.id === 'read_only_scan_health_and_zero_side_effects',
    )?.status).toBe('FAIL');
    expect(report.completionDefinition.find(
      (criterion) => criterion.id === 'unit_model_mock_read_only_and_package_verification_pass',
    )?.status).toBe('PASS');
  });

  it.each([null, isoAt(299)])(
    'fails when completed-run next_attempt_at is not a valid final safety boundary: %s',
    (nextAttemptAt) => {
      database.prepare(`UPDATE runs SET next_attempt_at = ? WHERE id = ?`).run(
        nextAttemptAt,
        runId,
      );

      expect(runAudit().exitCode).toBe(1);
    },
  );

  it('allows output only directly under artifacts/acceptance', () => {
    const outside = join(temporaryRoot, 'audit.json');

    expect(() => runAudit(outside)).toThrow(/directly under artifacts\/acceptance/iu);
  });

  it('uses exclusive creation and --force replaces the path without following hard links', () => {
    const output = outputPath();
    writeFileSync(output, 'existing');
    expect(() => runAudit(output)).toThrow(/already exists/iu);

    const target = join(projectRoot, 'artifacts', `outside-${randomUUID()}.json`);
    outputs.push(target);
    writeFileSync(target, 'outside sentinel');
    rmSync(output, { force: true });
    linkSync(target, output);

    const result = runAudit(output, {}, true);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('outside sentinel');
    const report = JSON.parse(readFileSync(output, 'utf8')) as { overallStatus: string };
    expect(report.overallStatus).toBe('PASS');
  });

  it('exposes the same fail-closed behavior through writeAcceptanceAudit', () => {
    database.prepare(`UPDATE runs SET success_count = 29 WHERE id = ?`).run(runId);

    const report = writeAcceptanceAudit({
      databasePath: paths.database,
      runId,
      readOnlyReportPath: paths.report,
      modelQualityPath: paths.modelQuality,
      evidencePath: paths.evidence,
      installerPath: paths.installer,
      extensionPath: paths.extension,
      outputPath: outputPath(),
    });
    expect(report.overallStatus).toBe('FAIL');
  });
});

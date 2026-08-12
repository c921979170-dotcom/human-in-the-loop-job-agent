import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrate } from '../../packages/desktop/src/db/migrations.js';
import { hashAcceptanceFingerprint } from '../../packages/desktop/src/db/privacy.js';
import { Repository } from '../../packages/desktop/src/db/repository.js';
import {
  buildReadOnlyReport,
  runReadOnlyReportCli,
  writeReadOnlyReport,
} from './read-only-report.js';

type JobFixture = {
  fingerprint: string;
  bossJobId: string;
  title: string;
  company: string;
  city: string;
  district: string;
  description: string;
  companyDescription: string;
  publishedAt: string;
  scanOrder: number;
};

const runId = 'acceptance-run';
const asOf = new Date('2026-07-15T08:00:00.000+08:00');
const generatedAt = new Date('2026-07-15T09:30:00.000+08:00');

describe('read-only acceptance report', () => {
  let database: Database.Database;
  let databasePath: string;
  let temporaryRoot: string;
  const outputPaths: string[] = [];
  const outsidePaths: string[] = [];

  beforeEach(() => {
    temporaryRoot = mkdtempSync(join(tmpdir(), 'boss-auto-acceptance-report-'));
    databasePath = join(temporaryRoot, 'state.sqlite');
    database = new Database(databasePath);
    migrate(database);
    database.prepare(`
      INSERT INTO runs (
        id, run_date, state, stage_limit, success_count, partial_count,
        skipped_count, failed_count, unknown_count, current_task_id, next_attempt_at
      ) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, NULL, NULL)
    `).run(runId, '2026-07-15', 'REVIEW_READY', 1);
    database.prepare(`
      INSERT INTO runs (
        id, run_date, state, stage_limit, success_count, partial_count,
        skipped_count, failed_count, unknown_count, current_task_id, next_attempt_at
      ) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, NULL, NULL)
    `).run('other-run', '2026-07-15', 'COMPLETED', 1);
  });

  afterEach(() => {
    database.close();
    rmSync(temporaryRoot, { recursive: true, force: true });
    for (const outputPath of outputPaths) {
      rmSync(outputPath, { force: true });
    }
    for (const outsidePath of outsidePaths) {
      rmSync(outsidePath, { force: true });
    }
  });

  function insertJob(job: JobFixture): number {
    const result = database.prepare(`
      INSERT INTO jobs (
        stable_fingerprint, boss_job_id, url, title, company, city, district,
        description, company_description, published_at, recruiter_activity,
        communication_state, scan_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'TODAY', 'NEW', ?)
    `).run(
      job.fingerprint,
      job.bossJobId,
      `https://www.zhipin.com/job_detail/${job.bossJobId}.html`,
      job.title,
      job.company,
      job.city,
      job.district,
      job.description,
      job.companyDescription,
      job.publishedAt,
      job.scanOrder,
    );
    return Number(result.lastInsertRowid);
  }

  function seedSavedPublicData(): { privateValues: string[] } {
    const jobs: JobFixture[] = [
      {
        fingerprint: 'raw-fingerprint-ai',
        bossJobId: 'boss-private-ai-id',
        title: 'AI CONFIDENTIAL_TITLE_COOKIE_9f88',
        company: 'CONFIDENTIAL_COMPANY_TOKEN_4a77',
        city: '南京',
        district: '雨花台区',
        description: 'Ollama SECRET_RESUME_BODY_3c66',
        companyDescription: 'SECRET_FULL_HTML_2b55',
        publishedAt: '2026-07-14T08:00:00.000+08:00',
        scanOrder: 0,
      },
      {
        fingerprint: 'raw-fingerprint-model',
        bossJobId: 'boss-private-model-id',
        title: '平台支持工程师',
        company: 'ANOTHER_PRIVATE_COMPANY',
        city: '镇江',
        district: '句容市',
        description: '负责企业系统自动化和客户技术支持',
        companyDescription: '软件服务',
        publishedAt: '',
        scanOrder: 1,
      },
      {
        fingerprint: 'raw-fingerprint-stale',
        bossJobId: 'boss-private-stale-id',
        title: '平台运维工程师',
        company: 'PRIVATE_STALE_COMPANY',
        city: '镇江',
        district: '京口区',
        description: '负责平台日常维护',
        companyDescription: '企业服务',
        publishedAt: '2026-07-07T07:59:59.000+08:00',
        scanOrder: 2,
      },
      {
        fingerprint: 'raw-fingerprint-excluded',
        bossJobId: 'boss-private-excluded-id',
        title: '电话销售',
        company: 'PRIVATE_EXCLUDED_COMPANY',
        city: '南京',
        district: '鼓楼区',
        description: '负责课程顾问销售',
        companyDescription: '培训服务',
        publishedAt: '2026-07-14T08:00:00.000+08:00',
        scanOrder: 3,
      },
    ];
    const ids = jobs.map(insertJob);
    database.prepare(`
      INSERT INTO decisions (
        job_id, decision, score, reason, matched_signals_json, created_at
      ) VALUES (?, 'APPLY', ?, ?, '[]', ?)
    `).run(ids[0], 90, 'private deterministic reason', asOf.toISOString());
    database.prepare(`
      INSERT INTO decisions (
        job_id, decision, score, reason, matched_signals_json, created_at
      ) VALUES (?, 'APPLY', ?, ?, '[]', ?)
    `).run(ids[1], 75, 'private model reason', asOf.toISOString());
    database.prepare(`
      INSERT INTO run_queue (
        run_id, job_id, score, queue_order, order_verified, city_bucket, published_at,
        recruiter_activity, acceptance_fingerprint, created_at
      ) VALUES
        (?, ?, 90, 0, 1, 'NANJING', ?, 'TODAY', ?, ?),
        (?, ?, 75, 1, 1, 'JURONG', ?, 'TODAY', ?, ?)
    `).run(
      runId,
      ids[0],
      jobs[0]!.publishedAt,
      hashAcceptanceFingerprint(jobs[0]!.fingerprint),
      asOf.toISOString(),
      runId,
      ids[1],
      jobs[1]!.publishedAt,
      hashAcceptanceFingerprint(jobs[1]!.fingerprint),
      asOf.toISOString(),
    );
    database.prepare(`
      UPDATE runs SET queue_order_verified = 1 WHERE id = ?
    `).run(runId);

    return {
      privateValues: jobs.flatMap((job) => [
        job.fingerprint,
        job.bossJobId,
        job.title,
        job.company,
        job.description,
        job.companyDescription,
      ]),
    };
  }

  function insertScanEvent(
    eventRunId: string,
    event: {
      scanOrder: number;
      fingerprint: string;
      cityBucket: 'NANJING' | 'JURONG' | 'ZHENJIANG_OTHER';
      publishedAt: string;
      dedupeOutcome: 'FIRST_SEEN' | 'DUPLICATE_IN_SCAN' | 'PERMANENTLY_BLOCKED';
      hardRuleOutcome: 'APPLY' | 'MODEL' | 'REJECT' | 'NOT_EVALUATED';
      rejectionCode: string | null;
      modelDecision: 'APPLY' | 'SKIP' | null;
      eligible: boolean;
    },
  ): void {
    database.prepare(`
      INSERT INTO run_scan_events (
        run_id, scan_order, stable_fingerprint, city_bucket, published_at,
        dedupe_outcome, hard_rule_outcome, rejection_code, model_decision, eligible
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventRunId,
      event.scanOrder,
      hashAcceptanceFingerprint(event.fingerprint),
      event.cityBucket,
      event.publishedAt,
      event.dedupeOutcome,
      event.hardRuleOutcome,
      event.rejectionCode,
      event.modelDecision,
      event.eligible ? 1 : 0,
    );
  }

  function seedRunScanEvents(): void {
    insertScanEvent(runId, {
      scanOrder: 0,
      fingerprint: 'raw-fingerprint-ai',
      cityBucket: 'NANJING',
      publishedAt: '2026-07-14T08:00:00.000+08:00',
      dedupeOutcome: 'FIRST_SEEN',
      hardRuleOutcome: 'APPLY',
      rejectionCode: null,
      modelDecision: null,
      eligible: true,
    });
    insertScanEvent(runId, {
      scanOrder: 1,
      fingerprint: 'raw-fingerprint-ai',
      cityBucket: 'NANJING',
      publishedAt: '2026-07-14T08:00:00.000+08:00',
      dedupeOutcome: 'DUPLICATE_IN_SCAN',
      hardRuleOutcome: 'NOT_EVALUATED',
      rejectionCode: null,
      modelDecision: null,
      eligible: false,
    });
    insertScanEvent(runId, {
      scanOrder: 2,
      fingerprint: 'raw-fingerprint-excluded',
      cityBucket: 'NANJING',
      publishedAt: '2026-07-13T08:00:00.000+08:00',
      dedupeOutcome: 'FIRST_SEEN',
      hardRuleOutcome: 'REJECT',
      rejectionCode: 'EXCLUDED_ROLE',
      modelDecision: null,
      eligible: false,
    });
    insertScanEvent(runId, {
      scanOrder: 3,
      fingerprint: 'raw-fingerprint-model-skip',
      cityBucket: 'JURONG',
      publishedAt: '2026-07-12T08:00:00.000+08:00',
      dedupeOutcome: 'FIRST_SEEN',
      hardRuleOutcome: 'MODEL',
      rejectionCode: null,
      modelDecision: 'SKIP',
      eligible: false,
    });
    insertScanEvent(runId, {
      scanOrder: 4,
      fingerprint: 'raw-fingerprint-permanently-blocked',
      cityBucket: 'ZHENJIANG_OTHER',
      publishedAt: '2026-07-07T07:59:59.000+08:00',
      dedupeOutcome: 'PERMANENTLY_BLOCKED',
      hardRuleOutcome: 'NOT_EVALUATED',
      rejectionCode: null,
      modelDecision: null,
      eligible: false,
    });
    insertScanEvent(runId, {
      scanOrder: 5,
      fingerprint: 'raw-fingerprint-model',
      cityBucket: 'JURONG',
      publishedAt: '',
      dedupeOutcome: 'FIRST_SEEN',
      hardRuleOutcome: 'MODEL',
      rejectionCode: null,
      modelDecision: 'APPLY',
      eligible: true,
    });
    insertScanEvent('other-run', {
      scanOrder: 0,
      fingerprint: 'must-not-affect-selected-run',
      cityBucket: 'ZHENJIANG_OTHER',
      publishedAt: '2020-01-01T00:00:00.000Z',
      dedupeOutcome: 'FIRST_SEEN',
      hardRuleOutcome: 'REJECT',
      rejectionCode: 'STALE_JOB',
      modelDecision: null,
      eligible: false,
    });
  }

  function updateScanSemantics(
    scanOrder: number,
    event: {
      dedupeOutcome: 'FIRST_SEEN' | 'DUPLICATE_IN_SCAN' | 'PERMANENTLY_BLOCKED';
      hardRuleOutcome: 'APPLY' | 'MODEL' | 'REJECT' | 'NOT_EVALUATED';
      rejectionCode: string | null;
      modelDecision: 'APPLY' | 'SKIP' | null;
      eligible: boolean;
    },
  ): void {
    database.prepare(`
      UPDATE run_scan_events
      SET dedupe_outcome = ?, hard_rule_outcome = ?, rejection_code = ?,
          model_decision = ?, eligible = ?
      WHERE run_id = ? AND scan_order = ?
    `).run(
      event.dedupeOutcome,
      event.hardRuleOutcome,
      event.rejectionCode,
      event.modelDecision,
      event.eligible ? 1 : 0,
      runId,
      scanOrder,
    );
  }

  it('summarizes only the selected run scan events without emitting private source fields', () => {
    const { privateValues } = seedSavedPublicData();
    seedRunScanEvents();
    database.close();

    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );

    expect(report.scan).toEqual({
      scannedTotal: 6,
      eligible: 2,
      basis: 'run_scan_events',
    });
    expect(report.generatedAt).toBe(generatedAt.toISOString());
    expect(report.freshnessEvaluatedAt).toBe(asOf.toISOString());
    expect(report.cityBuckets).toEqual({ NANJING: 3, JURONG: 2, ZHENJIANG_OTHER: 1 });
    expect(report.freshness).toEqual({
      windowDays: 7,
      fresh: 4,
      stale: 1,
      undatedValidatedCurrentSearch: 1,
    });
    expect(report.hardRules).toMatchObject({
      APPLY: 1,
      MODEL: 2,
      REJECT: 1,
      NOT_EVALUATED: 2,
      rejectionCodes: { EXCLUDED_ROLE: 1 },
    });
    expect(report.deduplication).toEqual({
      FIRST_SEEN: 4,
      DUPLICATE_IN_SCAN: 1,
      PERMANENTLY_BLOCKED: 1,
    });
    expect(report.modelDecisions).toEqual({ total: 2, APPLY: 1, SKIP: 1, unresolved: 0 });
    expect(report.queue).toEqual([
      expect.objectContaining({ position: 1, candidate: 'candidate-001', scoreBand: 'HIGH' }),
      expect.objectContaining({
        position: 2,
        candidate: 'candidate-002',
        freshnessBand: 'CURRENT_SEARCH_UNDATED',
        scoreBand: 'MEDIUM',
      }),
    ]);
    expect(report.adapterHealth).toMatchObject({
      status: 'PREFLIGHT_PASSED_AT_SCAN_START',
      evidenceSource: 'persisted_run_state',
      generatedAt: generatedAt.toISOString(),
      liveProbePerformed: false,
      runState: 'REVIEW_READY',
    });
    expect(report.databaseHealth).toEqual({ quickCheck: 'HEALTHY' });
    expect(report.queueOrderHealth).toEqual({
      status: 'VERIFIED',
      evidenceSource: 'runs.queue_order_verified',
      statement: 'Persisted queue order was verified after final ranking.',
    });
    expect(report.schemaVersion).toBe(2);
    expect(report.sourceEvidence).toMatchObject({
      status: 'VERIFIED',
      algorithm: 'SHA-256',
      canonicalization: 'boss-auto-selected-run-source-v1',
      scanEventCount: 6,
      queueSnapshotCount: 2,
      eligibleFingerprintCount: 2,
      excludedFingerprintInQueueCount: 0,
    });
    expect(report.sourceEvidence.sha256).toMatch(/^[a-f0-9]{64}$/u);

    const serialized = JSON.stringify(report);
    for (const privateValue of privateValues) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(serialized.toLowerCase()).not.toContain('cookie');
    expect(serialized.toLowerCase()).not.toContain('token');
    expect(serialized.toLowerCase()).not.toContain('resume');
    expect(serialized.toLowerCase()).not.toContain('<html');
    expect(serialized).not.toContain('must-not-affect-selected-run');
    expect(serialized).not.toContain('private-event-fingerprint');
  });

  it('uses the same persisted final order for database reload and the redacted report', () => {
    seedSavedPublicData();
    const repository = new Repository(database);
    repository.updateEligibleQueueOrder(runId, [
      'raw-fingerprint-model',
      'raw-fingerprint-ai',
    ]);

    expect(repository.listEligibleJobs(runId).map((entry) => entry.fingerprint)).toEqual([
      'raw-fingerprint-model',
      'raw-fingerprint-ai',
    ]);
    database.close();
    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );
    expect(report.queue.map((item) => item.scoreBand)).toEqual(['MEDIUM', 'HIGH']);
  });

  it('writes only under artifacts/acceptance and refuses overwrite by default', () => {
    seedSavedPublicData();
    database.close();
    const outputPath = resolve(
      'artifacts/acceptance',
      `read-only-report-${randomUUID()}.json`,
    );
    outputPaths.push(outputPath);

    writeReadOnlyReport({ databasePath, runId, outputPath, asOf });

    expect(() => writeReadOnlyReport({ databasePath, runId, outputPath, asOf })).toThrow(
      /already exists/i,
    );
    expect(() =>
      writeReadOnlyReport({
        databasePath,
        runId,
        outputPath: join(temporaryRoot, 'outside.json'),
        asOf,
      }),
    ).toThrow(/artifacts[/\\]acceptance/i);
  });

  it('keeps an old run queue report stable after the shared job row changes', () => {
    seedSavedPublicData();
    database.close();
    const dependencies = { now: () => new Date(generatedAt), quickCheck: () => 'ok' };
    const before = buildReadOnlyReport({ databasePath, runId, asOf }, dependencies);
    database = new Database(databasePath);
    database.prepare(`
      UPDATE jobs
      SET city = '镇江', district = '京口区', published_at = ?, recruiter_activity = 'UNKNOWN'
      WHERE stable_fingerprint = 'raw-fingerprint-ai'
    `).run('2020-01-01T00:00:00.000Z');
    database.close();

    const after = buildReadOnlyReport({ databasePath, runId, asOf }, dependencies);

    expect(after.queue).toEqual(before.queue);
  });

  it('replaces a forced hard-link output without modifying its outside target', () => {
    database.close();
    const suffix = randomUUID();
    const outputPath = resolve('artifacts/acceptance', `hard-link-${suffix}.json`);
    const outsidePath = resolve('artifacts', `outside-${suffix}.json`);
    outputPaths.push(outputPath);
    outsidePaths.push(outsidePath);
    writeFileSync(outsidePath, 'outside-file-must-not-change', 'utf8');
    linkSync(outsidePath, outputPath);

    writeReadOnlyReport({ databasePath, runId, outputPath, asOf, force: true });

    expect(readFileSync(outsidePath, 'utf8')).toBe('outside-file-must-not-change');
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({ schemaVersion: 2 });
  });

  it('allows an eligible fingerprint to recur as a duplicate and keeps its digest stable', () => {
    seedSavedPublicData();
    seedRunScanEvents();
    database.close();
    const dependencies = { now: () => new Date(generatedAt), quickCheck: () => 'ok' };
    const before = buildReadOnlyReport({ databasePath, runId, asOf }, dependencies);
    expect(before.sourceEvidence).toMatchObject({
      status: 'VERIFIED',
      eligibleFingerprintCount: 2,
      excludedFingerprintInQueueCount: 0,
    });

    database = new Database(databasePath);
    const job = database.prepare(`
      SELECT id FROM jobs WHERE stable_fingerprint = 'raw-fingerprint-ai'
    `).get() as { id: number };
    database.prepare(`
      INSERT INTO deliveries (
        id, run_id, job_id, idempotency_key, greeting_status, resume_status,
        final_status, started_at, completed_at, failure_code, error_summary
      ) VALUES (
        'later-delivery', ?, ?, 'later-idempotency', 'SENT', 'SENT',
        'SUCCESS', ?, ?, NULL, NULL
      )
    `).run(runId, job.id, asOf.toISOString(), generatedAt.toISOString());
    database.prepare(`UPDATE runs SET success_count = 1 WHERE id = ?`).run(runId);
    database.close();

    const after = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt.getTime() + 60_000), quickCheck: () => 'ok' },
    );
    expect(after.sourceEvidence).toEqual(before.sourceEvidence);
  });

  it.each([
    {
      name: 'REJECT marked eligible and queued',
      scanOrder: 0,
      event: {
        dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'REJECT',
        rejectionCode: 'EXCLUDED_ROLE', modelDecision: null, eligible: true,
      },
    },
    {
      name: 'DUPLICATE_IN_SCAN marked eligible',
      scanOrder: 1,
      event: {
        dedupeOutcome: 'DUPLICATE_IN_SCAN', hardRuleOutcome: 'NOT_EVALUATED',
        rejectionCode: null, modelDecision: null, eligible: true,
      },
    },
    {
      name: 'APPLY marked ineligible',
      scanOrder: 0,
      event: {
        dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'APPLY',
        rejectionCode: null, modelDecision: null, eligible: false,
      },
    },
    {
      name: 'MODEL SKIP marked eligible',
      scanOrder: 0,
      event: {
        dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'MODEL',
        rejectionCode: null, modelDecision: 'SKIP', eligible: true,
      },
    },
    {
      name: 'non-MODEL event carrying a model decision',
      scanOrder: 0,
      event: {
        dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'APPLY',
        rejectionCode: null, modelDecision: 'APPLY', eligible: true,
      },
    },
    {
      name: 'non-REJECT event carrying a rejection code',
      scanOrder: 0,
      event: {
        dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'APPLY',
        rejectionCode: 'EXCLUDED_ROLE', modelDecision: null, eligible: true,
      },
    },
    {
      name: 'FIRST_SEEN event not evaluated by hard rules',
      scanOrder: 0,
      event: {
        dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'NOT_EVALUATED',
        rejectionCode: null, modelDecision: null, eligible: true,
      },
    },
    {
      name: 'PERMANENTLY_BLOCKED event evaluated as APPLY',
      scanOrder: 4,
      event: {
        dedupeOutcome: 'PERMANENTLY_BLOCKED', hardRuleOutcome: 'APPLY',
        rejectionCode: null, modelDecision: null, eligible: false,
      },
    },
    {
      name: 'REJECT without a rejection code',
      scanOrder: 2,
      event: {
        dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'REJECT',
        rejectionCode: null, modelDecision: null, eligible: false,
      },
    },
  ] as const)('fails source evidence for semantically inconsistent $name', ({ scanOrder, event }) => {
    seedSavedPublicData();
    seedRunScanEvents();
    updateScanSemantics(scanOrder, event);
    database.close();

    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );
    expect(report.sourceEvidence).toMatchObject({ status: 'UNKNOWN', sha256: null });
  });

  it.each([
    ['APPLY decision below the queue score threshold', 'APPLY'],
    ['null decision from a model failure', null],
  ] as const)('accepts a legal MODEL event with %s', (_name, modelDecision) => {
    seedSavedPublicData();
    seedRunScanEvents();
    insertScanEvent(runId, {
      scanOrder: 6,
      fingerprint: `legal-model-${modelDecision ?? 'failure'}`,
      cityBucket: 'NANJING',
      publishedAt: '2026-07-14T08:00:00.000+08:00',
      dedupeOutcome: 'FIRST_SEEN',
      hardRuleOutcome: 'MODEL',
      rejectionCode: null,
      modelDecision,
      eligible: false,
    });
    database.close();

    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );
    expect(report.sourceEvidence).toMatchObject({
      status: 'VERIFIED',
      eligibleFingerprintCount: 2,
      excludedFingerprintInQueueCount: 0,
    });
    expect(report.sourceEvidence.sha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it.each([
    {
      name: 'REJECT followed by a second FIRST_SEEN APPLY',
      setup: () => {
        updateScanSemantics(0, {
          dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'REJECT',
          rejectionCode: 'EXCLUDED_ROLE', modelDecision: null, eligible: false,
        });
        updateScanSemantics(1, {
          dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'APPLY',
          rejectionCode: null, modelDecision: null, eligible: true,
        });
      },
    },
    {
      name: 'PERMANENTLY_BLOCKED followed by a FIRST_SEEN APPLY',
      setup: () => {
        updateScanSemantics(0, {
          dedupeOutcome: 'PERMANENTLY_BLOCKED', hardRuleOutcome: 'NOT_EVALUATED',
          rejectionCode: null, modelDecision: null, eligible: false,
        });
        updateScanSemantics(1, {
          dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'APPLY',
          rejectionCode: null, modelDecision: null, eligible: true,
        });
      },
    },
    {
      name: 'DUPLICATE_IN_SCAN preceding FIRST_SEEN at the same scan order',
      setup: () => {
        updateScanSemantics(0, {
          dedupeOutcome: 'DUPLICATE_IN_SCAN', hardRuleOutcome: 'NOT_EVALUATED',
          rejectionCode: null, modelDecision: null, eligible: false,
        });
        updateScanSemantics(1, {
          dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'APPLY',
          rejectionCode: null, modelDecision: null, eligible: true,
        });
        database.prepare(`
          UPDATE run_scan_events SET scan_order = 0
          WHERE run_id = ? AND scan_order = 1
        `).run(runId);
      },
    },
    {
      name: 'two FIRST_SEEN occurrences',
      setup: () => {
        updateScanSemantics(1, {
          dedupeOutcome: 'FIRST_SEEN', hardRuleOutcome: 'APPLY',
          rejectionCode: null, modelDecision: null, eligible: true,
        });
      },
    },
    {
      name: 'two PERMANENTLY_BLOCKED occurrences',
      setup: () => {
        insertScanEvent(runId, {
          scanOrder: 6,
          fingerprint: 'raw-fingerprint-permanently-blocked',
          cityBucket: 'ZHENJIANG_OTHER',
          publishedAt: '2026-07-07T07:59:59.000+08:00',
          dedupeOutcome: 'PERMANENTLY_BLOCKED',
          hardRuleOutcome: 'NOT_EVALUATED',
          rejectionCode: null,
          modelDecision: null,
          eligible: false,
        });
      },
    },
    {
      name: 'FIRST_SEEN APPLY followed by PERMANENTLY_BLOCKED',
      setup: () => {
        updateScanSemantics(1, {
          dedupeOutcome: 'PERMANENTLY_BLOCKED', hardRuleOutcome: 'NOT_EVALUATED',
          rejectionCode: null, modelDecision: null, eligible: false,
        });
      },
    },
  ])('fails source evidence for invalid same-fingerprint sequence: $name', ({ setup }) => {
    seedSavedPublicData();
    seedRunScanEvents();
    setup();
    database.close();

    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );
    expect(report.sourceEvidence).toMatchObject({ status: 'UNKNOWN', sha256: null });
  });

  it('orders equal scan_order occurrences by id and keeps a legal duplicate digest stable', () => {
    seedSavedPublicData();
    seedRunScanEvents();
    for (const duplicateScanOrder of [0, 0]) {
      insertScanEvent(runId, {
        scanOrder: duplicateScanOrder,
        fingerprint: 'raw-fingerprint-ai',
        cityBucket: 'NANJING',
        publishedAt: '2026-07-14T08:00:00.000+08:00',
        dedupeOutcome: 'DUPLICATE_IN_SCAN',
        hardRuleOutcome: 'NOT_EVALUATED',
        rejectionCode: null,
        modelDecision: null,
        eligible: false,
      });
    }
    database.close();
    const dependencies = { now: () => new Date(generatedAt), quickCheck: () => 'ok' };

    const first = buildReadOnlyReport({ databasePath, runId, asOf }, dependencies);
    const second = buildReadOnlyReport({ databasePath, runId, asOf }, dependencies);

    expect(first.sourceEvidence).toMatchObject({ status: 'VERIFIED' });
    expect(first.sourceEvidence.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(second.sourceEvidence).toEqual(first.sourceEvidence);
  });

  it.each([
    ['PERMANENTLY_BLOCKED', 'raw-fingerprint-permanently-blocked', 'ZHENJIANG_OTHER'],
    ['REJECT', 'raw-fingerprint-excluded', 'NANJING'],
  ] as const)('accepts a legal %s baseline followed by a duplicate', (
    _baseline,
    fingerprint,
    cityBucket,
  ) => {
    seedSavedPublicData();
    seedRunScanEvents();
    insertScanEvent(runId, {
      scanOrder: 6,
      fingerprint,
      cityBucket,
      publishedAt: '2026-07-14T08:00:00.000+08:00',
      dedupeOutcome: 'DUPLICATE_IN_SCAN',
      hardRuleOutcome: 'NOT_EVALUATED',
      rejectionCode: null,
      modelDecision: null,
      eligible: false,
    });
    database.close();

    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );
    expect(report.sourceEvidence).toMatchObject({
      status: 'VERIFIED',
      eligibleFingerprintCount: 2,
    });
  });

  it('fails source evidence when a pure duplicate fingerprint is present in the queue', () => {
    seedSavedPublicData();
    seedRunScanEvents();
    database.prepare(`
      UPDATE run_queue
      SET acceptance_fingerprint = ?
      WHERE run_id = ? AND queue_order = 0
    `).run(hashAcceptanceFingerprint('raw-fingerprint-duplicate-only'), runId);
    insertScanEvent(runId, {
      scanOrder: 6,
      fingerprint: 'raw-fingerprint-duplicate-only',
      cityBucket: 'NANJING',
      publishedAt: '2026-07-14T08:00:00.000+08:00',
      dedupeOutcome: 'DUPLICATE_IN_SCAN',
      hardRuleOutcome: 'NOT_EVALUATED',
      rejectionCode: null,
      modelDecision: null,
      eligible: false,
    });
    database.close();

    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );
    expect(report.sourceEvidence).toMatchObject({
      status: 'UNKNOWN',
      sha256: null,
      excludedFingerprintInQueueCount: 1,
    });
  });

  it('fails source evidence when a rejected fingerprint is present in the queue', () => {
    seedSavedPublicData();
    seedRunScanEvents();
    database.prepare(`
      UPDATE run_queue
      SET acceptance_fingerprint = ?
      WHERE run_id = ? AND queue_order = 0
    `).run(hashAcceptanceFingerprint('raw-fingerprint-excluded'), runId);
    database.close();

    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );
    expect(report.sourceEvidence).toMatchObject({
      status: 'UNKNOWN',
      sha256: null,
      excludedFingerprintInQueueCount: 1,
    });
  });

  it('fails closed when a legacy queue fingerprint is null', () => {
    seedSavedPublicData();
    seedRunScanEvents();
    database.prepare(`
      UPDATE run_queue SET acceptance_fingerprint = NULL WHERE run_id = ?
    `).run(runId);
    database.close();
    const outputPath = resolve(
      'artifacts/acceptance',
      `read-only-report-legacy-source-${randomUUID()}.json`,
    );
    outputPaths.push(outputPath);
    const messages: string[] = [];

    const exitCode = runReadOnlyReportCli(
      [
        '--database', databasePath,
        '--run-id', runId,
        '--output', outputPath,
        '--as-of', asOf.toISOString(),
      ],
      { log: (message) => messages.push(message) },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );
    expect(exitCode).toBe(1);
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({
      sourceEvidence: { status: 'UNKNOWN', sha256: null },
    });
    expect(messages.some((message) => /source evidence/i.test(message))).toBe(true);
  });

  it('writes an UNKNOWN health result and returns non-zero when run state cannot prove preflight passed', () => {
    database.prepare('UPDATE runs SET state = ? WHERE id = ?').run('PAUSED_ERROR', runId);
    database.close();
    const outputPath = resolve(
      'artifacts/acceptance',
      `read-only-report-unknown-${randomUUID()}.json`,
    );
    outputPaths.push(outputPath);

    const messages: string[] = [];
    const exitCode = runReadOnlyReportCli(
      [
        '--database',
        databasePath,
        '--run-id',
        runId,
        '--output',
        outputPath,
        '--as-of',
        asOf.toISOString(),
      ],
      { log: (message) => messages.push(message) },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({
      adapterHealth: {
        status: 'UNKNOWN',
        evidenceSource: 'insufficient_persisted_run_state',
      },
      databaseHealth: { quickCheck: 'HEALTHY' },
    });
    expect(messages.some((message) => /adapter preflight/i.test(message))).toBe(true);
    expect(messages.some((message) => /database integrity/i.test(message))).toBe(false);
  });

  it('keeps legacy aggregates but returns non-zero for an unverified queue order', () => {
    seedSavedPublicData();
    database.prepare('UPDATE runs SET queue_order_verified = 0 WHERE id = ?').run(runId);
    database.exec(`
      ALTER TABLE run_queue RENAME TO verified_run_queue;
      CREATE TABLE run_queue (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        score INTEGER NOT NULL,
        queue_order INTEGER NOT NULL,
        city_bucket TEXT NOT NULL,
        published_at TEXT NOT NULL,
        recruiter_activity TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, job_id)
      );
      INSERT INTO run_queue (
        run_id, job_id, score, queue_order, city_bucket, published_at,
        recruiter_activity, created_at
      )
      SELECT
        run_id, job_id, score, queue_order, city_bucket, published_at,
        recruiter_activity, created_at
      FROM verified_run_queue;
      DROP TABLE verified_run_queue;
    `);
    database.close();
    const outputPath = resolve(
      'artifacts/acceptance',
      `read-only-report-unverified-order-${randomUUID()}.json`,
    );
    outputPaths.push(outputPath);
    const messages: string[] = [];

    const exitCode = runReadOnlyReportCli(
      [
        '--database',
        databasePath,
        '--run-id',
        runId,
        '--output',
        outputPath,
        '--as-of',
        asOf.toISOString(),
      ],
      { log: (message) => messages.push(message) },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({
      scan: { basis: 'run_scan_events' },
      queueOrderHealth: {
        status: 'UNKNOWN',
        evidenceSource: 'runs.queue_order_verified',
      },
      adapterHealth: { status: 'PREFLIGHT_PASSED_AT_SCAN_START' },
      databaseHealth: { quickCheck: 'HEALTHY' },
    });
    expect(messages.some((message) => /queue order.*unverified.*read-only scan/i.test(message)))
      .toBe(true);
  });

  it('returns non-zero for an empty legacy queue with no run-level verification column', () => {
    database.exec('ALTER TABLE runs DROP COLUMN queue_order_verified');
    database.close();
    const outputPath = resolve(
      'artifacts/acceptance',
      `read-only-report-empty-legacy-${randomUUID()}.json`,
    );
    outputPaths.push(outputPath);
    const messages: string[] = [];

    const exitCode = runReadOnlyReportCli(
      [
        '--database', databasePath,
        '--run-id', runId,
        '--output', outputPath,
        '--as-of', asOf.toISOString(),
      ],
      { log: (message) => messages.push(message) },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({
      queue: [],
      queueOrderHealth: {
        status: 'UNKNOWN',
        evidenceSource: 'runs.queue_order_verified',
      },
    });
    expect(messages.some((message) => /queue order.*unverified/i.test(message))).toBe(true);
  });

  it('trusts the run marker rather than verified legacy queue rows', () => {
    seedSavedPublicData();
    database.prepare('UPDATE runs SET queue_order_verified = 0 WHERE id = ?').run(runId);
    database.close();
    const outputPath = resolve(
      'artifacts/acceptance',
      `read-only-report-run-unverified-${randomUUID()}.json`,
    );
    outputPaths.push(outputPath);

    const exitCode = runReadOnlyReportCli(
      [
        '--database', databasePath,
        '--run-id', runId,
        '--output', outputPath,
        '--as-of', asOf.toISOString(),
      ],
      { log: () => undefined },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({
      queueOrderHealth: {
        status: 'UNKNOWN',
        evidenceSource: 'runs.queue_order_verified',
      },
    });
  });

  it('reports a freshly finalized empty queue as verified', () => {
    const repository = new Repository(database);
    repository.updateEligibleQueueOrder(runId, []);
    expect(database.prepare(`
      SELECT queue_order_verified FROM runs WHERE id = ?
    `).get(runId)).toEqual({ queue_order_verified: 1 });
    database.close();

    const report = buildReadOnlyReport(
      { databasePath, runId, asOf },
      { now: () => new Date(generatedAt), quickCheck: () => 'ok' },
    );

    expect(report.queue).toEqual([]);
    expect(report.queueOrderHealth).toMatchObject({
      status: 'VERIFIED',
      evidenceSource: 'runs.queue_order_verified',
    });
  });

  it('reports database integrity separately and returns non-zero when quick_check is unhealthy', () => {
    database.close();
    const outputPath = resolve(
      'artifacts/acceptance',
      `read-only-report-unhealthy-db-${randomUUID()}.json`,
    );
    outputPaths.push(outputPath);
    const messages: string[] = [];

    const exitCode = runReadOnlyReportCli(
      [
        '--database',
        databasePath,
        '--run-id',
        runId,
        '--output',
        outputPath,
        '--as-of',
        asOf.toISOString(),
      ],
      { log: (message) => messages.push(message) },
      { now: () => new Date(generatedAt), quickCheck: () => 'corrupt' },
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toMatchObject({
      adapterHealth: { status: 'PREFLIGHT_PASSED_AT_SCAN_START' },
      databaseHealth: { quickCheck: 'UNHEALTHY' },
    });
    expect(messages.some((message) => /database integrity/i.test(message))).toBe(true);
    expect(messages.some((message) => /adapter preflight/i.test(message))).toBe(false);
  });
});

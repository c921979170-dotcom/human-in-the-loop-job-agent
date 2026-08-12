import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  defaultSettings,
  fingerprintJob,
  type DeliveryRecord,
  type JobCandidate,
  type RunRecord,
} from '@boss-auto/shared';

import { Repository } from './repository.js';
import { migrate } from './migrations.js';

const now = '2026-07-15T08:00:00.000+08:00';

function makeJob(overrides: Partial<JobCandidate> = {}): JobCandidate {
  return {
    bossJobId: 'boss-job-1',
    url: 'https://www.zhipin.com/job_detail/boss-job-1.html',
    title: 'AI 运维工程师',
    company: '示例科技',
    city: '南京',
    district: '雨花台区',
    description: '负责本地大模型和 Ollama 平台运维。',
    companyDescription: '软件与人工智能服务。',
    publishedAt: '2026-07-14T09:00:00.000+08:00',
    recruiterActivity: 'TODAY',
    communicationState: 'NEW',
    scanOrder: 0,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run-2026-07-15',
    date: '2026-07-15',
    state: 'RUNNING',
    stageLimit: 1,
    successCount: 0,
    partialCount: 0,
    skippedCount: 0,
    failedCount: 0,
    unknownCount: 0,
    currentTaskId: null,
    nextAttemptAt: null,
    ...overrides,
  };
}

function makeDelivery(
  job: JobCandidate,
  finalStatus: DeliveryRecord['finalStatus'],
  suffix: string,
  overrides: Partial<DeliveryRecord> = {},
): DeliveryRecord {
  if (job.bossJobId === null) {
    throw new Error('delivery fixture requires a BOSS job ID');
  }

  return {
    id: `delivery-${suffix}`,
    runId: 'run-2026-07-15',
    bossJobId: job.bossJobId,
    idempotencyKey: `run-2026-07-15:${fingerprintJob(job)}:${suffix}`,
    greetingStatus: finalStatus === 'PENDING' ? 'NOT_STARTED' : 'SENT',
    resumeStatus: finalStatus === 'SUCCESS' ? 'SENT' : 'UNKNOWN',
    finalStatus,
    startedAt: now,
    completedAt: finalStatus === 'PENDING' ? null : now,
    failureCode: null,
    errorSummary: null,
    ...overrides,
  };
}

describe('Repository', () => {
  let database: Database.Database;
  let repository: Repository;

  beforeEach(() => {
    database = new Database(':memory:');
    repository = new Repository(database);
    repository.initialize();
  });

  afterEach(() => {
    database.close();
  });

  it('creates and reads the safe default settings', () => {
    expect(repository.getSettings()).toEqual(defaultSettings);
  });

  it('allows different jobs from the same company while deduplicating each stable job', () => {
    const first = makeJob();
    const second = makeJob({
      bossJobId: 'boss-job-2',
      url: 'https://www.zhipin.com/job_detail/boss-job-2.html',
      title: '大模型技术支持',
      scanOrder: 1,
    });

    repository.upsertJob(first, fingerprintJob(first));
    repository.upsertJob(second, fingerprintJob(second));
    repository.upsertJob(first, fingerprintJob(first));

    expect(repository.listJobs()).toHaveLength(2);
    expect(repository.listJobs().map((row) => row.bossJobId)).toEqual([
      'boss-job-1',
      'boss-job-2',
    ]);
  });

  it.each(['SUCCESS', 'PARTIAL', 'UNKNOWN'] as const)(
    'permanently blocks a job after a %s delivery result',
    (finalStatus) => {
      const job = makeJob();
      repository.upsertJob(job, fingerprintJob(job));
      repository.createRun(makeRun());

      repository.recordDelivery(makeDelivery(job, finalStatus, finalStatus));

      expect(repository.isPermanentlyBlocked(fingerprintJob(job))).toBe(true);
    },
  );

  it('persists daily counters and refuses duplicate delivery idempotency keys', () => {
    const job = makeJob();
    const delivery = makeDelivery(job, 'SUCCESS', 'success');
    repository.upsertJob(job, fingerprintJob(job));
    repository.createRun(makeRun());

    repository.recordDelivery(delivery);

    expect(repository.getRun('run-2026-07-15')).toMatchObject({ successCount: 1 });
    expect(() => repository.recordDelivery({ ...delivery, id: 'delivery-copy' })).toThrow(
      /idempotency/i,
    );
    expect(repository.getRun('run-2026-07-15')).toMatchObject({ successCount: 1 });
  });

  it('durably checkpoints PENDING before completing an external delivery', () => {
    const job = makeJob();
    const pending = makeDelivery(job, 'PENDING', 'checkpoint');
    repository.upsertJob(job, fingerprintJob(job));
    repository.createRun(makeRun());

    repository.beginDelivery(pending, new Date('2026-07-15T08:10:00.000+08:00'));

    expect(repository.getDelivery(pending.id).finalStatus).toBe('PENDING');
    expect(repository.getRun('run-2026-07-15')).toMatchObject({
      currentTaskId: pending.id,
      nextAttemptAt: '2026-07-15T00:10:00.000Z',
    });

    repository.completeDelivery({
      ...pending,
      greetingStatus: 'SENT',
      resumeStatus: 'SENT',
      finalStatus: 'SUCCESS',
      completedAt: now,
    });

    expect(repository.getDelivery(pending.id).finalStatus).toBe('SUCCESS');
    expect(repository.getRun('run-2026-07-15')).toMatchObject({
      successCount: 1,
      currentTaskId: null,
    });
  });

  it('isolates eligible queues by the reviewed run instead of loading global decisions', () => {
    const first = makeJob();
    const second = makeJob({
      bossJobId: 'boss-job-2',
      url: 'https://www.zhipin.com/job_detail/boss-job-2.html',
      scanOrder: 1,
    });
    const secondRun = makeRun({ id: 'run-2026-07-16', date: '2026-07-16' });
    repository.createRun(makeRun());
    repository.createRun(secondRun);
    repository.upsertJob(first, fingerprintJob(first));
    repository.upsertJob(second, fingerprintJob(second));
    repository.recordDecision(fingerprintJob(first), {
      decision: 'APPLY', score: 91, reason: 'first run', matchedSignals: [],
    });
    repository.recordDecision(fingerprintJob(second), {
      decision: 'APPLY', score: 92, reason: 'second run', matchedSignals: [],
    });

    repository.enqueueEligible('run-2026-07-15', fingerprintJob(first), 91, 0);
    repository.enqueueEligible('run-2026-07-16', fingerprintJob(second), 92, 0);
    repository.updateEligibleQueueOrder('run-2026-07-15', [fingerprintJob(first)]);
    repository.updateEligibleQueueOrder('run-2026-07-16', [fingerprintJob(second)]);

    expect(repository.listEligibleJobs('run-2026-07-15').map((entry) => entry.job.bossJobId))
      .toEqual(['boss-job-1']);
    expect(repository.listEligibleJobs('run-2026-07-16').map((entry) => entry.job.bossJobId))
      .toEqual(['boss-job-2']);

    repository.clearEligibleQueue('run-2026-07-15');
    repository.updateEligibleQueueOrder('run-2026-07-15', []);
    expect(repository.listEligibleJobs('run-2026-07-15')).toEqual([]);
    expect(repository.listEligibleJobs('run-2026-07-16')).toHaveLength(1);
  });

  it('persists the final ranked queue order instead of the original scan order', () => {
    const first = makeJob();
    const second = makeJob({
      bossJobId: 'boss-job-2',
      url: 'https://www.zhipin.com/job_detail/boss-job-2.html',
      scanOrder: 1,
    });
    repository.createRun(makeRun());
    repository.upsertJob(first, fingerprintJob(first));
    repository.upsertJob(second, fingerprintJob(second));
    repository.enqueueEligible('run-2026-07-15', fingerprintJob(first), 90, 0);
    repository.enqueueEligible('run-2026-07-15', fingerprintJob(second), 90, 1);

    expect(() => repository.listEligibleJobs('run-2026-07-15')).toThrow(
      /queue order is unverified.*read-only scan/i,
    );

    repository.updateEligibleQueueOrder('run-2026-07-15', [
      fingerprintJob(second),
      fingerprintJob(first),
    ]);

    expect(database.prepare(`
      SELECT DISTINCT order_verified FROM run_queue WHERE run_id = ?
    `).all('run-2026-07-15')).toEqual([{ order_verified: 1 }]);
    expect(database.prepare(`
      SELECT queue_order_verified FROM runs WHERE id = ?
    `).get('run-2026-07-15')).toEqual({ queue_order_verified: 1 });
    const acceptanceFingerprints = database.prepare(`
      SELECT acceptance_fingerprint FROM run_queue
      WHERE run_id = ? ORDER BY queue_order ASC
    `).all('run-2026-07-15') as Array<{ acceptance_fingerprint: string }>;
    expect(acceptanceFingerprints).toHaveLength(2);
    expect(acceptanceFingerprints.every((row) => /^sha256:[a-f0-9]{64}$/u.test(
      row.acceptance_fingerprint,
    ))).toBe(true);
    expect(JSON.stringify(acceptanceFingerprints)).not.toContain(fingerprintJob(first));
    expect(JSON.stringify(acceptanceFingerprints)).not.toContain(fingerprintJob(second));

    expect(repository.listEligibleJobs('run-2026-07-15').map((entry) => entry.job.bossJobId))
      .toEqual(['boss-job-2', 'boss-job-1']);
  });

  it('verifies an empty queue only after its final ranking transaction completes', () => {
    repository.createRun(makeRun());

    expect(() => repository.listEligibleJobs('run-2026-07-15')).toThrow(
      /queue order is unverified.*read-only scan/i,
    );

    repository.updateEligibleQueueOrder('run-2026-07-15', []);

    expect(repository.listEligibleJobs('run-2026-07-15')).toEqual([]);
    expect(database.prepare(`
      SELECT queue_order_verified FROM runs WHERE id = ?
    `).get('run-2026-07-15')).toEqual({ queue_order_verified: 1 });

    repository.clearEligibleQueue('run-2026-07-15');

    expect(database.prepare(`
      SELECT queue_order_verified FROM runs WHERE id = ?
    `).get('run-2026-07-15')).toEqual({ queue_order_verified: 0 });
    expect(() => repository.listEligibleJobs('run-2026-07-15')).toThrow(
      /queue order is unverified.*read-only scan/i,
    );
  });

  it('rolls back queue ordering and run verification when final ranking is incomplete', () => {
    const first = makeJob();
    const second = makeJob({
      bossJobId: 'boss-job-2',
      url: 'https://www.zhipin.com/job_detail/boss-job-2.html',
      scanOrder: 1,
    });
    repository.createRun(makeRun());
    repository.upsertJob(first, fingerprintJob(first));
    repository.upsertJob(second, fingerprintJob(second));
    repository.enqueueEligible('run-2026-07-15', fingerprintJob(first), 90, 0);
    repository.enqueueEligible('run-2026-07-15', fingerprintJob(second), 90, 1);

    expect(() => repository.updateEligibleQueueOrder('run-2026-07-15', [
      fingerprintJob(second),
      'missing-fingerprint',
    ])).toThrow(/queued job not found/i);

    expect(database.prepare(`
      SELECT queue_order FROM run_queue WHERE run_id = ? ORDER BY job_id
    `).all('run-2026-07-15')).toEqual([{ queue_order: 0 }, { queue_order: 1 }]);
    expect(database.prepare(`
      SELECT queue_order_verified FROM runs WHERE id = ?
    `).get('run-2026-07-15')).toEqual({ queue_order_verified: 0 });
  });

  it('persists privacy-minimal scan events and clears only the selected run', () => {
    repository.createRun(makeRun());
    repository.createRun(makeRun({ id: 'run-2026-07-16', date: '2026-07-16' }));
    const event = {
      scanOrder: 0,
      stableFingerprint: 'boss:private-id-kept-inside-db',
      cityBucket: 'NANJING' as const,
      publishedAt: '2026-07-14T09:00:00.000+08:00',
      dedupeOutcome: 'FIRST_SEEN' as const,
      hardRuleOutcome: 'MODEL' as const,
      rejectionCode: null,
      modelDecision: 'SKIP' as const,
      eligible: false,
    };

    repository.recordScanEvent('run-2026-07-15', event);
    repository.recordScanEvent('run-2026-07-16', { ...event, scanOrder: 1 });

    const columns = database.prepare('PRAGMA table_info(run_scan_events)').all() as Array<{
      name: string;
    }>;
    expect(columns.map((column) => column.name)).toEqual([
      'id',
      'run_id',
      'scan_order',
      'stable_fingerprint',
      'city_bucket',
      'published_at',
      'dedupe_outcome',
      'hard_rule_outcome',
      'rejection_code',
      'model_decision',
      'eligible',
    ]);
    const persisted = database.prepare(`
      SELECT stable_fingerprint, scan_order, city_bucket, dedupe_outcome,
             hard_rule_outcome, rejection_code, model_decision, eligible
      FROM run_scan_events
      WHERE run_id = ?
    `).get('run-2026-07-15') as Record<string, unknown>;
    expect(persisted).toMatchObject({
      scan_order: 0,
      city_bucket: 'NANJING',
      dedupe_outcome: 'FIRST_SEEN',
      hard_rule_outcome: 'MODEL',
      rejection_code: null,
      model_decision: 'SKIP',
      eligible: 0,
    });
    expect(persisted.stable_fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(String(persisted.stable_fingerprint)).not.toContain('private-id');
    expect(String(persisted.stable_fingerprint)).not.toBe(event.stableFingerprint);
    expect(
      database.prepare(`
        SELECT COUNT(DISTINCT stable_fingerprint) AS count
        FROM run_scan_events
      `).get(),
    ).toEqual({ count: 1 });

    repository.clearScanEvents('run-2026-07-15');

    expect(
      database.prepare('SELECT COUNT(*) AS count FROM run_scan_events WHERE run_id = ?')
        .get('run-2026-07-15'),
    ).toEqual({ count: 0 });
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM run_scan_events WHERE run_id = ?')
        .get('run-2026-07-16'),
    ).toEqual({ count: 1 });
  });

  it('rehashes legacy raw scan-event fingerprints during migration', () => {
    repository.createRun(makeRun());
    database.prepare(`
      INSERT INTO run_scan_events (
        run_id, scan_order, stable_fingerprint, city_bucket, published_at,
        dedupe_outcome, hard_rule_outcome, rejection_code, model_decision, eligible
      ) VALUES (?, 0, ?, 'NANJING', ?, 'FIRST_SEEN', 'APPLY', NULL, NULL, 1)
    `).run('run-2026-07-15', 'boss:legacy-private-job-id', now);

    migrate(database);

    const row = database.prepare(`
      SELECT stable_fingerprint FROM run_scan_events WHERE run_id = ?
    `).get('run-2026-07-15') as { stable_fingerprint: string };
    expect(row.stable_fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(row.stable_fingerprint).not.toContain('legacy-private-job-id');
  });

  it('migrates immutable queue report snapshots from legacy job rows', () => {
    const savedJob = makeJob();
    repository.createRun(makeRun());
    repository.upsertJob(savedJob, fingerprintJob(savedJob));
    database.exec('ALTER TABLE runs DROP COLUMN queue_order_verified');
    database.exec(`
      DROP TABLE run_queue;
      CREATE TABLE run_queue (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        score INTEGER NOT NULL,
        queue_order INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, job_id)
      );
    `);
    const jobRow = database.prepare('SELECT id FROM jobs WHERE stable_fingerprint = ?')
      .get(fingerprintJob(savedJob)) as { id: number };
    database.prepare(`
      INSERT INTO run_queue (run_id, job_id, score, queue_order, created_at)
      VALUES (?, ?, 90, 0, ?)
    `).run('run-2026-07-15', jobRow.id, now);

    migrate(database);
    migrate(database);

    expect(database.prepare(`
      SELECT
        city_bucket, published_at, recruiter_activity, order_verified,
        acceptance_fingerprint
      FROM run_queue WHERE run_id = ?
    `).get('run-2026-07-15')).toEqual({
      city_bucket: 'NANJING',
      published_at: savedJob.publishedAt,
      recruiter_activity: 'TODAY',
      order_verified: 0,
      acceptance_fingerprint: null,
    });
    expect(() => repository.listEligibleJobs('run-2026-07-15')).toThrow(
      /queue order is unverified.*read-only scan/i,
    );
    expect(database.prepare(`
      SELECT queue_order_verified FROM runs WHERE id = ?
    `).get('run-2026-07-15')).toEqual({ queue_order_verified: 0 });
  });

  it('recovers a paused run without replaying an uncertain last task', () => {
    const job = makeJob();
    repository.upsertJob(job, fingerprintJob(job));
    repository.createRun(
      makeRun({
        state: 'PAUSED_ERROR',
        currentTaskId: 'task-last',
        nextAttemptAt: '2026-07-15T08:10:00.000+08:00',
      }),
    );
    repository.recordDelivery(makeDelivery(job, 'PENDING', 'pending'));

    const recovered = repository.recoverRun('run-2026-07-15');

    expect(recovered).toMatchObject({
      state: 'PREFLIGHT',
      currentTaskId: null,
      nextAttemptAt: '2026-07-15T08:10:00.000+08:00',
      unknownCount: 1,
    });
    const recoveredDelivery = repository.getDelivery('delivery-pending');
    expect(recoveredDelivery.finalStatus).toBe('UNKNOWN');
    expect(typeof recoveredDelivery.completedAt).toBe('string');
    expect(repository.isPermanentlyBlocked(fingerprintJob(job))).toBe(true);
  });

  it('does not define storage columns for private browser or conversation data', () => {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    const columnNames = tables.flatMap(({ name }) =>
      (database.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map(
        (column) => column.name.toLowerCase(),
      ),
    );

    expect(columnNames).not.toContain('cookie');
    expect(columnNames).not.toContain('token');
    expect(columnNames).not.toContain('chat_body');
    expect(columnNames).not.toContain('chat_messages');
    expect(columnNames).not.toContain('resume_content');
  });

  it('stores and idempotently backfills only hashed job acceptance identities', () => {
    const job = makeJob();
    const fingerprint = fingerprintJob(job);
    repository.upsertJob(job, fingerprint);
    const identity = database.prepare(`
      SELECT acceptance_fingerprint FROM job_acceptance_identities
    `).get() as { acceptance_fingerprint: string };
    expect(identity.acceptance_fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(identity.acceptance_fingerprint).not.toContain(fingerprint);
    database.prepare('DELETE FROM job_acceptance_identities').run();
    migrate(database);
    migrate(database);
    expect(database.prepare(`SELECT COUNT(*) AS count FROM job_acceptance_identities`).get())
      .toEqual({ count: 1 });
  });
});

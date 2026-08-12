import type Database from 'better-sqlite3';

import {
  defaultSettings,
  bucketCity,
  DeliveryRecordSchema,
  JobCandidateSchema,
  RunRecordSchema,
  SettingsSchema,
  type DeliveryRecord,
  type JobCandidate,
  type ModelDecision,
  type RunState,
  type StageLimit,
  type RunRecord,
  type RunScanEvent,
  type Settings,
} from '@boss-auto/shared';

import { migrate } from './migrations.js';
import { hashAcceptanceFingerprint } from './privacy.js';

type RunRow = {
  id: string;
  run_date: string;
  state: string;
  stage_limit: number;
  success_count: number;
  partial_count: number;
  skipped_count: number;
  failed_count: number;
  unknown_count: number;
  current_task_id: string | null;
  next_attempt_at: string | null;
};

type JobRow = {
  boss_job_id: string | null;
  url: string;
  title: string;
  company: string;
  city: string;
  district: string;
  description: string;
  company_description: string;
  published_at: string;
  recruiter_activity: string;
  communication_state: string;
  scan_order: number;
};

type DeliveryRow = {
  id: string;
  run_id: string;
  boss_job_id: string;
  idempotency_key: string;
  greeting_status: string;
  resume_status: string;
  final_status: string;
  started_at: string;
  completed_at: string | null;
  failure_code: string | null;
  error_summary: string | null;
};

type EligibleJobRow = JobRow & {
  stable_fingerprint: string;
  score: number;
};

export type EligibleJob = {
  job: JobCandidate;
  fingerprint: string;
  score: number;
};

function mapRun(row: RunRow): RunRecord {
  return RunRecordSchema.parse({
    id: row.id,
    date: row.run_date,
    state: row.state,
    stageLimit: row.stage_limit,
    successCount: row.success_count,
    partialCount: row.partial_count,
    skippedCount: row.skipped_count,
    failedCount: row.failed_count,
    unknownCount: row.unknown_count,
    currentTaskId: row.current_task_id,
    nextAttemptAt: row.next_attempt_at,
  });
}

function mapJob(row: JobRow): JobCandidate {
  return JobCandidateSchema.parse({
    bossJobId: row.boss_job_id,
    url: row.url,
    title: row.title,
    company: row.company,
    city: row.city,
    district: row.district,
    description: row.description,
    companyDescription: row.company_description,
    publishedAt: row.published_at,
    recruiterActivity: row.recruiter_activity,
    communicationState: row.communication_state,
    scanOrder: row.scan_order,
  });
}

function mapDelivery(row: DeliveryRow): DeliveryRecord {
  return DeliveryRecordSchema.parse({
    id: row.id,
    runId: row.run_id,
    bossJobId: row.boss_job_id,
    idempotencyKey: row.idempotency_key,
    greetingStatus: row.greeting_status,
    resumeStatus: row.resume_status,
    finalStatus: row.final_status,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    failureCode: row.failure_code,
    errorSummary: row.error_summary,
  });
}

export class Repository {
  public constructor(private readonly database: Database.Database) {}

  public initialize(): void {
    migrate(this.database);
    this.database
      .prepare('INSERT OR IGNORE INTO settings (id, value_json) VALUES (1, ?)')
      .run(JSON.stringify(defaultSettings));
  }

  public getSettings(): Settings {
    const row = this.database.prepare('SELECT value_json FROM settings WHERE id = 1').get() as
      | { value_json: string }
      | undefined;

    if (row === undefined) {
      throw new Error('settings row is missing');
    }

    return SettingsSchema.parse(JSON.parse(row.value_json));
  }

  public upsertJob(jobInput: JobCandidate, stableFingerprint: string): void {
    const job = JobCandidateSchema.parse(jobInput);
    const upsert = this.database.transaction(() => {
      this.database
        .prepare(`
          INSERT INTO jobs (
            stable_fingerprint, boss_job_id, url, title, company, city, district,
            description, company_description, published_at, recruiter_activity,
            communication_state, scan_order
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(stable_fingerprint) DO UPDATE SET
            boss_job_id = excluded.boss_job_id,
            url = excluded.url,
            title = excluded.title,
            company = excluded.company,
            city = excluded.city,
            district = excluded.district,
            description = excluded.description,
            company_description = excluded.company_description,
            published_at = excluded.published_at,
            recruiter_activity = excluded.recruiter_activity,
            communication_state = excluded.communication_state,
            scan_order = excluded.scan_order
        `)
        .run(
          stableFingerprint,
          job.bossJobId,
          job.url,
          job.title,
          job.company,
          job.city,
          job.district,
          job.description,
          job.companyDescription,
          job.publishedAt,
          job.recruiterActivity,
          job.communicationState,
          job.scanOrder,
        );
      const persisted = this.database.prepare(`
        SELECT id FROM jobs WHERE stable_fingerprint = ?
      `).get(stableFingerprint) as { id: number };
      this.database.prepare(`
        INSERT INTO job_acceptance_identities (job_id, acceptance_fingerprint)
        VALUES (?, ?)
        ON CONFLICT(job_id) DO UPDATE SET
          acceptance_fingerprint = excluded.acceptance_fingerprint
      `).run(persisted.id, hashAcceptanceFingerprint(stableFingerprint));
    });
    upsert();
  }

  public listJobs(): JobCandidate[] {
    const rows = this.database
      .prepare('SELECT * FROM jobs ORDER BY scan_order ASC, id ASC')
      .all() as JobRow[];
    return rows.map(mapJob);
  }

  public recordDecision(stableFingerprint: string, decision: ModelDecision): void {
    const job = this.database
      .prepare('SELECT id FROM jobs WHERE stable_fingerprint = ?')
      .get(stableFingerprint) as { id: number } | undefined;
    if (job === undefined) {
      throw new Error(`job not found for decision: ${stableFingerprint}`);
    }
    this.database
      .prepare(`
        INSERT INTO decisions (
          job_id, decision, score, reason, matched_signals_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        job.id,
        decision.decision,
        decision.score,
        decision.reason,
        JSON.stringify(decision.matchedSignals),
        new Date().toISOString(),
      );
  }

  public enqueueEligible(
    runId: string,
    stableFingerprint: string,
    score: number,
    queueOrder: number,
  ): void {
    const job = this.database
      .prepare(`
        SELECT id, city, district, published_at, recruiter_activity
        FROM jobs WHERE stable_fingerprint = ?
      `)
      .get(stableFingerprint) as
        | {
            id: number;
            city: string;
            district: string;
            published_at: string;
            recruiter_activity: JobCandidate['recruiterActivity'];
          }
        | undefined;
    if (job === undefined) {
      throw new Error(`job not found for run queue: ${stableFingerprint}`);
    }
    const persist = this.database.transaction(() => {
      this.database.prepare(`
        INSERT INTO run_queue (
          run_id, job_id, score, queue_order, order_verified, city_bucket, published_at,
          recruiter_activity, acceptance_fingerprint, created_at
        ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, job_id) DO UPDATE SET
          score = excluded.score,
          queue_order = excluded.queue_order,
          order_verified = 0,
          city_bucket = excluded.city_bucket,
          published_at = excluded.published_at,
          recruiter_activity = excluded.recruiter_activity,
          acceptance_fingerprint = excluded.acceptance_fingerprint,
          created_at = excluded.created_at
      `).run(
        runId,
        job.id,
        score,
        queueOrder,
        bucketCity(job),
        job.published_at,
        job.recruiter_activity,
        hashAcceptanceFingerprint(stableFingerprint),
        new Date().toISOString(),
      );
      const result = this.database.prepare(`
        UPDATE runs SET queue_order_verified = 0 WHERE id = ?
      `).run(runId);
      if (result.changes !== 1) {
        throw new Error(`run not found for queue update: ${runId}`);
      }
    });
    persist();
  }

  public clearEligibleQueue(runId: string): void {
    const clear = this.database.transaction(() => {
      this.database.prepare('DELETE FROM run_queue WHERE run_id = ?').run(runId);
      const result = this.database.prepare(`
        UPDATE runs SET queue_order_verified = 0 WHERE id = ?
      `).run(runId);
      if (result.changes !== 1) {
        throw new Error(`run not found for queue reset: ${runId}`);
      }
    });
    clear();
  }

  public updateEligibleQueueOrder(
    runId: string,
    orderedStableFingerprints: readonly string[],
  ): void {
    const transaction = this.database.transaction(() => {
      const queued = this.database.prepare(`
        SELECT COUNT(*) AS count FROM run_queue WHERE run_id = ?
      `).get(runId) as { count: number };
      if (
        queued.count !== orderedStableFingerprints.length ||
        new Set(orderedStableFingerprints).size !== orderedStableFingerprints.length
      ) {
        throw new Error('final queue order must contain every queued job exactly once');
      }
      const update = this.database.prepare(`
        UPDATE run_queue
        SET queue_order = ?
        WHERE run_id = ?
          AND job_id = (SELECT id FROM jobs WHERE stable_fingerprint = ?)
      `);
      for (const [queueOrder, stableFingerprint] of orderedStableFingerprints.entries()) {
        const result = update.run(queueOrder, runId, stableFingerprint);
        if (result.changes !== 1) {
          throw new Error(`queued job not found for final order: ${stableFingerprint}`);
        }
      }
      this.database.prepare(`
        UPDATE run_queue SET order_verified = 1 WHERE run_id = ?
      `).run(runId);
      const verification = this.database.prepare(`
        UPDATE runs SET queue_order_verified = 1 WHERE id = ?
      `).run(runId);
      if (verification.changes !== 1) {
        throw new Error(`run not found for final queue order: ${runId}`);
      }
    });
    transaction();
  }

  public clearScanEvents(runId: string): void {
    this.database.prepare('DELETE FROM run_scan_events WHERE run_id = ?').run(runId);
  }

  public recordScanEvent(runId: string, event: RunScanEvent): void {
    this.database.prepare(`
      INSERT INTO run_scan_events (
        run_id, scan_order, stable_fingerprint, city_bucket, published_at,
        dedupe_outcome, hard_rule_outcome, rejection_code, model_decision, eligible
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId,
      event.scanOrder,
      hashAcceptanceFingerprint(event.stableFingerprint),
      event.cityBucket,
      event.publishedAt,
      event.dedupeOutcome,
      event.hardRuleOutcome,
      event.rejectionCode,
      event.modelDecision,
      event.eligible ? 1 : 0,
    );
  }

  public listEligibleJobs(runId: string): EligibleJob[] {
    const run = this.database.prepare(`
      SELECT queue_order_verified FROM runs WHERE id = ?
    `).get(runId) as { queue_order_verified: 0 | 1 } | undefined;
    if (run === undefined) {
      throw new Error(`run not found: ${runId}`);
    }
    if (run.queue_order_verified !== 1) {
      throw new Error(
        'queue order is unverified; rerun the read-only scan before restore or delivery',
      );
    }
    const rows = this.database
      .prepare(`
        SELECT jobs.*, run_queue.score
        FROM jobs
        JOIN run_queue ON run_queue.job_id = jobs.id
        WHERE run_queue.run_id = ?
        ORDER BY run_queue.queue_order ASC, jobs.id ASC
      `)
      .all(runId) as EligibleJobRow[];
    return rows.map((row) => ({
      job: mapJob(row),
      fingerprint: row.stable_fingerprint,
      score: row.score,
    }));
  }

  public health(): boolean {
    const row = this.database.pragma('quick_check', { simple: true });
    return row === 'ok';
  }

  public createRun(runInput: RunRecord): void {
    const run = RunRecordSchema.parse(runInput);
    this.database
      .prepare(`
        INSERT INTO runs (
          id, run_date, state, stage_limit, success_count, partial_count,
          skipped_count, failed_count, unknown_count, current_task_id, next_attempt_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        run.id,
        run.date,
        run.state,
        run.stageLimit,
        run.successCount,
        run.partialCount,
        run.skippedCount,
        run.failedCount,
        run.unknownCount,
        run.currentTaskId,
        run.nextAttemptAt,
      );
  }

  public getRun(runId: string): RunRecord {
    const row = this.database.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as
      | RunRow
      | undefined;
    if (row === undefined) {
      throw new Error(`run not found: ${runId}`);
    }
    return mapRun(row);
  }

  public recordDelivery(deliveryInput: DeliveryRecord): void {
    const delivery = DeliveryRecordSchema.parse(deliveryInput);
    const transaction = this.database.transaction(() => {
      const duplicate = this.database
        .prepare('SELECT 1 FROM deliveries WHERE idempotency_key = ?')
        .get(delivery.idempotencyKey);
      if (duplicate !== undefined) {
        throw new Error(`delivery idempotency key already exists: ${delivery.idempotencyKey}`);
      }

      const job = this.database
        .prepare('SELECT id FROM jobs WHERE boss_job_id = ?')
        .get(delivery.bossJobId) as { id: number } | undefined;
      if (job === undefined) {
        throw new Error(`job not found: ${delivery.bossJobId}`);
      }

      this.database
        .prepare(`
          INSERT INTO deliveries (
            id, run_id, job_id, idempotency_key, greeting_status, resume_status,
            final_status, started_at, completed_at, failure_code, error_summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          delivery.id,
          delivery.runId,
          job.id,
          delivery.idempotencyKey,
          delivery.greetingStatus,
          delivery.resumeStatus,
          delivery.finalStatus,
          delivery.startedAt,
          delivery.completedAt,
          delivery.failureCode,
          delivery.errorSummary,
        );

      let counterColumn: string | undefined;
      switch (delivery.finalStatus) {
        case 'SUCCESS':
          counterColumn = 'success_count';
          break;
        case 'PARTIAL':
          counterColumn = 'partial_count';
          break;
        case 'FAILED':
          counterColumn = 'failed_count';
          break;
        case 'SKIPPED':
          counterColumn = 'skipped_count';
          break;
        case 'UNKNOWN':
          counterColumn = 'unknown_count';
          break;
        case 'PENDING':
          counterColumn = undefined;
          break;
      }

      if (counterColumn !== undefined) {
        this.database
          .prepare(`UPDATE runs SET ${counterColumn} = ${counterColumn} + 1 WHERE id = ?`)
          .run(delivery.runId);
      }
    });

    transaction();
  }

  public beginDelivery(deliveryInput: DeliveryRecord, nextAttemptAt: Date): void {
    const delivery = DeliveryRecordSchema.parse(deliveryInput);
    if (delivery.finalStatus !== 'PENDING' || delivery.completedAt !== null) {
      throw new Error('delivery checkpoint must be PENDING and incomplete');
    }
    const transaction = this.database.transaction(() => {
      const duplicate = this.database
        .prepare('SELECT 1 FROM deliveries WHERE idempotency_key = ?')
        .get(delivery.idempotencyKey);
      if (duplicate !== undefined) {
        throw new Error(`delivery idempotency key already exists: ${delivery.idempotencyKey}`);
      }
      const job = this.database
        .prepare('SELECT id FROM jobs WHERE boss_job_id = ?')
        .get(delivery.bossJobId) as { id: number } | undefined;
      if (job === undefined) {
        throw new Error(`job not found: ${delivery.bossJobId}`);
      }
      this.database
        .prepare(`
          INSERT INTO deliveries (
            id, run_id, job_id, idempotency_key, greeting_status, resume_status,
            final_status, started_at, completed_at, failure_code, error_summary
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          delivery.id,
          delivery.runId,
          job.id,
          delivery.idempotencyKey,
          delivery.greetingStatus,
          delivery.resumeStatus,
          delivery.finalStatus,
          delivery.startedAt,
          null,
          delivery.failureCode,
          delivery.errorSummary,
        );
      const updated = this.database
        .prepare(`
          UPDATE runs
          SET state = 'RUNNING', current_task_id = ?, next_attempt_at = ?
          WHERE id = ?
        `)
        .run(delivery.id, nextAttemptAt.toISOString(), delivery.runId);
      if (updated.changes !== 1) {
        throw new Error(`run not found: ${delivery.runId}`);
      }
    });
    transaction();
  }

  public completeDelivery(deliveryInput: DeliveryRecord): void {
    const delivery = DeliveryRecordSchema.parse(deliveryInput);
    const finalStatus = delivery.finalStatus;
    if (finalStatus === 'PENDING' || delivery.completedAt === null) {
      throw new Error('completed delivery must have a final outcome and completion time');
    }
    const counterColumns: Record<Exclude<DeliveryRecord['finalStatus'], 'PENDING'>, string> = {
      SUCCESS: 'success_count',
      PARTIAL: 'partial_count',
      FAILED: 'failed_count',
      UNKNOWN: 'unknown_count',
      SKIPPED: 'skipped_count',
    };
    const transaction = this.database.transaction(() => {
      const result = this.database
        .prepare(`
          UPDATE deliveries
          SET greeting_status = ?, resume_status = ?, final_status = ?, completed_at = ?,
              failure_code = ?, error_summary = ?
          WHERE id = ? AND run_id = ? AND idempotency_key = ? AND final_status = 'PENDING'
        `)
        .run(
          delivery.greetingStatus,
          delivery.resumeStatus,
          delivery.finalStatus,
          delivery.completedAt,
          delivery.failureCode,
          delivery.errorSummary,
          delivery.id,
          delivery.runId,
          delivery.idempotencyKey,
        );
      if (result.changes !== 1) {
        throw new Error(`pending delivery not found: ${delivery.id}`);
      }
      const counterColumn = counterColumns[finalStatus];
      const updated = this.database
        .prepare(`
          UPDATE runs
          SET ${counterColumn} = ${counterColumn} + 1, current_task_id = NULL
          WHERE id = ?
        `)
        .run(delivery.runId);
      if (updated.changes !== 1) {
        throw new Error(`run not found: ${delivery.runId}`);
      }
    });
    transaction();
  }

  public saveRunSnapshot(
    runId: string,
    snapshot: {
      state: RunState;
      stageLimit: StageLimit;
      successCount: number;
      partialCount: number;
      skippedCount: number;
      failedCount: number;
      unknownCount: number;
      currentTaskId: string | null;
      nextAttemptAt: Date | null;
    },
  ): void {
    const result = this.database
      .prepare(`
        UPDATE runs
        SET state = ?, stage_limit = ?, success_count = ?, partial_count = ?,
            skipped_count = ?, failed_count = ?, unknown_count = ?, current_task_id = ?, next_attempt_at = ?
        WHERE id = ?
      `)
      .run(
        snapshot.state,
        snapshot.stageLimit,
        snapshot.successCount,
        snapshot.partialCount,
        snapshot.skippedCount,
        snapshot.failedCount,
        snapshot.unknownCount,
        snapshot.currentTaskId,
        snapshot.nextAttemptAt?.toISOString() ?? null,
        runId,
      );
    if (result.changes !== 1) {
      throw new Error(`run not found: ${runId}`);
    }
  }

  public getDelivery(deliveryId: string): DeliveryRecord {
    const row = this.database
      .prepare(`
        SELECT
          deliveries.id,
          deliveries.run_id,
          jobs.boss_job_id,
          deliveries.idempotency_key,
          deliveries.greeting_status,
          deliveries.resume_status,
          deliveries.final_status,
          deliveries.started_at,
          deliveries.completed_at,
          deliveries.failure_code,
          deliveries.error_summary
        FROM deliveries
        JOIN jobs ON jobs.id = deliveries.job_id
        WHERE deliveries.id = ?
      `)
      .get(deliveryId) as DeliveryRow | undefined;
    if (row === undefined) {
      throw new Error(`delivery not found: ${deliveryId}`);
    }
    return mapDelivery(row);
  }

  public isPermanentlyBlocked(stableFingerprint: string): boolean {
    const row = this.database
      .prepare(`
        SELECT 1
        FROM deliveries
        JOIN jobs ON jobs.id = deliveries.job_id
        WHERE jobs.stable_fingerprint = ?
          AND deliveries.final_status IN ('SUCCESS', 'PARTIAL', 'UNKNOWN')
        LIMIT 1
      `)
      .get(stableFingerprint);
    return row !== undefined;
  }

  public recoverRun(runId: string): RunRecord {
    const transaction = this.database.transaction(() => {
      const completedAt = new Date().toISOString();
      const pending = this.database
        .prepare(`
          UPDATE deliveries
          SET final_status = 'UNKNOWN', completed_at = ?
          WHERE run_id = ? AND final_status = 'PENDING'
        `)
        .run(completedAt, runId);
      const result = this.database
        .prepare(`
          UPDATE runs
          SET state = 'PREFLIGHT', current_task_id = NULL,
              unknown_count = unknown_count + ?
          WHERE id = ?
        `)
        .run(pending.changes, runId);
      if (result.changes !== 1) {
        throw new Error(`run not found: ${runId}`);
      }
    });

    transaction();
    return this.getRun(runId);
  }
}

import type Database from 'better-sqlite3';

import { bucketCity } from '@boss-auto/shared';

import { hashAcceptanceFingerprint } from './privacy.js';

export function migrate(database: Database.Database): void {
  database.pragma('foreign_keys = ON');

  database.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      value_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      run_date TEXT NOT NULL,
      state TEXT NOT NULL,
      stage_limit INTEGER NOT NULL,
      success_count INTEGER NOT NULL DEFAULT 0,
      partial_count INTEGER NOT NULL DEFAULT 0,
      skipped_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      unknown_count INTEGER NOT NULL DEFAULT 0,
      queue_order_verified INTEGER NOT NULL DEFAULT 0
        CHECK (queue_order_verified IN (0, 1)),
      current_task_id TEXT,
      next_attempt_at TEXT
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stable_fingerprint TEXT NOT NULL UNIQUE,
      boss_job_id TEXT UNIQUE,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      company TEXT NOT NULL,
      city TEXT NOT NULL,
      district TEXT NOT NULL,
      description TEXT NOT NULL,
      company_description TEXT NOT NULL,
      published_at TEXT NOT NULL,
      recruiter_activity TEXT NOT NULL,
      communication_state TEXT NOT NULL,
      scan_order INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      decision TEXT NOT NULL,
      score INTEGER NOT NULL,
      reason TEXT NOT NULL,
      matched_signals_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS run_queue (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      score INTEGER NOT NULL,
      queue_order INTEGER NOT NULL,
      order_verified INTEGER NOT NULL DEFAULT 0
        CHECK (order_verified IN (0, 1)),
      city_bucket TEXT NOT NULL
        CHECK (city_bucket IN ('NANJING', 'JURONG', 'ZHENJIANG_OTHER')),
      published_at TEXT NOT NULL,
      recruiter_activity TEXT NOT NULL
        CHECK (recruiter_activity IN ('NOW', 'TODAY', 'WEEK', 'OTHER', 'UNKNOWN')),
      acceptance_fingerprint TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, job_id)
    );

    CREATE TABLE IF NOT EXISTS run_scan_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      scan_order INTEGER NOT NULL,
      stable_fingerprint TEXT NOT NULL,
      city_bucket TEXT NOT NULL
        CHECK (city_bucket IN ('NANJING', 'JURONG', 'ZHENJIANG_OTHER')),
      published_at TEXT NOT NULL,
      dedupe_outcome TEXT NOT NULL
        CHECK (dedupe_outcome IN ('FIRST_SEEN', 'DUPLICATE_IN_SCAN', 'PERMANENTLY_BLOCKED')),
      hard_rule_outcome TEXT NOT NULL
        CHECK (hard_rule_outcome IN ('APPLY', 'MODEL', 'REJECT', 'NOT_EVALUATED')),
      rejection_code TEXT
        CHECK (rejection_code IS NULL OR rejection_code IN (
          'ALREADY_CONTACTED', 'EXCLUDED_ROLE', 'OUTSIDE_LOCATION', 'STALE_JOB', 'INVALID_DATE'
        )),
      model_decision TEXT
        CHECK (model_decision IS NULL OR model_decision IN ('APPLY', 'SKIP')),
      eligible INTEGER NOT NULL CHECK (eligible IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS job_acceptance_identities (
      job_id INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      acceptance_fingerprint TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE RESTRICT,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
      idempotency_key TEXT NOT NULL UNIQUE,
      greeting_status TEXT NOT NULL,
      resume_status TEXT NOT NULL,
      final_status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      failure_code TEXT,
      error_summary TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_deliveries_job_status
      ON deliveries(job_id, final_status);
    CREATE INDEX IF NOT EXISTS idx_runs_date
      ON runs(run_date);
    CREATE INDEX IF NOT EXISTS idx_run_queue_order
      ON run_queue(run_id, queue_order);
    CREATE INDEX IF NOT EXISTS idx_run_scan_events_order
      ON run_scan_events(run_id, scan_order, id);
  `);

  const runColumns = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  if (!runColumns.some((column) => column.name === 'unknown_count')) {
    database.exec('ALTER TABLE runs ADD COLUMN unknown_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!runColumns.some((column) => column.name === 'queue_order_verified')) {
    database.exec(`
      ALTER TABLE runs ADD COLUMN queue_order_verified INTEGER NOT NULL DEFAULT 0
        CHECK (queue_order_verified IN (0, 1))
    `);
  }

  const queueColumns = database.prepare('PRAGMA table_info(run_queue)').all() as Array<{
    name: string;
  }>;
  if (!queueColumns.some((column) => column.name === 'city_bucket')) {
    database.exec('ALTER TABLE run_queue ADD COLUMN city_bucket TEXT');
  }
  if (!queueColumns.some((column) => column.name === 'published_at')) {
    database.exec('ALTER TABLE run_queue ADD COLUMN published_at TEXT');
  }
  if (!queueColumns.some((column) => column.name === 'recruiter_activity')) {
    database.exec('ALTER TABLE run_queue ADD COLUMN recruiter_activity TEXT');
  }
  if (!queueColumns.some((column) => column.name === 'order_verified')) {
    database.exec(`
      ALTER TABLE run_queue ADD COLUMN order_verified INTEGER NOT NULL DEFAULT 0
        CHECK (order_verified IN (0, 1))
    `);
  }
  if (!queueColumns.some((column) => column.name === 'acceptance_fingerprint')) {
    database.exec('ALTER TABLE run_queue ADD COLUMN acceptance_fingerprint TEXT');
  }

  const legacyQueueRows = database.prepare(`
    SELECT
      run_queue.run_id, run_queue.job_id, jobs.city, jobs.district,
      jobs.published_at, jobs.recruiter_activity
    FROM run_queue
    JOIN jobs ON jobs.id = run_queue.job_id
    WHERE run_queue.city_bucket IS NULL
       OR run_queue.published_at IS NULL
       OR run_queue.recruiter_activity IS NULL
  `).all() as Array<{
    run_id: string;
    job_id: number;
    city: string;
    district: string;
    published_at: string;
    recruiter_activity: 'NOW' | 'TODAY' | 'WEEK' | 'OTHER' | 'UNKNOWN';
  }>;
  const backfillQueueSnapshots = database.transaction(() => {
    const update = database.prepare(`
      UPDATE run_queue
      SET city_bucket = ?, published_at = ?, recruiter_activity = ?
      WHERE run_id = ? AND job_id = ?
    `);
    for (const row of legacyQueueRows) {
      update.run(
        bucketCity(row),
        row.published_at,
        row.recruiter_activity,
        row.run_id,
        row.job_id,
      );
    }
  });
  backfillQueueSnapshots();

  const legacyScanEvents = database.prepare(`
    SELECT id, stable_fingerprint
    FROM run_scan_events
  `).all() as Array<{ id: number; stable_fingerprint: string }>;
  const rehashScanEvents = database.transaction(() => {
    const update = database.prepare(`
      UPDATE run_scan_events SET stable_fingerprint = ? WHERE id = ?
    `);
    for (const event of legacyScanEvents) {
      const hashed = hashAcceptanceFingerprint(event.stable_fingerprint);
      if (hashed !== event.stable_fingerprint) {
        update.run(hashed, event.id);
      }
    }
  });
  rehashScanEvents();

  const jobsMissingIdentity = database.prepare(`
    SELECT jobs.id, jobs.stable_fingerprint
    FROM jobs
    LEFT JOIN job_acceptance_identities ON job_acceptance_identities.job_id = jobs.id
    WHERE job_acceptance_identities.job_id IS NULL
  `).all() as Array<{ id: number; stable_fingerprint: string }>;
  const backfillIdentities = database.transaction(() => {
    const insert = database.prepare(`
      INSERT INTO job_acceptance_identities (job_id, acceptance_fingerprint)
      VALUES (?, ?)
    `);
    for (const job of jobsMissingIdentity) {
      insert.run(job.id, hashAcceptanceFingerprint(job.stable_fingerprint));
    }
  });
  backfillIdentities();
}

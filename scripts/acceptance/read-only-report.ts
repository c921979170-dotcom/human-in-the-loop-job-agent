import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import {
  type CityBucket,
  type RecruiterActivity,
  type RunState,
} from '@boss-auto/shared';

import { inspectAcceptanceSource } from './source-evidence.js';

type ScanEventRow = {
  city_bucket: CityBucket;
  published_at: string;
  dedupe_outcome: 'FIRST_SEEN' | 'DUPLICATE_IN_SCAN' | 'PERMANENTLY_BLOCKED';
  hard_rule_outcome: 'APPLY' | 'MODEL' | 'REJECT' | 'NOT_EVALUATED';
  rejection_code: string | null;
  model_decision: 'APPLY' | 'SKIP' | null;
  eligible: 0 | 1;
};

type RunRow = {
  state: RunState;
  queue_order_verified: 0 | 1;
};

type QueueRow = {
  city_bucket: CityBucket;
  published_at: string;
  recruiter_activity: RecruiterActivity;
  score: number;
  queue_order: number;
};

type ReportOptions = {
  databasePath: string;
  runId: string;
  asOf?: Date;
};

export type WriteReportOptions = ReportOptions & {
  outputPath: string;
  force?: boolean;
};

type ReportIo = {
  log: (message: string) => void;
};

type ReportDependencies = {
  now: () => Date;
  quickCheck: (database: Database.Database) => unknown;
};

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const acceptanceDirectory = resolve(projectRoot, 'artifacts/acceptance');
const preflightProvenStates = new Set<RunState>(['REVIEW_READY', 'RUNNING', 'COMPLETED']);

function scoreBand(score: number): 'HIGH' | 'MEDIUM' | 'LOW' {
  if (score >= 80) {
    return 'HIGH';
  }
  if (score >= 60) {
    return 'MEDIUM';
  }
  return 'LOW';
}

function freshnessBand(
  publishedAt: string,
  asOf: Date,
): '0_1_DAYS' | '2_3_DAYS' | '4_7_DAYS' | 'CURRENT_SEARCH_UNDATED' | 'STALE_OR_INVALID' {
  if (publishedAt === '') {
    return 'CURRENT_SEARCH_UNDATED';
  }
  const timestamp = new Date(publishedAt).getTime();
  const ageDays = (asOf.getTime() - timestamp) / (24 * 60 * 60 * 1_000);
  if (!Number.isFinite(ageDays) || ageDays < 0 || ageDays > 7) {
    return 'STALE_OR_INVALID';
  }
  if (ageDays <= 1) {
    return '0_1_DAYS';
  }
  if (ageDays <= 3) {
    return '2_3_DAYS';
  }
  return '4_7_DAYS';
}

function parseDate(value: Date | undefined): Date {
  const result = value ?? new Date();
  if (Number.isNaN(result.getTime())) {
    throw new Error('as-of must be a valid ISO date-time');
  }
  return result;
}

export function buildReadOnlyReport(
  options: ReportOptions,
  dependencies: Partial<ReportDependencies> = {},
) {
  const databasePath = resolve(options.databasePath);
  const generatedAt = parseDate((dependencies.now ?? (() => new Date()))());
  const asOf = parseDate(options.asOf ?? generatedAt);
  const quickCheck = dependencies.quickCheck ?? ((database: Database.Database) =>
    database.pragma('quick_check', { simple: true }));
  if (options.runId.trim().length === 0) {
    throw new Error('run id must not be empty');
  }

  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const runColumns = database.prepare('PRAGMA table_info(runs)').all() as Array<{
      name: string;
    }>;
    const runOrderVerificationSelection = runColumns.some(
      (column) => column.name === 'queue_order_verified',
    ) ? 'queue_order_verified' : '0 AS queue_order_verified';
    const run = database.prepare(`
      SELECT state, ${runOrderVerificationSelection} FROM runs WHERE id = ?
    `).get(options.runId) as
      | RunRow
      | undefined;
    if (run === undefined) {
      throw new Error(`run not found: ${options.runId}`);
    }

    const events = database.prepare(`
      SELECT
        city_bucket, published_at, dedupe_outcome, hard_rule_outcome,
        rejection_code, model_decision, eligible
      FROM run_scan_events
      WHERE run_id = ?
      ORDER BY scan_order ASC, id ASC
    `).all(options.runId) as ScanEventRow[];
    const queueRows = database.prepare(`
      SELECT
        run_queue.city_bucket, run_queue.published_at, run_queue.recruiter_activity,
        run_queue.score, run_queue.queue_order
      FROM run_queue
      WHERE run_queue.run_id = ?
      ORDER BY run_queue.queue_order ASC, run_queue.job_id ASC
    `).all(options.runId) as QueueRow[];

    const cityBuckets: Record<CityBucket, number> = {
      NANJING: 0,
      JURONG: 0,
      ZHENJIANG_OTHER: 0,
    };
    const hardRules = {
      APPLY: 0,
      MODEL: 0,
      REJECT: 0,
      NOT_EVALUATED: 0,
      rejectionCodes: {} as Record<string, number>,
    };
    const deduplication = {
      FIRST_SEEN: 0,
      DUPLICATE_IN_SCAN: 0,
      PERMANENTLY_BLOCKED: 0,
    };
    const modelDecisions = { total: 0, APPLY: 0, SKIP: 0, unresolved: 0 };
    let fresh = 0;
    let stale = 0;
    let undatedValidatedCurrentSearch = 0;
    let eligible = 0;
    for (const event of events) {
      cityBuckets[event.city_bucket] += 1;
      hardRules[event.hard_rule_outcome] += 1;
      deduplication[event.dedupe_outcome] += 1;
      eligible += event.eligible;
      if (event.rejection_code !== null) {
        hardRules.rejectionCodes[event.rejection_code] =
          (hardRules.rejectionCodes[event.rejection_code] ?? 0) + 1;
      }
      if (event.hard_rule_outcome === 'MODEL') {
        modelDecisions.total += 1;
        if (event.model_decision === null) {
          modelDecisions.unresolved += 1;
        } else {
          modelDecisions[event.model_decision] += 1;
        }
      }
      if (event.published_at === '') {
        undatedValidatedCurrentSearch += 1;
      } else {
        const publishedAt = new Date(event.published_at);
        const age = asOf.getTime() - publishedAt.getTime();
        if (!Number.isNaN(publishedAt.getTime()) && age >= 0 && age <= 7 * 24 * 60 * 60 * 1_000) {
          fresh += 1;
        } else {
          stale += 1;
        }
      }
    }

    const quickCheckResult = quickCheck(database);
    const sourceInspection = inspectAcceptanceSource(database, options.runId);
    const preflightProven = preflightProvenStates.has(run.state);
    const queueOrderVerified = run.queue_order_verified === 1;

    return {
      schemaVersion: 2,
      generatedAt: generatedAt.toISOString(),
      freshnessEvaluatedAt: asOf.toISOString(),
      run: { reference: 'selected-run', state: run.state },
      scan: {
        scannedTotal: events.length,
        eligible,
        basis: 'run_scan_events',
      },
      cityBuckets,
      freshness: { windowDays: 7, fresh, stale, undatedValidatedCurrentSearch },
      hardRules,
      deduplication,
      modelDecisions,
      queue: queueRows.map((row, index) => ({
        position: index + 1,
        candidate: `candidate-${String(index + 1).padStart(3, '0')}`,
        cityBucket: row.city_bucket,
        recruiterActivity: row.recruiter_activity,
        freshnessBand: freshnessBand(row.published_at, asOf),
        scoreBand: scoreBand(row.score),
      })),
      queueOrderHealth: {
        status: queueOrderVerified ? 'VERIFIED' : 'UNKNOWN',
        evidenceSource: 'runs.queue_order_verified',
        statement: queueOrderVerified
          ? 'Persisted queue order was verified after final ranking.'
          : 'Persisted queue order is unverified; rerun the read-only scan before restore or delivery.',
      },
      adapterHealth: {
        status: preflightProven ? 'PREFLIGHT_PASSED_AT_SCAN_START' : 'UNKNOWN',
        evidenceSource: preflightProven
          ? 'persisted_run_state'
          : 'insufficient_persisted_run_state',
        generatedAt: generatedAt.toISOString(),
        runState: run.state,
        liveProbePerformed: false,
        statement: preflightProven
          ? 'Persisted state proves preflight passed before scanning; current adapter health was not probed.'
          : 'Persisted state cannot prove a completed preflight; current adapter health was not probed.',
      },
      databaseHealth: {
        quickCheck: quickCheckResult === 'ok' ? 'HEALTHY' : 'UNHEALTHY',
      },
      sourceEvidence: sourceInspection.sourceEvidence,
      privacy: {
        sourceTextIncluded: false,
        bossJobIdsIncluded: false,
        browserOrConversationDataRead: false,
      },
    } as const;
  } finally {
    database.close();
  }
}

function validatedOutputPath(outputPath: string): string {
  const resolved = resolve(outputPath);
  if (resolve(dirname(resolved)) !== acceptanceDirectory || extname(resolved) !== '.json') {
    throw new Error('output must be a JSON file directly under artifacts/acceptance');
  }
  if (basename(resolved) === '.gitkeep') {
    throw new Error('output cannot replace artifacts/acceptance/.gitkeep');
  }
  return resolved;
}

export function writeReadOnlyReport(
  options: WriteReportOptions,
  dependencies: Partial<ReportDependencies> = {},
) {
  const outputPath = validatedOutputPath(options.outputPath);
  const report = buildReadOnlyReport(options, dependencies);
  mkdirSync(acceptanceDirectory, { recursive: true });
  if (options.force === true) {
    try {
      unlinkSync(outputPath);
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      ) {
        throw error;
      }
    }
  }
  try {
    writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'EEXIST'
    ) {
      throw new Error(`output already exists: ${outputPath}`, { cause: error });
    }
    throw error;
  }
  return report;
}

function requiredValue(args: readonly string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${option} requires a value`);
  }
  return value;
}

function parseCliArgs(args: readonly string[]): WriteReportOptions {
  let databasePath: string | undefined;
  let runId: string | undefined;
  let outputPath: string | undefined;
  let asOf: Date | undefined;
  let force = false;

  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    switch (option) {
      case '--database':
        databasePath = requiredValue(args, index, option);
        index += 1;
        break;
      case '--run-id':
        runId = requiredValue(args, index, option);
        index += 1;
        break;
      case '--output':
        outputPath = requiredValue(args, index, option);
        index += 1;
        break;
      case '--as-of':
        asOf = new Date(requiredValue(args, index, option));
        index += 1;
        break;
      case '--force':
        force = true;
        break;
      default:
        throw new Error(`unknown option: ${option ?? ''}`);
    }
  }

  if (databasePath === undefined || runId === undefined || outputPath === undefined) {
    throw new Error('required options: --database <path> --run-id <id> --output <path>');
  }
  return {
    databasePath,
    runId,
    outputPath,
    force,
    ...(asOf === undefined ? {} : { asOf }),
  };
}

export function runReadOnlyReportCli(
  args: readonly string[],
  io: ReportIo = { log: (message) => console.log(message) },
  dependencies: Partial<ReportDependencies> = {},
): number {
  const options = parseCliArgs(args);
  const report = writeReadOnlyReport(options, dependencies);
  io.log(`redacted acceptance report written: ${resolve(options.outputPath)}`);
  let failed = false;
  if (report.adapterHealth.status === 'UNKNOWN') {
    io.log('acceptance failed: persisted evidence cannot prove adapter preflight health');
    failed = true;
  }
  if (report.queueOrderHealth.status === 'UNKNOWN') {
    io.log('acceptance failed: queue order is unverified; rerun the read-only scan');
    failed = true;
  }
  if (report.databaseHealth.quickCheck === 'UNHEALTHY') {
    io.log('acceptance failed: database integrity quick_check is unhealthy');
    failed = true;
  }
  if (report.sourceEvidence.status === 'UNKNOWN') {
    io.log('acceptance failed: selected-run source evidence is unbound or exclusion sets differ');
    failed = true;
  }
  return failed ? 1 : 0;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
  try {
    process.exitCode = runReadOnlyReportCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

import {
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { SettingsSchema, type Settings } from '@boss-auto/shared';

import {
  evaluateModelQuality,
  type ModelQualityDocument,
} from './model-quality.js';
import { readVerifiedArtifact } from './artifact-evidence.js';
import { buildReadOnlyReport } from './read-only-report.js';
import { inspectAcceptanceSource } from './source-evidence.js';

type AuditStatus = 'PASS' | 'FAIL';

type RunRow = {
  run_date: string;
  state: string;
  stage_limit: number;
  success_count: number;
  partial_count: number;
  skipped_count: number;
  failed_count: number;
  unknown_count: number;
  next_attempt_at: string | null;
};

type DeliveryRow = {
  job_id: number;
  idempotency_key: string;
  greeting_status: string;
  resume_status: string;
  final_status: string;
  started_at: string;
  completed_at: string | null;
};

type GlobalDeliveryRow = Pick<
  DeliveryRow,
  'job_id' | 'idempotency_key' | 'final_status'
>;

type ReadOnlyReport = ReturnType<typeof buildReadOnlyReport>;

type QueueIdentityRow = {
  job_id: number;
  queue_order: number;
  queue_fingerprint: string | null;
  identity_fingerprint: string | null;
};

type ArtifactEvidence = {
  kind: 'WINDOWS_INSTALLER' | 'EDGE_EXTENSION';
  sha256: string;
};

type ConfirmationEvidence = {
  confirmationReference: string;
  stage: 1 | 3 | 10 | 30;
  confirmedAt: string;
  cumulativeSuccessCountBefore: number;
  targetAttemptSha256: string;
  disclosureMarkers: [
    'COMPANY',
    'POSITION',
    'REAL_BOSS_ACTION',
    'EXISTING_GREETING',
    'UNIQUE_EXISTING_RESUME',
  ];
  userDecision: 'CONFIRMED';
};

type AcceptanceEvidence = {
  verification: {
    verify: {
      completedAt: string;
      result: AuditStatus;
      testFiles: number;
      testCount: number;
    };
    package: {
      completedAt: string;
      result: AuditStatus;
      testCount: number;
    };
    artifacts: ArtifactEvidence[];
  };
  readOnly: {
    confirmedAt: string;
    zeroExternalSideEffects: boolean;
  };
  actionConfirmations: ConfirmationEvidence[];
  safety: {
    existingLoggedInProfileReused: boolean;
    recruiterRepliesRead: boolean;
    captchaBypassUsed: boolean;
    antiDetectionUsed: boolean;
    stoppedOnEveryError: boolean;
    unknownPageGuessClicks: boolean;
    notificationsSilentNoFocus: boolean;
    credentialsStored: boolean;
    manualStartOnly: boolean;
    resumeOrChatDataSentToModel: boolean;
    restartRecoveryVerified: boolean;
  };
  documentation: {
    operationsCovered: boolean;
    platformRiskRecorded: boolean;
  };
};

export type AcceptanceAuditOptions = {
  databasePath: string;
  runId: string;
  readOnlyReportPath: string;
  modelQualityPath: string;
  evidencePath: string;
  installerPath: string;
  extensionPath: string;
};

export type WriteAcceptanceAuditOptions = AcceptanceAuditOptions & {
  outputPath: string;
  force?: boolean;
};

export type AuditDependencies = {
  now: () => Date;
  quickCheck: (database: Database.Database) => unknown;
};

type AuditIo = {
  log: (message: string) => void;
};

type AuditCheck = {
  id: string;
  status: AuditStatus;
  evidenceSummary: string;
};

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const acceptanceDirectory = resolve(projectRoot, 'artifacts/acceptance');
const stageLimits = new Set([1, 3, 10, 30]);
const requiredDisclosureMarkers = [
  'COMPANY',
  'POSITION',
  'REAL_BOSS_ACTION',
  'EXISTING_GREETING',
  'UNIQUE_EXISTING_RESUME',
] as const;
const cityRanks = { NANJING: 0, JURONG: 1, ZHENJIANG_OTHER: 2 } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactRecord(
  value: unknown,
  fields: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${label} must be an object containing only redacted fields`);
  }
  const allowed = new Set(fields);
  const unknown = Object.keys(value).find((field) => !allowed.has(field));
  if (unknown !== undefined) {
    throw new Error(`${label} has unknown field ${unknown}; only redacted fields are allowed`);
  }
  const missing = fields.find((field) => !(field in value));
  if (missing !== undefined) {
    throw new Error(`${label} is missing required field ${missing}`);
  }
  return value;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireIsoDateTime(value: unknown, label: string): string {
  const text = requireString(value, label);
  if (!/^\d{4}-\d{2}-\d{2}T/iu.test(text) || !Number.isFinite(Date.parse(text))) {
    throw new Error(`${label} must be an ISO date-time`);
  }
  return text;
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`${label} must be boolean`);
  }
  return value;
}

function requireInteger(value: unknown, label: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value as number;
}

function requireChoice<T extends string>(
  value: unknown,
  choices: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !choices.includes(value as T)) {
    throw new Error(`${label} has an invalid value`);
  }
  return value as T;
}

function parseReadOnlyReport(value: unknown): ReadOnlyReport {
  const root = exactRecord(value, [
    'schemaVersion',
    'generatedAt',
    'freshnessEvaluatedAt',
    'run',
    'scan',
    'cityBuckets',
    'freshness',
    'hardRules',
    'deduplication',
    'modelDecisions',
    'queue',
    'queueOrderHealth',
    'adapterHealth',
    'databaseHealth',
    'sourceEvidence',
    'privacy',
  ], 'read-only report');
  if (root.schemaVersion !== 2) {
    throw new Error('read-only report schemaVersion must be 2');
  }
  requireIsoDateTime(root.generatedAt, 'read-only report generatedAt');
  requireIsoDateTime(root.freshnessEvaluatedAt, 'read-only report freshnessEvaluatedAt');

  const run = exactRecord(root.run, ['reference', 'state'], 'read-only report run');
  if (run.reference !== 'selected-run') {
    throw new Error('read-only report must use the redacted selected-run reference');
  }
  requireString(run.state, 'read-only report run state');

  const scan = exactRecord(root.scan, ['scannedTotal', 'eligible', 'basis'], 'read-only report scan');
  const scannedTotal = requireInteger(scan.scannedTotal, 'read-only report scannedTotal');
  requireInteger(scan.eligible, 'read-only report eligible');
  if (scan.basis !== 'run_scan_events') {
    throw new Error('read-only report scan basis must be run_scan_events');
  }

  const cityBuckets = exactRecord(
    root.cityBuckets,
    ['NANJING', 'JURONG', 'ZHENJIANG_OTHER'],
    'read-only report city buckets',
  );
  for (const field of ['NANJING', 'JURONG', 'ZHENJIANG_OTHER'] as const) {
    requireInteger(cityBuckets[field], `read-only report city bucket ${field}`);
  }

  const freshness = exactRecord(
    root.freshness,
    ['windowDays', 'fresh', 'stale', 'undatedValidatedCurrentSearch'],
    'read-only report freshness',
  );
  const windowDays = requireInteger(freshness.windowDays, 'read-only report freshness window');
  requireInteger(freshness.fresh, 'read-only report fresh count');
  requireInteger(freshness.stale, 'read-only report stale count');
  requireInteger(
    freshness.undatedValidatedCurrentSearch,
    'read-only report validated undated-current-search count',
  );

  const hardRules = exactRecord(
    root.hardRules,
    ['APPLY', 'MODEL', 'REJECT', 'NOT_EVALUATED', 'rejectionCodes'],
    'read-only report hard rules',
  );
  for (const field of ['APPLY', 'MODEL', 'REJECT', 'NOT_EVALUATED'] as const) {
    requireInteger(hardRules[field], `read-only report hard rule ${field}`);
  }
  const rejectionCodes = hardRules.rejectionCodes;
  if (!isRecord(rejectionCodes)) {
    throw new Error('read-only report rejection codes must be an aggregate object');
  }
  const safeRejectionCodes = new Set([
    'ALREADY_CONTACTED',
    'EXCLUDED_ROLE',
    'OUTSIDE_LOCATION',
    'STALE_JOB',
    'INVALID_DATE',
  ]);
  for (const [code, count] of Object.entries(rejectionCodes)) {
    if (!safeRejectionCodes.has(code)) {
      throw new Error(`read-only report rejection code ${code} is not an allowed aggregate`);
    }
    requireInteger(count, `read-only report rejection code ${code}`);
  }

  const deduplication = exactRecord(
    root.deduplication,
    ['FIRST_SEEN', 'DUPLICATE_IN_SCAN', 'PERMANENTLY_BLOCKED'],
    'read-only report deduplication',
  );
  for (const field of ['FIRST_SEEN', 'DUPLICATE_IN_SCAN', 'PERMANENTLY_BLOCKED'] as const) {
    requireInteger(deduplication[field], `read-only report deduplication ${field}`);
  }

  const modelDecisions = exactRecord(
    root.modelDecisions,
    ['total', 'APPLY', 'SKIP', 'unresolved'],
    'read-only report model decisions',
  );
  for (const field of ['total', 'APPLY', 'SKIP', 'unresolved'] as const) {
    requireInteger(modelDecisions[field], `read-only report model decisions ${field}`);
  }

  if (!Array.isArray(root.queue)) {
    throw new Error('read-only report queue must be an array');
  }
  const queue = root.queue.map((entry, index) => {
    const item = exactRecord(
      entry,
      ['position', 'candidate', 'cityBucket', 'recruiterActivity', 'freshnessBand', 'scoreBand'],
      `read-only report queue item ${index + 1}`,
    );
    const position = requireInteger(item.position, `read-only report queue position ${index + 1}`);
    const candidate = requireString(item.candidate, `read-only report queue candidate ${index + 1}`);
    if (!/^candidate-\d{3,}$/u.test(candidate)) {
      throw new Error('read-only report queue candidates must use redacted ordinal references');
    }
    const cityBucket = requireChoice(
      item.cityBucket,
      ['NANJING', 'JURONG', 'ZHENJIANG_OTHER'] as const,
      `read-only report queue city ${index + 1}`,
    );
    requireChoice(
      item.recruiterActivity,
      ['NOW', 'TODAY', 'WEEK', 'OTHER', 'UNKNOWN'] as const,
      `read-only report queue recruiter activity ${index + 1}`,
    );
    const freshnessBand = requireChoice(
      item.freshnessBand,
      [
        '0_1_DAYS',
        '2_3_DAYS',
        '4_7_DAYS',
        'CURRENT_SEARCH_UNDATED',
        'STALE_OR_INVALID',
      ] as const,
      `read-only report queue freshness ${index + 1}`,
    );
    requireChoice(
      item.scoreBand,
      ['HIGH', 'MEDIUM', 'LOW'] as const,
      `read-only report queue score ${index + 1}`,
    );
    return { position, cityBucket, freshnessBand };
  });

  const queueHealth = exactRecord(
    root.queueOrderHealth,
    ['status', 'evidenceSource', 'statement'],
    'read-only report queue health',
  );
  const queueStatus = requireChoice(
    queueHealth.status,
    ['VERIFIED', 'UNKNOWN'] as const,
    'read-only report queue health status',
  );
  requireString(queueHealth.evidenceSource, 'read-only report queue health source');
  requireString(queueHealth.statement, 'read-only report queue health statement');

  const adapter = exactRecord(
    root.adapterHealth,
    ['status', 'evidenceSource', 'generatedAt', 'runState', 'liveProbePerformed', 'statement'],
    'read-only report adapter health',
  );
  const adapterStatus = requireChoice(
    adapter.status,
    ['PREFLIGHT_PASSED_AT_SCAN_START', 'UNKNOWN'] as const,
    'read-only report adapter health status',
  );
  requireString(adapter.evidenceSource, 'read-only report adapter evidence source');
  requireIsoDateTime(adapter.generatedAt, 'read-only report adapter generatedAt');
  requireString(adapter.runState, 'read-only report adapter run state');
  requireBoolean(adapter.liveProbePerformed, 'read-only report adapter live probe');
  requireString(adapter.statement, 'read-only report adapter statement');

  const database = exactRecord(root.databaseHealth, ['quickCheck'], 'read-only report database health');
  const databaseQuickCheck = requireChoice(
    database.quickCheck,
    ['HEALTHY', 'UNHEALTHY'] as const,
    'read-only report database quick_check',
  );

  const sourceEvidence = exactRecord(root.sourceEvidence, [
    'status',
    'algorithm',
    'canonicalization',
    'sha256',
    'scanEventCount',
    'queueSnapshotCount',
    'eligibleFingerprintCount',
    'excludedFingerprintInQueueCount',
  ], 'read-only report source evidence');
  const sourceStatus = requireChoice(
    sourceEvidence.status,
    ['VERIFIED', 'UNKNOWN'] as const,
    'read-only report source evidence status',
  );
  if (
    sourceEvidence.algorithm !== 'SHA-256' ||
    sourceEvidence.canonicalization !== 'boss-auto-selected-run-source-v1'
  ) {
    throw new Error('read-only report source evidence algorithm is invalid');
  }
  if (
    sourceEvidence.sha256 !== null &&
    (typeof sourceEvidence.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sourceEvidence.sha256))
  ) {
    throw new Error('read-only report source evidence sha256 is invalid');
  }
  if (
    (sourceStatus === 'VERIFIED' && sourceEvidence.sha256 === null) ||
    (sourceStatus === 'UNKNOWN' && sourceEvidence.sha256 !== null)
  ) {
    throw new Error('read-only report source evidence status and sha256 disagree');
  }

  const privacy = exactRecord(
    root.privacy,
    ['sourceTextIncluded', 'bossJobIdsIncluded', 'browserOrConversationDataRead'],
    'read-only report privacy',
  );
  requireInteger(modelDecisions.unresolved, 'read-only report unresolved decisions');
  requireBoolean(privacy.sourceTextIncluded, 'read-only report source-text flag');
  requireBoolean(privacy.bossJobIdsIncluded, 'read-only report job-id flag');
  requireBoolean(privacy.browserOrConversationDataRead, 'read-only report browser/conversation flag');
  for (const field of [
    'scanEventCount', 'queueSnapshotCount', 'eligibleFingerprintCount',
    'excludedFingerprintInQueueCount',
  ] as const) {
    requireInteger(sourceEvidence[field], `read-only report source ${field}`);
  }
  void scannedTotal; void windowDays; void queue; void queueStatus; void adapterStatus;
  void databaseQuickCheck; void sourceStatus;
  return root as unknown as ReadOnlyReport;
}

function parseVerificationCommand(value: unknown, label: string, includeFiles: boolean) {
  const record = exactRecord(
    value,
    includeFiles
      ? ['completedAt', 'result', 'testFiles', 'testCount']
      : ['completedAt', 'result', 'testCount'],
    label,
  );
  return {
    completedAt: requireIsoDateTime(record.completedAt, `${label} completedAt`),
    result: requireChoice(record.result, ['PASS', 'FAIL'] as const, `${label} result`),
    testFiles: includeFiles ? requireInteger(record.testFiles, `${label} testFiles`) : undefined,
    testCount: requireInteger(record.testCount, `${label} testCount`),
  };
}

function parseEvidence(value: unknown): AcceptanceEvidence {
  const root = exactRecord(
    value,
    ['schemaVersion', 'verification', 'readOnly', 'actionConfirmations', 'safety', 'documentation'],
    'acceptance evidence',
  );
  if (root.schemaVersion !== 1) {
    throw new Error('acceptance evidence schemaVersion must be 1');
  }

  const verification = exactRecord(
    root.verification,
    ['verify', 'package', 'artifacts'],
    'acceptance evidence verification',
  );
  const verify = parseVerificationCommand(verification.verify, 'verify evidence', true);
  const packageResult = parseVerificationCommand(verification.package, 'package evidence', false);
  if (!Array.isArray(verification.artifacts)) {
    throw new Error('acceptance evidence artifacts must be an array');
  }
  const artifacts = verification.artifacts.map((entry, index): ArtifactEvidence => {
    const artifact = exactRecord(entry, ['kind', 'sha256'], `artifact evidence ${index + 1}`);
    const kind = requireChoice(
      artifact.kind,
      ['WINDOWS_INSTALLER', 'EDGE_EXTENSION'] as const,
      `artifact evidence ${index + 1} kind`,
    );
    const sha256 = requireString(artifact.sha256, `artifact evidence ${index + 1} sha256`);
    if (!/^[a-f0-9]{64}$/iu.test(sha256)) {
      throw new Error(`artifact evidence ${index + 1} sha256 must be a 64-character digest`);
    }
    return { kind, sha256: sha256.toLowerCase() };
  });

  const readOnly = exactRecord(
    root.readOnly,
    ['confirmedAt', 'zeroExternalSideEffects'],
    'read-only confirmation evidence',
  );

  if (!Array.isArray(root.actionConfirmations)) {
    throw new Error('action confirmation evidence must be an array');
  }
  const actionConfirmations = root.actionConfirmations.map((entry, index): ConfirmationEvidence => {
    const confirmation = exactRecord(
      entry,
      [
        'confirmationReference',
        'stage',
        'confirmedAt',
        'cumulativeSuccessCountBefore',
        'targetAttemptSha256',
        'disclosureMarkers',
        'userDecision',
      ],
      `action confirmation ${index + 1}`,
    );
    const stage = requireInteger(confirmation.stage, `action confirmation ${index + 1} stage`);
    if (!stageLimits.has(stage)) {
      throw new Error(`action confirmation ${index + 1} has an invalid stage`);
    }
    const confirmationReference = requireString(
      confirmation.confirmationReference,
      `action confirmation ${index + 1} reference`,
    );
    if (!/^confirmation-[a-z0-9][a-z0-9_-]{0,47}$/u.test(confirmationReference)) {
      throw new Error(`action confirmation ${index + 1} reference must be anonymous`);
    }
    const targetAttemptSha256 = requireString(
      confirmation.targetAttemptSha256,
      `action confirmation ${index + 1} target hash`,
    );
    if (!/^[a-f0-9]{64}$/u.test(targetAttemptSha256)) {
      throw new Error(`action confirmation ${index + 1} target hash is invalid`);
    }
    const disclosureMarkers = confirmation.disclosureMarkers;
    if (
      !Array.isArray(disclosureMarkers) ||
      disclosureMarkers.length !== requiredDisclosureMarkers.length ||
      !requiredDisclosureMarkers.every(
        (marker, markerIndex) => disclosureMarkers[markerIndex] === marker,
      )
    ) {
      throw new Error(
        `action confirmation ${index + 1} disclosure markers must be exact and complete`,
      );
    }
    if (confirmation.userDecision !== 'CONFIRMED') {
      throw new Error(`action confirmation ${index + 1} userDecision must be CONFIRMED`);
    }
    return {
      confirmationReference,
      stage: stage as ConfirmationEvidence['stage'],
      confirmedAt: requireIsoDateTime(
        confirmation.confirmedAt,
        `action confirmation ${index + 1} confirmedAt`,
      ),
      cumulativeSuccessCountBefore: requireInteger(
        confirmation.cumulativeSuccessCountBefore,
        `action confirmation ${index + 1} cumulative count`,
      ),
      targetAttemptSha256,
      disclosureMarkers: [...requiredDisclosureMarkers],
      userDecision: 'CONFIRMED',
    };
  });
  if (
    new Set(actionConfirmations.map((confirmation) => confirmation.confirmationReference)).size !==
    actionConfirmations.length
  ) {
    throw new Error('action confirmation references must be unique');
  }

  const safety = exactRecord(root.safety, [
    'existingLoggedInProfileReused',
    'recruiterRepliesRead',
    'captchaBypassUsed',
    'antiDetectionUsed',
    'stoppedOnEveryError',
    'unknownPageGuessClicks',
    'notificationsSilentNoFocus',
    'credentialsStored',
    'manualStartOnly',
    'resumeOrChatDataSentToModel',
    'restartRecoveryVerified',
  ], 'safety evidence');
  const documentation = exactRecord(
    root.documentation,
    ['operationsCovered', 'platformRiskRecorded'],
    'documentation evidence',
  );

  return {
    verification: {
      verify: {
        completedAt: verify.completedAt,
        result: verify.result,
        testFiles: verify.testFiles ?? 0,
        testCount: verify.testCount,
      },
      package: {
        completedAt: packageResult.completedAt,
        result: packageResult.result,
        testCount: packageResult.testCount,
      },
      artifacts,
    },
    readOnly: {
      confirmedAt: requireIsoDateTime(readOnly.confirmedAt, 'read-only confirmation time'),
      zeroExternalSideEffects: requireBoolean(
        readOnly.zeroExternalSideEffects,
        'read-only zero-side-effects statement',
      ),
    },
    actionConfirmations,
    safety: {
      existingLoggedInProfileReused: requireBoolean(
        safety.existingLoggedInProfileReused,
        'existing profile evidence',
      ),
      recruiterRepliesRead: requireBoolean(safety.recruiterRepliesRead, 'reply-read evidence'),
      captchaBypassUsed: requireBoolean(safety.captchaBypassUsed, 'captcha evidence'),
      antiDetectionUsed: requireBoolean(safety.antiDetectionUsed, 'anti-detection evidence'),
      stoppedOnEveryError: requireBoolean(safety.stoppedOnEveryError, 'stop-on-error evidence'),
      unknownPageGuessClicks: requireBoolean(
        safety.unknownPageGuessClicks,
        'unknown-page click evidence',
      ),
      notificationsSilentNoFocus: requireBoolean(
        safety.notificationsSilentNoFocus,
        'notification evidence',
      ),
      credentialsStored: requireBoolean(safety.credentialsStored, 'credential evidence'),
      manualStartOnly: requireBoolean(safety.manualStartOnly, 'manual-start evidence'),
      resumeOrChatDataSentToModel: requireBoolean(
        safety.resumeOrChatDataSentToModel,
        'model-data evidence',
      ),
      restartRecoveryVerified: requireBoolean(
        safety.restartRecoveryVerified,
        'restart evidence',
      ),
    },
    documentation: {
      operationsCovered: requireBoolean(
        documentation.operationsCovered,
        'operations documentation evidence',
      ),
      platformRiskRecorded: requireBoolean(
        documentation.platformRiskRecorded,
        'platform-risk documentation evidence',
      ),
    },
  };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), 'utf8')) as unknown;
}

function check(id: string, passed: boolean, evidenceSummary: string): AuditCheck {
  return { id, status: passed ? 'PASS' : 'FAIL', evidenceSummary };
}

function validTimestamp(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function validateStageConfirmations(
  confirmations: ConfirmationEvidence[],
  deliveries: DeliveryRow[],
) {
  const expected = [
    { stage: 1, count: 0, completedIndex: -1 },
    { stage: 3, count: 1, completedIndex: 0 },
    { stage: 10, count: 3, completedIndex: 2 },
    { stage: 30, count: 10, completedIndex: 9 },
  ] as const;
  if (confirmations.length !== expected.length) {
    return { passed: false, stages: [false, false, false, false] as const };
  }
  const attempts = [...deliveries].sort(
    (left, right) => (validTimestamp(left.started_at) ?? Infinity) - (validTimestamp(right.started_at) ?? Infinity),
  );
  const successes = deliveries
    .filter((delivery) => delivery.final_status === 'SUCCESS')
    .sort(
      (left, right) =>
        (validTimestamp(left.completed_at) ?? Infinity) -
        (validTimestamp(right.completed_at) ?? Infinity),
    );
  const stages = expected.map((requirement, index) => {
    const confirmation = confirmations[index];
    if (
      confirmation === undefined ||
      confirmation.stage !== requirement.stage ||
      confirmation.cumulativeSuccessCountBefore !== requirement.count
    ) {
      return false;
    }
    const confirmedAt = validTimestamp(confirmation.confirmedAt);
    const boundaryCompletedAt =
      requirement.completedIndex < 0
        ? null
        : validTimestamp(successes[requirement.completedIndex]?.completed_at ?? null);
    const targetAttempt =
      requirement.completedIndex < 0
        ? attempts[0]
        : attempts.find((attempt) => {
            const startedAt = validTimestamp(attempt.started_at);
            return (
              startedAt !== null &&
              boundaryCompletedAt !== null &&
              startedAt >= boundaryCompletedAt
            );
          });
    const targetStartedAt = validTimestamp(targetAttempt?.started_at ?? null);
    if (
      confirmedAt === null ||
      targetAttempt === undefined ||
      targetStartedAt === null ||
      confirmedAt > targetStartedAt ||
      createHash('sha256').update(targetAttempt.idempotency_key).digest('hex') !==
        confirmation.targetAttemptSha256
    ) {
      return false;
    }
    const successCountAtConfirmation = successes.filter((success) => {
      const completedAt = validTimestamp(success.completed_at);
      return completedAt !== null && completedAt <= confirmedAt;
    }).length;
    if (successCountAtConfirmation !== requirement.count) {
      return false;
    }
    return boundaryCompletedAt === null || confirmedAt >= boundaryCompletedAt;
  });
  return {
    passed: stages.every(Boolean),
    stages: stages as [boolean, boolean, boolean, boolean],
  } as const;
}

export function buildAcceptanceAudit(
  options: AcceptanceAuditOptions,
  dependencies: Partial<AuditDependencies> = {},
) {
  if (options.runId.trim().length === 0) {
    throw new Error('run id must not be empty');
  }
  const readOnly = parseReadOnlyReport(readJson(options.readOnlyReportPath));
  const modelQuality = evaluateModelQuality(
    readJson(options.modelQualityPath) as ModelQualityDocument,
  );
  const evidence = parseEvidence(readJson(options.evidencePath));
  const installerArtifact = readVerifiedArtifact(options.installerPath, 'WINDOWS_INSTALLER');
  const extensionArtifact = readVerifiedArtifact(options.extensionPath, 'EDGE_EXTENSION');
  const quickCheck = dependencies.quickCheck ?? ((database: Database.Database) =>
    database.pragma('quick_check', { simple: true }));
  const generatedAt = (dependencies.now ?? (() => new Date()))();
  if (!Number.isFinite(generatedAt.getTime())) {
    throw new Error('audit generation time must be valid');
  }

  const database = new Database(resolve(options.databasePath), {
    readonly: true,
    fileMustExist: true,
  });
  let run: RunRow;
  let settings: Settings;
  let deliveries: DeliveryRow[];
  let globalDeliveries: GlobalDeliveryRow[];
  let databaseHealthy: boolean;
  let sourceInspection: ReturnType<typeof inspectAcceptanceSource>;
  let queueIdentities: QueueIdentityRow[];
  let sameDaySuccessCount: number;
  try {
    const selectedRun = database.prepare(`
      SELECT
        run_date, state, stage_limit, success_count, partial_count, skipped_count,
        failed_count, unknown_count, next_attempt_at
      FROM runs
      WHERE id = ?
    `).get(options.runId) as RunRow | undefined;
    if (selectedRun === undefined) {
      throw new Error('selected acceptance run was not found');
    }
    run = selectedRun;
    const settingsRow = database.prepare('SELECT value_json FROM settings WHERE id = 1').get() as
      | { value_json: string }
      | undefined;
    if (settingsRow === undefined) {
      throw new Error('settings row was not found');
    }
    settings = SettingsSchema.parse(JSON.parse(settingsRow.value_json) as unknown);
    deliveries = database.prepare(`
      SELECT
        job_id, idempotency_key, greeting_status, resume_status,
        final_status, started_at, completed_at
      FROM deliveries
      WHERE run_id = ?
      ORDER BY started_at ASC, id ASC
    `).all(options.runId) as DeliveryRow[];
    globalDeliveries = database.prepare(`
      SELECT job_id, idempotency_key, final_status
      FROM deliveries
    `).all() as GlobalDeliveryRow[];
    queueIdentities = database.prepare(`
      SELECT run_queue.job_id, run_queue.queue_order,
        run_queue.acceptance_fingerprint AS queue_fingerprint,
        job_acceptance_identities.acceptance_fingerprint AS identity_fingerprint
      FROM run_queue
      LEFT JOIN job_acceptance_identities
        ON job_acceptance_identities.job_id = run_queue.job_id
      WHERE run_queue.run_id = ?
      ORDER BY run_queue.queue_order ASC, run_queue.job_id ASC
    `).all(options.runId) as QueueIdentityRow[];
    sameDaySuccessCount = (database.prepare(`
      SELECT COUNT(*) AS count
      FROM deliveries
      JOIN runs ON runs.id = deliveries.run_id
      WHERE runs.run_date = ? AND deliveries.final_status = 'SUCCESS'
    `).get(run.run_date) as { count: number }).count;
    sourceInspection = inspectAcceptanceSource(database, options.runId);
    databaseHealthy = quickCheck(database) === 'ok';
  } finally {
    database.close();
  }

  const recomputedReadOnly = buildReadOnlyReport(
    { databasePath: options.databasePath, runId: options.runId,
      asOf: new Date(readOnly.freshnessEvaluatedAt) },
    {
      now: () => new Date(readOnly.generatedAt),
      quickCheck: () => databaseHealthy ? 'ok' : 'unhealthy',
    },
  );
  const staticReadOnlyFields = [
    'scan', 'cityBuckets', 'freshness', 'hardRules', 'deduplication',
    'modelDecisions', 'queue', 'queueOrderHealth', 'databaseHealth',
    'sourceEvidence', 'privacy',
  ] as const;
  const reportStaticBindingPassed = staticReadOnlyFields.every(
    (field) => JSON.stringify(readOnly[field]) === JSON.stringify(recomputedReadOnly[field]),
  );
  const adapterHealthPassed =
    readOnly.adapterHealth.status === 'PREFLIGHT_PASSED_AT_SCAN_START' &&
    readOnly.adapterHealth.evidenceSource === 'persisted_run_state' &&
    readOnly.adapterHealth.generatedAt === readOnly.generatedAt &&
    ['REVIEW_READY', 'RUNNING', 'COMPLETED'].includes(readOnly.adapterHealth.runState) &&
    readOnly.run.state === readOnly.adapterHealth.runState &&
    readOnly.adapterHealth.liveProbePerformed === false &&
    readOnly.adapterHealth.statement ===
      'Persisted state proves preflight passed before scanning; current adapter health was not probed.';

  const successful = deliveries.filter((delivery) => delivery.final_status === 'SUCCESS');
  const partial = deliveries.filter((delivery) => delivery.final_status === 'PARTIAL').length;
  const unknown = deliveries.filter((delivery) => delivery.final_status === 'UNKNOWN').length;
  const pending = deliveries.filter((delivery) => delivery.final_status === 'PENDING').length;
  const failed = deliveries.filter((delivery) => delivery.final_status === 'FAILED').length;
  const skipped = deliveries.filter((delivery) => delivery.final_status === 'SKIPPED').length;
  const sentCompleteness = successful.every(
    (delivery) => delivery.greeting_status === 'SENT' && delivery.resume_status === 'SENT',
  );
  const duplicateJobs = deliveries.length - new Set(deliveries.map((delivery) => delivery.job_id)).size;
  const duplicateIdempotencyKeys =
    deliveries.length - new Set(deliveries.map((delivery) => delivery.idempotency_key)).size;
  const globalDuplicateIdempotencyKeys =
    globalDeliveries.length -
    new Set(globalDeliveries.map((delivery) => delivery.idempotency_key)).size;
  const permanentOutcomeJobCounts = new Map<number, number>();
  for (const delivery of globalDeliveries) {
    if (['SUCCESS', 'PARTIAL', 'UNKNOWN'].includes(delivery.final_status)) {
      permanentOutcomeJobCounts.set(
        delivery.job_id,
        (permanentOutcomeJobCounts.get(delivery.job_id) ?? 0) + 1,
      );
    }
  }
  const globallyRepeatedPermanentOutcomeJobs = [...permanentOutcomeJobCounts.values()].filter(
    (count) => count > 1,
  ).length;
  const sortedAttemptTimes = deliveries
    .map((delivery) => validTimestamp(delivery.started_at))
    .sort((left, right) => (left ?? Infinity) - (right ?? Infinity));
  let minimumIntervalMinutes: number | null = sortedAttemptTimes.length < 2 ? null : Infinity;
  for (let index = 1; index < sortedAttemptTimes.length; index += 1) {
    const previous = sortedAttemptTimes[index - 1];
    const current = sortedAttemptTimes[index];
    if (previous === undefined || current === undefined || previous === null || current === null) {
      minimumIntervalMinutes = null;
      break;
    }
    minimumIntervalMinutes = Math.min(
      minimumIntervalMinutes ?? Infinity,
      (current - previous) / 60_000,
    );
  }

  const queuePositionsValid = readOnly.queue.every(
    (item, index) => item.position === index + 1,
  );
  const queueCityOrderValid = readOnly.queue.every(
    (item, index) =>
      index === 0 ||
      cityRanks[item.cityBucket] >= cityRanks[readOnly.queue[index - 1]!.cityBucket],
  );
  const queueFreshnessValid = readOnly.queue.every(
    (item) => item.freshnessBand !== 'STALE_OR_INVALID',
  );
  const reportPrivacyPassed =
    readOnly.privacy.sourceTextIncluded === false &&
    readOnly.privacy.bossJobIdsIncluded === false &&
    readOnly.privacy.browserOrConversationDataRead === false;
  const sourceBindingPassed =
    sourceInspection.relationshipPassed &&
    readOnly.sourceEvidence.status === 'VERIFIED' &&
    JSON.stringify(readOnly.sourceEvidence) ===
      JSON.stringify(sourceInspection.sourceEvidence) &&
    readOnly.scan.scannedTotal === sourceInspection.sourceEvidence.scanEventCount &&
    readOnly.queue.length === sourceInspection.sourceEvidence.queueSnapshotCount;
  const readOnlyHealthPassed =
    reportStaticBindingPassed &&
    adapterHealthPassed &&
    (validTimestamp(readOnly.freshnessEvaluatedAt) ?? Infinity) <=
      (validTimestamp(readOnly.generatedAt) ?? -Infinity) &&
    readOnly.scan.scannedTotal >= 30 &&
    readOnly.adapterHealth.status === 'PREFLIGHT_PASSED_AT_SCAN_START' &&
    readOnly.queueOrderHealth.status === 'VERIFIED' &&
    readOnly.modelDecisions.unresolved === 0 &&
    sourceBindingPassed &&
    reportPrivacyPassed;
  const modelPassed = modelQuality.passed;
  const settingsPassed =
    settings.dailySuccessLimit === 30 &&
    settings.freshnessDays === 7;
  const runCountsMatchDeliveries =
    run.success_count === successful.length &&
    run.partial_count === partial &&
    run.unknown_count === unknown &&
    run.failed_count === failed &&
    run.skipped_count === skipped;
  const exactlyThirtySucceeded =
    run.state === 'COMPLETED' &&
    run.stage_limit === 30 &&
    run.success_count === 30 &&
    successful.length === 30 &&
    sameDaySuccessCount === 30 &&
    runCountsMatchDeliveries;
  const noUnresolvedOutcomes = partial === 0 && unknown === 0 && pending === 0;
  const intervalPassed =
    deliveries.length > 1 &&
    minimumIntervalMinutes !== null &&
    minimumIntervalMinutes >= settings.intervalMinutes &&
    settings.intervalMinutes >= 10;
  const deduplicationPassed =
    duplicateJobs === 0 &&
    duplicateIdempotencyKeys === 0 &&
    globalDuplicateIdempotencyKeys === 0 &&
    globallyRepeatedPermanentOutcomeJobs === 0;
  const queueIdentityPassed =
    queueIdentities.length === readOnly.queue.length &&
    queueIdentities.every((row, index) =>
      row.queue_order === index &&
      row.queue_fingerprint !== null &&
      /^sha256:[a-f0-9]{64}$/u.test(row.queue_fingerprint) &&
      row.queue_fingerprint === row.identity_fingerprint);
  const deliveryQueuePrefixPassed =
    deliveries.length <= queueIdentities.length &&
    deliveries.every((delivery, index) => delivery.job_id === queueIdentities[index]?.job_id);
  const stageValidation = validateStageConfirmations(
    evidence.actionConfirmations,
    deliveries,
  );
  const stageEvidencePassed = stageValidation.passed;
  const sortedAttempts = [...deliveries].sort(
    (left, right) =>
      (validTimestamp(left.started_at) ?? Infinity) -
      (validTimestamp(right.started_at) ?? Infinity),
  );
  const firstAttempt = sortedAttempts[0];
  const secondAttempt = sortedAttempts[1];
  const firstAttemptStartedAt = validTimestamp(firstAttempt?.started_at ?? null);
  const secondAttemptStartedAt = validTimestamp(secondAttempt?.started_at ?? null);
  const secondAttemptIntervalPassed =
    firstAttemptStartedAt !== null &&
    (secondAttempt === undefined ||
      (secondAttemptStartedAt !== null &&
        secondAttemptStartedAt >= firstAttemptStartedAt + settings.intervalMinutes * 60_000));
  const stage1LiveGatePassed =
    stageValidation.stages[0] === true &&
    stageValidation.stages[1] === true &&
    (validTimestamp(readOnly.generatedAt) ?? Infinity) <=
      (validTimestamp(evidence.readOnly.confirmedAt) ?? -Infinity) &&
    (validTimestamp(evidence.readOnly.confirmedAt) ?? Infinity) <=
      (validTimestamp(evidence.actionConfirmations[0]?.confirmedAt ?? null) ?? -Infinity) &&
    (validTimestamp(evidence.actionConfirmations[0]?.confirmedAt ?? null) ?? Infinity) <=
      (firstAttemptStartedAt ?? -Infinity) &&
    firstAttempt?.final_status === 'SUCCESS' &&
    firstAttempt.greeting_status === 'SENT' &&
    firstAttempt.resume_status === 'SENT' &&
    runCountsMatchDeliveries &&
    deduplicationPassed && queueIdentityPassed && deliveryQueuePrefixPassed &&
    secondAttemptIntervalPassed;
  const lastAttemptStartedAt = validTimestamp(sortedAttempts.at(-1)?.started_at ?? null);
  const finalNextAttemptAt = validTimestamp(run.next_attempt_at);
  const finalNextAttemptBoundaryPassed =
    lastAttemptStartedAt !== null &&
    finalNextAttemptAt !== null &&
    finalNextAttemptAt >= lastAttemptStartedAt + settings.intervalMinutes * 60_000;
  const artifactKinds = new Set(evidence.verification.artifacts.map((artifact) => artifact.kind));
  const installerEvidence = evidence.verification.artifacts.find(
    (artifact) => artifact.kind === 'WINDOWS_INSTALLER',
  );
  const extensionEvidence = evidence.verification.artifacts.find(
    (artifact) => artifact.kind === 'EDGE_EXTENSION',
  );
  const buildEvidencePassed =
    evidence.verification.verify.result === 'PASS' &&
    evidence.verification.verify.testFiles > 0 &&
    evidence.verification.verify.testCount > 0 &&
    evidence.verification.package.result === 'PASS' &&
    evidence.verification.package.testCount > 0 &&
    evidence.verification.artifacts.length === 2 &&
    artifactKinds.size === 2 &&
    artifactKinds.has('WINDOWS_INSTALLER') &&
    artifactKinds.has('EDGE_EXTENSION') &&
    installerEvidence?.sha256 === installerArtifact.sha256 &&
    extensionEvidence?.sha256 === extensionArtifact.sha256;

  const acceptanceCriteria: AuditCheck[] = [
    check(
      'existing_logged_in_profile_no_password_storage',
      evidence.safety.existingLoggedInProfileReused && !evidence.safety.credentialsStored,
      'Manual evidence records reuse of an existing logged-in profile and no stored credentials.',
    ),
    check(
      'manual_start_only',
      evidence.safety.manualStartOnly,
      'Manual evidence records that delivery starts only from a user action.',
    ),
    check(
      'daily_success_limit_30',
      settingsPassed && exactlyThirtySucceeded,
      `Configured daily limit 30; selected run records ${String(successful.length)} verified successes.`,
    ),
    check(
      'minimum_attempt_interval_10_minutes',
      intervalPassed && finalNextAttemptBoundaryPassed,
      `Configured interval ${String(settings.intervalMinutes)} minutes; observed minimum ${minimumIntervalMinutes === null ? 'unavailable' : minimumIntervalMinutes.toFixed(3)} minutes.`,
    ),
    check(
      'city_priority_nanjing_jurong_zhenjiang_other',
      queuePositionsValid && queueCityOrderValid && readOnly.queue.length > 0,
      `${String(readOnly.queue.length)} redacted queue positions preserve the configured city-bucket order.`,
    ),
    check(
      'freshness_within_7_days',
      readOnly.freshness.windowDays === 7 && queueFreshnessValid && readOnly.queue.length > 0,
      'All redacted queued candidates are in a valid 0-7 day freshness band.',
    ),
    check(
      'hard_exclusions_never_apply',
      sourceBindingPassed &&
        sourceInspection.sourceEvidence.excludedFingerprintInQueueCount === 0,
      `Bound selected-run evidence has ${String(sourceInspection.sourceEvidence.excludedFingerprintInQueueCount)} rejected, not-evaluated, duplicate, or permanently blocked fingerprints in queue.`,
    ),
    check(
      'no_duplicate_job_or_idempotency_key',
      deduplicationPassed && queueIdentityPassed && deliveryQueuePrefixPassed,
      `Current-run duplicate jobs ${String(duplicateJobs)}; full-database repeated permanent-outcome jobs ${String(globallyRepeatedPermanentOutcomeJobs)}; global duplicate idempotency keys ${String(globalDuplicateIdempotencyKeys)}.`,
    ),
    check(
      'local_model_receives_no_resume_or_chat_data',
      !evidence.safety.resumeOrChatDataSentToModel,
      'Manual privacy evidence records no resume or recruiter-chat data sent to the model.',
    ),
    check(
      'model_output_schema_and_quality',
      modelPassed,
      `Redacted model sample count ${String(modelQuality.metrics.sampleCount)}, structured rate ${modelQuality.metrics.structuredOutputSuccessAfterRetryRate.toFixed(3)}, accuracy ${modelQuality.metrics.accuracy.toFixed(3)}.`,
    ),
    check(
      'greeting_and_resume_both_sent_before_success',
      exactlyThirtySucceeded && sentCompleteness,
      `${String(successful.length)} database-derived SUCCESS rows have greeting and resume status SENT.`,
    ),
    check(
      'unknown_verification_and_errors_stop_closed',
      noUnresolvedOutcomes &&
        evidence.safety.stoppedOnEveryError &&
        !evidence.safety.unknownPageGuessClicks &&
        !evidence.safety.captchaBypassUsed &&
        !evidence.safety.antiDetectionUsed,
      `Database unresolved outcomes: PARTIAL ${String(partial)}, UNKNOWN ${String(unknown)}, PENDING ${String(pending)}; manual safety evidence records stop-on-error.`,
    ),
    check(
      'notifications_are_silent_and_do_not_take_focus',
      evidence.safety.notificationsSilentNoFocus,
      'Manual evidence records silent, non-topmost, non-focus-stealing notifications.',
    ),
    check(
      'no_recruiter_message_read_or_reply',
      !evidence.safety.recruiterRepliesRead,
      'Manual evidence records no recruiter message read, save, or reply action.',
    ),
    check(
      'same_day_restart_recovery_without_duplicates',
      evidence.safety.restartRecoveryVerified && deduplicationPassed &&
        queueIdentityPassed && deliveryQueuePrefixPassed,
      'Manual restart evidence and database-derived duplicate counts both pass.',
    ),
    check(
      'read_only_scan_health_and_zero_side_effects',
      readOnlyHealthPassed && evidence.readOnly.zeroExternalSideEffects && databaseHealthy,
      `Read-only scan count ${String(readOnly.scan.scannedTotal)}; adapter, report database, queue, live quick_check, and privacy gates evaluated.`,
    ),
    check(
      'manual_stages_1_3_10_30',
      stageEvidencePassed && exactlyThirtySucceeded,
      'Four action-time confirmations match stages 1, 3, 10, 30 and their database-derived cumulative success boundaries.',
    ),
  ];

  const allAcceptancePassed = acceptanceCriteria.every((item) => item.status === 'PASS');
  const completionDefinition: AuditCheck[] = [
    check(
      'all_acceptance_criteria_pass',
      allAcceptancePassed,
      `${String(acceptanceCriteria.filter((item) => item.status === 'PASS').length)} of 17 acceptance criteria pass.`,
    ),
    check(
      'unit_model_mock_read_only_and_package_verification_pass',
      buildEvidencePassed && modelPassed && readOnlyHealthPassed,
      `Verify tests ${String(evidence.verification.verify.testCount)} across ${String(evidence.verification.verify.testFiles)} files; package tests ${String(evidence.verification.package.testCount)}; two artifact digests recorded.`,
    ),
    check(
      'unknown_page_states_never_guess_click',
      !evidence.safety.unknownPageGuessClicks && evidence.safety.stoppedOnEveryError,
      'Manual safety evidence records no guess-click and stop-on-error behavior.',
    ),
    check(
      'single_real_flow_user_confirmed_success',
      stage1LiveGatePassed,
      'Stage-1 disclosure is bound to the first attempt; stage-3 was confirmed at exactly one success; the first attempt is a complete SENT/SENT success with safe second-attempt timing.',
    ),
    check(
      'all_four_stages_manually_promoted_without_jump',
      stageEvidencePassed,
      'Stage confirmations are complete, ordered, and correlated to cumulative database success counts.',
    ),
    check(
      'operations_documentation_complete',
      evidence.documentation.operationsCovered,
      'Manual documentation review covers install, login, start, pause, resume, exit, and troubleshooting.',
    ),
    check(
      'platform_risk_recorded_and_no_bypass',
      evidence.documentation.platformRiskRecorded &&
        !evidence.safety.captchaBypassUsed &&
        !evidence.safety.antiDetectionUsed,
      'Platform/account risk is recorded; no CAPTCHA bypass or anti-detection behavior is reported.',
    ),
  ];
  const overallStatus: AuditStatus =
    allAcceptancePassed && completionDefinition.every((item) => item.status === 'PASS')
      ? 'PASS'
      : 'FAIL';

  return {
    schemaVersion: 1,
    generatedAt: generatedAt.toISOString(),
    overallStatus,
    run: { reference: 'selected-run' },
    acceptanceCriteria,
    completionDefinition,
    summaries: {
      database: {
        state: run.state,
        stageLimit: run.stage_limit,
        configuredDailySuccessLimit: settings.dailySuccessLimit,
        configuredIntervalMinutes: settings.intervalMinutes,
        totalAttempts: deliveries.length,
        successfulDeliveries: successful.length,
        partialDeliveries: partial,
        unknownDeliveries: unknown,
        pendingDeliveries: pending,
        duplicateJobCount: duplicateJobs,
        duplicateIdempotencyKeyCount: duplicateIdempotencyKeys,
        globallyRepeatedPermanentOutcomeJobCount: globallyRepeatedPermanentOutcomeJobs,
        globalDuplicateIdempotencyKeyCount: globalDuplicateIdempotencyKeys,
        minimumAttemptIntervalMinutes: minimumIntervalMinutes,
        liveQuickCheck: databaseHealthy ? 'HEALTHY' : 'UNHEALTHY',
        nextAttemptAt: run.next_attempt_at,
        finalNextAttemptBoundary: finalNextAttemptBoundaryPassed ? 'PASS' : 'FAIL',
      },
      readOnly: {
        scannedTotal: readOnly.scan.scannedTotal,
        queueCount: readOnly.queue.length,
        adapterHealth: readOnly.adapterHealth.status,
        queueOrderHealth: readOnly.queueOrderHealth.status,
        databaseHealth: readOnly.databaseHealth.quickCheck,
        sourceEvidence: sourceInspection.sourceEvidence,
      },
      modelQuality: modelQuality.metrics,
      evidence: {
        verify: evidence.verification.verify,
        package: evidence.verification.package,
        artifacts: [
          { kind: 'WINDOWS_INSTALLER', ...installerArtifact },
          { kind: 'EDGE_EXTENSION', ...extensionArtifact },
        ],
        readOnlyConfirmedAt: evidence.readOnly.confirmedAt,
        actionConfirmations: evidence.actionConfirmations,
        stage1LiveGate: stage1LiveGatePassed ? 'PASS' : 'FAIL',
      },
    },
    privacy: {
      selectedRunReferenceRedacted: true,
      databasePathIncluded: false,
      jobOrIdempotencyValuesIncluded: false,
      jobSourceTextRead: false,
      credentialsBrowserConversationOrResumeRead: false,
    },
  } as const;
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

export function writeAcceptanceAudit(
  options: WriteAcceptanceAuditOptions,
  dependencies: Partial<AuditDependencies> = {},
) {
  const outputPath = validatedOutputPath(options.outputPath);
  const report = buildAcceptanceAudit(options, dependencies);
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

function parseCliArgs(args: readonly string[]): WriteAcceptanceAuditOptions {
  let databasePath: string | undefined;
  let runId: string | undefined;
  let readOnlyReportPath: string | undefined;
  let modelQualityPath: string | undefined;
  let evidencePath: string | undefined;
  let installerPath: string | undefined;
  let extensionPath: string | undefined;
  let outputPath: string | undefined;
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
      case '--read-only-report':
        readOnlyReportPath = requiredValue(args, index, option);
        index += 1;
        break;
      case '--model-quality':
        modelQualityPath = requiredValue(args, index, option);
        index += 1;
        break;
      case '--evidence':
        evidencePath = requiredValue(args, index, option);
        index += 1;
        break;
      case '--installer':
        installerPath = requiredValue(args, index, option);
        index += 1;
        break;
      case '--extension':
        extensionPath = requiredValue(args, index, option);
        index += 1;
        break;
      case '--output':
        outputPath = requiredValue(args, index, option);
        index += 1;
        break;
      case '--force':
        force = true;
        break;
      default:
        throw new Error(`unknown option: ${option ?? ''}`);
    }
  }
  if (
    databasePath === undefined ||
    runId === undefined ||
    readOnlyReportPath === undefined ||
    modelQualityPath === undefined ||
    evidencePath === undefined ||
    installerPath === undefined ||
    extensionPath === undefined ||
    outputPath === undefined
  ) {
    throw new Error(
      'required options: --database <sqlite> --run-id <id> --read-only-report <json> --model-quality <redacted-samples.json> --evidence <redacted-evidence.json> --installer <exe> --extension <zip> --output <artifacts/acceptance/*.json>',
    );
  }
  return {
    databasePath,
    runId,
    readOnlyReportPath,
    modelQualityPath,
    evidencePath,
    installerPath,
    extensionPath,
    outputPath,
    force,
  };
}

export function runAcceptanceAuditCli(
  args: readonly string[],
  io: AuditIo = { log: (message) => console.log(message) },
  dependencies: Partial<AuditDependencies> = {},
): number {
  const options = parseCliArgs(args);
  const report = writeAcceptanceAudit(options, dependencies);
  io.log(`redacted final acceptance audit written: ${resolve(options.outputPath)}`);
  if (report.overallStatus === 'FAIL') {
    io.log('acceptance failed: one or more required gates lack passing evidence');
    return 1;
  }
  return 0;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
  try {
    process.exitCode = runAcceptanceAuditCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

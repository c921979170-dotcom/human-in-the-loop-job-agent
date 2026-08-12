import { createHash } from 'node:crypto';

import type Database from 'better-sqlite3';

type ScanEvidenceRow = {
  scan_order: number;
  stable_fingerprint: string;
  city_bucket: string;
  published_at: string;
  dedupe_outcome: string;
  hard_rule_outcome: string;
  rejection_code: string | null;
  model_decision: string | null;
  eligible: number;
};

type QueueEvidenceRow = {
  acceptance_fingerprint: string | null;
  score: number;
  queue_order: number;
  city_bucket: string;
  published_at: string;
  recruiter_activity: string;
};

const canonicalization = 'boss-auto-selected-run-source-v1' as const;
const fingerprintPattern = /^sha256:[a-f0-9]{64}$/u;

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function isScanEventSemanticallyValid(event: ScanEvidenceRow): boolean {
  if (event.eligible !== 0 && event.eligible !== 1) {
    return false;
  }
  if (
    event.dedupe_outcome === 'DUPLICATE_IN_SCAN' ||
    event.dedupe_outcome === 'PERMANENTLY_BLOCKED'
  ) {
    return event.hard_rule_outcome === 'NOT_EVALUATED' &&
      event.eligible === 0 &&
      event.rejection_code === null &&
      event.model_decision === null;
  }
  if (event.dedupe_outcome !== 'FIRST_SEEN') {
    return false;
  }
  switch (event.hard_rule_outcome) {
    case 'REJECT':
      return event.eligible === 0 &&
        event.rejection_code !== null &&
        event.rejection_code.trim().length > 0 &&
        event.model_decision === null;
    case 'APPLY':
      return event.eligible === 1 &&
        event.rejection_code === null &&
        event.model_decision === null;
    case 'MODEL':
      return event.rejection_code === null &&
        (event.model_decision === 'APPLY'
          ? event.eligible === 0 || event.eligible === 1
          : (event.model_decision === 'SKIP' || event.model_decision === null) &&
            event.eligible === 0);
    default:
      return false;
  }
}

function groupScanEvents(
  scanEvents: readonly ScanEvidenceRow[],
): Map<string, ScanEvidenceRow[]> {
  const groups = new Map<string, ScanEvidenceRow[]>();
  for (const event of scanEvents) {
    const group = groups.get(event.stable_fingerprint) ?? [];
    group.push(event);
    groups.set(event.stable_fingerprint, group);
  }
  return groups;
}

function isFingerprintSequenceValid(events: readonly ScanEvidenceRow[]): boolean {
  const baseline = events[0];
  return baseline !== undefined &&
    (baseline.dedupe_outcome === 'FIRST_SEEN' ||
      baseline.dedupe_outcome === 'PERMANENTLY_BLOCKED') &&
    events.slice(1).every((event) => event.dedupe_outcome === 'DUPLICATE_IN_SCAN');
}

export function inspectAcceptanceSource(
  database: Database.Database,
  runId: string,
) {
  const queueColumns = database.prepare('PRAGMA table_info(run_queue)').all() as Array<{
    name: string;
  }>;
  const fingerprintColumnAvailable = queueColumns.some(
    (column) => column.name === 'acceptance_fingerprint',
  );
  const scanEvents = database.prepare(`
    SELECT
      scan_order, stable_fingerprint, city_bucket, published_at,
      dedupe_outcome, hard_rule_outcome, rejection_code, model_decision, eligible
    FROM run_scan_events
    WHERE run_id = ?
    ORDER BY scan_order ASC, id ASC
  `).all(runId) as ScanEvidenceRow[];
  const queue = database.prepare(`
    SELECT
      ${fingerprintColumnAvailable ? 'acceptance_fingerprint' : 'NULL AS acceptance_fingerprint'},
      score, queue_order, city_bucket, published_at, recruiter_activity
    FROM run_queue
    WHERE run_id = ?
    ORDER BY queue_order ASC, job_id ASC
  `).all(runId) as QueueEvidenceRow[];

  const eventGroups = groupScanEvents(scanEvents);
  const individuallyValidEvents = scanEvents.filter(isScanEventSemanticallyValid);
  const semanticallyValidGroups = [...eventGroups.values()].filter(
    (events) =>
      events.every(isScanEventSemanticallyValid) && isFingerprintSequenceValid(events),
  );
  const semanticConsistencyPassed = semanticallyValidGroups.length === eventGroups.size;
  const eligibleFingerprints = new Set(
    semanticallyValidGroups
      .map((events) => events[0])
      .filter(
        (baseline): baseline is ScanEvidenceRow =>
          baseline !== undefined &&
          baseline.dedupe_outcome === 'FIRST_SEEN' &&
          baseline.eligible === 1,
      )
      .map((baseline) => baseline.stable_fingerprint),
  );
  const excludedCandidates = new Set(
    individuallyValidEvents
      .filter(
        (event) =>
          event.hard_rule_outcome === 'REJECT' ||
          event.hard_rule_outcome === 'NOT_EVALUATED' ||
          event.dedupe_outcome === 'DUPLICATE_IN_SCAN' ||
          event.dedupe_outcome === 'PERMANENTLY_BLOCKED',
      )
      .map((event) => event.stable_fingerprint),
  );
  const excludedFingerprints = new Set(
    [...excludedCandidates].filter((fingerprint) => !eligibleFingerprints.has(fingerprint)),
  );
  const queueFingerprints = new Set(
    queue
      .map((item) => item.acceptance_fingerprint)
      .filter((value): value is string => value !== null),
  );
  const excludedFingerprintInQueueCount = [...excludedFingerprints].filter((fingerprint) =>
    queueFingerprints.has(fingerprint)).length;
  const fingerprintsValid =
    fingerprintColumnAvailable &&
    scanEvents.every((event) => fingerprintPattern.test(event.stable_fingerprint)) &&
    queue.every(
      (item) =>
        item.acceptance_fingerprint !== null &&
        fingerprintPattern.test(item.acceptance_fingerprint),
    ) &&
    queueFingerprints.size === queue.length;
  const eligibleQueueSetsMatch = sameSet(eligibleFingerprints, queueFingerprints);
  const relationshipPassed =
    semanticConsistencyPassed &&
    fingerprintsValid &&
    eligibleQueueSetsMatch &&
    excludedFingerprintInQueueCount === 0;
  const canonical = JSON.stringify({
    canonicalization,
    runId,
    runScanEvents: scanEvents,
    runQueue: queue,
  });
  const sha256 = relationshipPassed
    ? createHash('sha256').update(canonical).digest('hex')
    : null;

  return {
    sourceEvidence: {
      status: relationshipPassed ? 'VERIFIED' as const : 'UNKNOWN' as const,
      algorithm: 'SHA-256' as const,
      canonicalization,
      sha256,
      scanEventCount: scanEvents.length,
      queueSnapshotCount: queue.length,
      eligibleFingerprintCount: eligibleFingerprints.size,
      excludedFingerprintInQueueCount,
    },
    relationshipPassed,
    semanticConsistencyPassed,
    eligibleQueueSetsMatch,
    fingerprintsValid,
  } as const;
}

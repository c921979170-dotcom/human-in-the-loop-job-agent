# Final acceptance checklist

This checklist closes Task 14 only after a real, user-confirmed staged run. The audit CLI is a local evidence verifier. It does not open a browser, confirm a BOSS action, send a greeting or resume, or manufacture live evidence. If live evidence for any required stage does not exist, the audit must and will fail.

## 2026-07-20 ready-to-start release gate

The current production UI uses one explicit `START` action labelled `正式开始投递（今日最多 30 次）`. `PREPARE` is an internal/read-only warmup action. The legacy `APPROVE_LIVE` and `PROMOTE_STAGE` protocol values remain parseable for package compatibility but are no-ops and are not rendered. After the single `START`, the controller preserves cumulative 1/3/10/30 safety boundaries and promotes them automatically only after a complete successful delivery at the exact preceding boundary.

The release is **ready to start** only when all of the following are true:

- The packaged app is in `REVIEW_READY` with a non-empty, verified queue and zero delivery records.
- The renderer exposes exactly one enabled production-start action and shows the account/greeting/resume, daily-limit, pacing and real-action disclosure.
- Explicit publication times still obey seven days. Empty publication times are counted separately as validated current-search snapshots and are never represented as fresh dates.
- The live 30-sample pipeline-quality runner passes, its redacted output passes `acceptance:model-quality`, and `ollama ps` is empty afterward.
- `npm run verify`, `npm run test:e2e`, `npm run acceptance:ollama` and `npm run package` pass on the release inputs.
- The installed extension and desktop artifacts match the recorded hashes, one extension connection exists, and no CAPTCHA/security prompt is present.

This ready-to-start gate deliberately does not claim that 30 real deliveries have already occurred. The remainder of this document is the post-run live-evidence audit and correctly remains unavailable until the user clicks `START` and the external actions actually finish.

## Required inputs

Keep all inputs and outputs private. Files under `artifacts/acceptance/` (except `.gitkeep`) and SQLite files are ignored by Git. Never force-add them.

- `--database`: the SQLite database containing the selected completed live run. The auditor opens it read-only and queries `runs`, `settings`, `deliveries`, and the privacy-safe selected-run `run_scan_events`/`run_queue`/`job_acceptance_identities` snapshots, plus `PRAGMA quick_check`. It never queries or joins `jobs` and never reads company, role, description, pairing, token, browser, chat, or resume content. Full-delivery queries check permanent deduplication across runs/days and the selected run date's exact success total without reading job text.
- `--run-id`: the exact selected run ID. The ID is used only as a query parameter and is redacted from the output.
- `--read-only-report`: the schema-version-2 private JSON created by `acceptance:read-only-report` for the acceptance preparation. The audit rebuilds every recomputable scan, bucket, freshness, hard-rule, deduplication, model, queue, queue-health, database-health, source, and privacy field from the selected database/run and requires exact equality. Persisted run state proves only that adapter preflight passed before scanning. A later final audit cannot authenticate the database's health at the report-generation instant: it recomputes `databaseHealth` from its single audit-time `PRAGMA quick_check`, which is the sole current database-health gate. If historical instantaneous health must be retained, preserve the contemporaneous private read-only evidence; the final audit still rechecks the current database. No signature or attestation is inferred.
- `--model-quality`: the strict redacted sample document accepted by `acceptance:model-quality`. It must contain at least 30 samples, zero hard-exclusion false `APPLY` decisions, 100% valid structured results after at most one retry, and at least 90% accuracy.
- `--evidence`: a strict redacted manual/build evidence document. Unknown or missing fields are rejected.
- `--installer`: the actual Windows installer file produced by the recorded package run. It must be no larger than 512 MiB, have an `.exe` name, and have a readable Windows PE image layout. PE32/PE32+ machine and optional-header sizes must agree; header/image sizes, file/section alignments, section-table bounds, and raw/virtual section ranges must be internally valid without overflow. The size limit is checked before opening the file. Validation reads only bounded header/table ranges, and SHA-256 is calculated synchronously in fixed 1 MiB chunks rather than loading the installer into memory.
- `--extension`: the actual extension ZIP produced by the recorded package run. It must be no larger than 64 MiB, contain at most 4096 entries/64 MiB expanded data, and have a one-to-one central/local mapping whose sorted local ranges cover byte zero through the central directory without gaps, overlaps, or hidden entries. Central/local metadata, CRCs, and data descriptors must agree. Windows-equivalent names must be case-insensitively unique and must reject absolute/control/ADS/device/dot/trailing-dot-or-space paths and Unix symlinks. Exactly one case-sensitive root `manifest.json` must declare Manifest V3, a nonempty name of at most 75 characters, and an Edge version of one to four decimal components in `0..65535`. The auditor then recalculates SHA-256 and size for both files and matches each digest to its evidence kind; it never emits either path. Renaming, swapping, or synchronizing evidence hashes cannot make a text file or the wrong artifact type pass.
- `--output`: a new `.json` file directly under `artifacts/acceptance/`. Existing paths are rejected unless `--force` is explicit; replacement unlinks the directory entry before exclusive creation and does not follow links.

## Evidence document (schema version 1)

The document permits only the following fields:

- `verification.verify`: `completedAt`, `result` (`PASS` or `FAIL`), `testFiles`, and `testCount`.
- `verification.package`: `completedAt`, `result`, and `testCount`.
- `verification.artifacts`: exactly one `WINDOWS_INSTALLER` and one `EDGE_EXTENSION`, each with the 64-character SHA-256 digest calculated from the corresponding supplied file.
- `readOnly`: `confirmedAt` and `zeroExternalSideEffects`.
- `actionConfirmations`: the four action-time confirmations. Each contains only `confirmationReference`, `stage`, `confirmedAt`, `cumulativeSuccessCountBefore`, `targetAttemptSha256`, `disclosureMarkers`, and `userDecision`.
- `safety`: only the fixed boolean observations defined below.
- `documentation`: only `operationsCovered` and `platformRiskRecorded`.

The four confirmation rows must be exactly:

| Stage authorized | Cumulative successes before confirmation |
| --- | ---: |
| 1 | 0 |
| 3 | 1 |
| 10 | 3 |
| 30 | 10 |

Each anonymous reference must match `confirmation-*` and be unique. `userDecision` must be `CONFIRMED`. `disclosureMarkers` must be exactly `COMPANY`, `POSITION`, `REAL_BOSS_ACTION`, `EXISTING_GREETING`, and `UNIQUE_EXISTING_RESUME`, in that order. The external confirmation UI must actually show the precise company, position, real BOSS action, current greeting, and uniquely selected existing resume to the user; the audit evidence stores only these fixed disclosure markers, never the displayed text.

`targetAttemptSha256` is the SHA-256 of the bound delivery's private `idempotency_key`. For each stage, the confirmation must occur after the required prior success boundary and before or exactly when the first **attempt of any outcome** after that boundary starts. `FAILED`, `SKIPPED`, `PARTIAL`, and `UNKNOWN` attempts are not ignored. If that attempt started first, confirmation fails even if the next successful delivery happened later. The auditor also derives the exact success count at confirmation time; a self-reported count cannot replace the database result.

The exact `safety` fields are:

- `existingLoggedInProfileReused`
- `recruiterRepliesRead`
- `captchaBypassUsed`
- `antiDetectionUsed`
- `stoppedOnEveryError`
- `unknownPageGuessClicks`
- `notificationsSilentNoFocus`
- `credentialsStored`
- `manualStartOnly`
- `resumeOrChatDataSentToModel`
- `restartRecoveryVerified`

For a passing audit, `existingLoggedInProfileReused`, `stoppedOnEveryError`, `notificationsSilentNoFocus`, `manualStartOnly`, and `restartRecoveryVerified` must be `true`. `recruiterRepliesRead`, `captchaBypassUsed`, `antiDetectionUsed`, `unknownPageGuessClicks`, `credentialsStored`, and `resumeOrChatDataSentToModel` must be `false`. Both documentation fields and `readOnly.zeroExternalSideEffects` must be `true`; both command results must be `PASS` with nonzero test counts.

Do not add paths, run IDs, job IDs, company or role text, page text, URLs, messages, cookies, tokens, browser data, greeting text, or resume content. The auditor rejects extra fields instead of attempting to redact them.

## Database-derived gates

The selected run passes only when all of these are true:

- `PRAGMA quick_check` returns `ok`, the run is `COMPLETED`, `stage_limit` is 30, the configured daily success limit is 30, and the configured interval is at least the 10-minute acceptance minimum.
- Exactly 30 selected-run `deliveries` rows have `final_status = SUCCESS`, that count equals `runs.success_count`, and the total number of successful deliveries across every run with the selected run's `run_date` is exactly 30. Runs on other dates do not change this daily gate.
- Every successful row has both `greeting_status = SENT` and `resume_status = SENT`.
- `PARTIAL`, `UNKNOWN`, and `PENDING` are never counted as success; unresolved outcomes fail the final audit.
- Run counters match the derived delivery counts.
- No `job_id` or `idempotency_key` is repeated within the selected run.
- Across the entire `deliveries` table, each `job_id` has at most one permanent `SUCCESS`, `PARTIAL`, or `UNKNOWN` result, and every idempotency key is globally unique.
- Every selected `run_queue` row has a unique, contiguous zero-based `queue_order` and a privacy-safe `sha256:*` acceptance fingerprint matching its `job_acceptance_identities` row. Delivery jobs ordered by `started_at` (then delivery ID) must equal the exact queue prefix `queue.slice(0, deliveries.length)`: starting in the middle, skipping a queue position, or reordering fails closed. `FAILED` and `SKIPPED` attempts still occupy their prefix positions; the audit does not invent an exemption for locally blocked jobs. Missing legacy identities fail closed.
- Every adjacent actual attempt start is at least the configured interval apart.
- The completed run's final `next_attempt_at` is present and no earlier than the last actual attempt start plus the configured interval.
- The independent stage-1 live gate binds the stage-1 disclosure to the first attempt, requires that first attempt and first success to be the same complete `SENT`/`SENT` delivery, verifies counters and deduplication, proves stage 3 was confirmed at exactly one success, and enforces the second-attempt interval.
- Time evidence must satisfy `report.generatedAt <= readOnly.confirmedAt <= stage-1.confirmedAt <= firstAttempt.startedAt`; equal boundaries are valid. `freshnessEvaluatedAt` must not be later than `report.generatedAt`.

## Selected-run source binding

`acceptance:read-only-report` canonicalizes the selected private run ID together with ordered privacy-safe `run_scan_events` and `run_queue` snapshots, then writes only a SHA-256 under `sourceEvidence`. Queue rows and the separate `job_acceptance_identities` table store the same irreversible acceptance hash. Migration backfills the privacy-safe identity table from legacy job fingerprints; the final audit never needs to read `jobs`, and any missing identity fails closed.

The final audit recalculates the canonical digest from the same database/run and requires an exact match. Before deriving any hash set, it validates every scan event as a cross-field semantic record: duplicate/permanently-blocked events must be not-evaluated with no annotations and `eligible=0`; first-seen rejects require a rejection code; deterministic applies require `eligible=1`; and model events alone may carry a model decision. A model `APPLY` may remain ineligible when below the queue score threshold, while `SKIP` or a null failure result must be ineligible. `FIRST_SEEN+NOT_EVALUATED`, annotations on the wrong outcome, or any other inconsistent combination makes source evidence `UNKNOWN`; an invalid event's `eligible` flag never contributes to the eligible set.

After per-event validation, scan events are grouped by hash in persisted source order (`scan_order`, then row `id`). Each group must have exactly one non-duplicate baseline: its first occurrence must be either `FIRST_SEEN` or `PERMANENTLY_BLOCKED`, and every later occurrence must be a valid `DUPLICATE_IN_SCAN`. A leading duplicate, a second first-seen/permanently-blocked occurrence, or any other baseline reset makes source evidence `UNKNOWN`. Queue eligibility comes only from a valid eligible `FIRST_SEEN` baseline; a later occurrence can never cancel an ineligible model/reject/permanently-blocked baseline.

The audit then requires the baseline-derived eligible hash set to equal the queue hash set. An eligible baseline followed by later-page duplicates is legal, while a hash whose baseline is rejected, model-ineligible, or permanently blocked must be absent from the queue. Equal `scan_order` values are resolved by row `id`; that tie-break fixes the canonical event-array order without emitting the row ID, so repeated digest calculation is stable. Model sample false-`APPLY` remains a separate model-quality gate; it no longer substitutes for this selected-run database proof. Later delivery updates do not change the source digest.

## Audit output

The report contains one `PASS` or `FAIL` row for each of the 17 technical acceptance checks. Section 17 of the technical work order has 16 bullets; its final combined bullet is represented as two independently auditable rows: read-only safety and staged `1 → 3 → 10 → 30` delivery. The report also contains seven rows corresponding to the Section 20 completion definition.

Only aggregate counts, statuses, redacted timestamps, and artifact digests are emitted. Database paths, run IDs, job/idempotency values, and source text are omitted. Any failed or missing gate makes `overallStatus` `FAIL` and the command exits nonzero.

## Run the audit

```powershell
npm run acceptance:audit -- `
  --database "C:\private\boss-auto.sqlite" `
  --run-id "private-run-id" `
  --read-only-report "artifacts\acceptance\read-only-report.json" `
  --model-quality "artifacts\acceptance\model-quality-samples.json" `
  --evidence "artifacts\acceptance\live-evidence.json" `
  --installer "release\desktop\BossAutoApply-Setup-0.1.0.exe" `
  --extension "release\boss-auto-extension-0.1.0.zip" `
  --output "artifacts\acceptance\final-audit.json"
```

Run `npm run verify` and `npm run package` immediately before the final audit, record their actual completion times/results/test counts, and calculate SHA-256 for both produced artifacts. A report is not proof that an external platform accepted an action; the user must independently verify every live stage at action time. If no real live delivery has been performed, stop here—the correct audit result is failure.

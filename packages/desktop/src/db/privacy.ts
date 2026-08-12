import { createHash } from 'node:crypto';

export function hashAcceptanceFingerprint(stableFingerprint: string): string {
  if (/^sha256:[a-f0-9]{64}$/u.test(stableFingerprint)) {
    return stableFingerprint;
  }
  return `sha256:${createHash('sha256').update(stableFingerprint).digest('hex')}`;
}

import { createHash } from 'node:crypto';

import type { JobCandidate } from './contracts.js';

function normalizeIdentityPart(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replace(/[\p{White_Space}\p{Punctuation}]+/gu, '');
}

function normalizeUrl(value: string): string {
  const url = new URL(value);
  url.search = '';
  url.hash = '';
  return `${url.origin.toLocaleLowerCase('en-US')}${url.pathname.replace(/\/+$/u, '')}`;
}

export function fingerprintJob(job: JobCandidate): string {
  if (job.bossJobId) {
    return `boss:${job.bossJobId}`;
  }

  const identity = [
    normalizeIdentityPart(job.company),
    normalizeIdentityPart(job.title),
    normalizeIdentityPart(job.city),
    normalizeIdentityPart(job.district),
    normalizeUrl(job.url),
  ].join('|');
  return `fallback:${createHash('sha256').update(identity).digest('hex')}`;
}

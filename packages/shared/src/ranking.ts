import type { JobCandidate } from './contracts.js';
import type { CityBucket, RecruiterActivity } from './domain.js';

export type RankedCandidate = JobCandidate & { aiScore: number };

const cityPriority: Record<CityBucket, number> = {
  NANJING: 3,
  JURONG: 2,
  ZHENJIANG_OTHER: 1,
};

const activityPriority: Record<RecruiterActivity, number> = {
  NOW: 5,
  TODAY: 4,
  WEEK: 3,
  OTHER: 2,
  UNKNOWN: 1,
};

export function bucketCity(job: Pick<JobCandidate, 'city' | 'district'>): CityBucket {
  if (/南京/iu.test(`${job.city}${job.district}`)) {
    return 'NANJING';
  }
  if (/句容/iu.test(`${job.city}${job.district}`)) {
    return 'JURONG';
  }
  return 'ZHENJIANG_OTHER';
}

function normalizedCompany(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase('zh-CN');
}

export function rankCandidates(
  candidates: readonly RankedCandidate[],
  intentCompanies: readonly string[],
): RankedCandidate[] {
  const intentions = new Set(intentCompanies.map(normalizedCompany));
  return [...candidates].sort((left, right) => {
    const comparisons = [
      cityPriority[bucketCity(right)] - cityPriority[bucketCity(left)],
      Number(intentions.has(normalizedCompany(right.company))) - Number(intentions.has(normalizedCompany(left.company))),
      activityPriority[right.recruiterActivity] - activityPriority[left.recruiterActivity],
      new Date(right.publishedAt).getTime() - new Date(left.publishedAt).getTime(),
      right.aiScore - left.aiScore,
      left.scanOrder - right.scanOrder,
    ];
    return comparisons.find((comparison) => comparison !== 0) ?? 0;
  });
}

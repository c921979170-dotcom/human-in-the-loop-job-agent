import type { JobCandidate } from '@boss-auto/shared';

export const modelDecisionJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['decision', 'score', 'reason', 'matchedSignals'],
  properties: {
    decision: { type: 'string', enum: ['APPLY', 'SKIP'] },
    score: { type: 'integer', minimum: 0, maximum: 100 },
    reason: { type: 'string', minLength: 1, maxLength: 240 },
    matchedSignals: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string', minLength: 1, maxLength: 80 },
    },
  },
} as const;

export function buildClassificationMessages(
  job: JobCandidate,
  ruleSignals: readonly string[],
  minimumApplyScore = 60,
): Array<{ role: 'system' | 'user'; content: string }> {
  const relevanceSignals = ruleSignals.filter(
    (signal) => signal !== '当前BOSS搜索结果（时间未公开）',
  );
  const candidate = {
    title: job.title,
    description: job.description,
    companyDescription: job.companyDescription,
    city: job.city,
    ruleSignals: relevanceSignals,
  };

  return [
    {
      role: 'system',
      content: [
        '判断这个职位是否属于IT运维、软件技术支持，或与 AI、大模型、智能应用、AI 编程、模型部署运维有关。',
        'IT系统、软件、网络、数据库、桌面运维或技术支持可以 APPLY。',
        '企业智能知识库应判断为 APPLY；传统设备、机械或非智能化岗位应判断为 SKIP。',
        '物业、机械、产线、电气、弱电、基站现场维护没有明确智能技术关系时必须 SKIP。',
        `APPLY 的 score 必须大于等于 ${minimumApplyScore}，SKIP 的 score 必须低于 ${minimumApplyScore}。`,
        '只按指定 JSON 结构返回。',
      ].join(''),
    },
    {
      role: 'user',
      content: JSON.stringify({ candidate }),
    },
  ];
}

import type { JobCandidate } from './contracts.js';

export type HardRuleResult =
  | { kind: 'REJECT'; code: 'ALREADY_CONTACTED' | 'EXCLUDED_ROLE' | 'OUTSIDE_LOCATION' | 'STALE_JOB' | 'INVALID_DATE'; reason: string; signals: string[] }
  | { kind: 'APPLY'; score: number; reason: string; signals: string[] }
  | { kind: 'MODEL'; reason: string; signals: string[] };

const excludedPatterns: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  { code: '销售', pattern: /(?:电话)?销售|课程顾问|招生/iu },
  { code: '纯客服', pattern: /纯客服|客服专员|呼叫中心|接听客服/iu },
  { code: '金融推广', pattern: /保险|贷款|金融产品推广/iu },
  { code: '收费培训', pattern: /收费培训|缴纳.{0,6}(?:培训)?费|先交费/iu },
];

const nonItPhysicalPatterns: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  { code: '物业设施运维', pattern: /物业|水电|空调|消防设施/iu },
  { code: '机械设备运维', pattern: /机械设备|设备点检|润滑|备件管理/iu },
  { code: '产线现场运维', pattern: /生产线|产线|控制柜|传感器|电机维护/iu },
  { code: '电气现场运维', pattern: /配电柜|变频器|电气图纸/iu },
  { code: '弱电现场维护', pattern: /摄像头|门禁|停车系统/iu },
  { code: '通信现场维护', pattern: /基站巡检|传输设备|线路抢修/iu },
];

const strongSignals: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '人工智能', pattern: /人工智能|\bAI\b/iu },
  { label: '大模型', pattern: /大模型|\bLLM\b/iu },
  { label: '智能体', pattern: /智能体|\bAgent\b/iu },
  { label: 'AIGC', pattern: /\bAIGC\b/iu },
  { label: 'RAG', pattern: /\bRAG\b|向量检索/iu },
  { label: '模型推理部署', pattern: /模型(?:推理|部署)|推理服务/iu },
  { label: 'Ollama', pattern: /\bOllama\b/iu },
  { label: 'vLLM', pattern: /\bvLLM\b/iu },
  { label: 'AI编程', pattern: /Vibe\s*Coding|AI\s*(?:编程|Coding)|Copilot/iu },
];

function isAllowedLocation(job: JobCandidate): boolean {
  const location = `${job.city}${job.district}`;
  return /南京|镇江|句容/iu.test(location);
}

export function evaluateHardRules(
  job: JobCandidate,
  now: Date,
  freshnessDays = 7,
  options: { allowUndatedCurrentSearch?: boolean } = {},
): HardRuleResult {
  if (job.communicationState !== 'NEW') {
    return { kind: 'REJECT', code: 'ALREADY_CONTACTED', reason: '岗位已经沟通过或状态不明确', signals: [] };
  }

  if (!isAllowedLocation(job)) {
    return { kind: 'REJECT', code: 'OUTSIDE_LOCATION', reason: '实际工作地点不在南京或镇江', signals: [] };
  }

  if (job.publishedAt === '') {
    if (options.allowUndatedCurrentSearch !== true) {
      return { kind: 'REJECT', code: 'INVALID_DATE', reason: '职位发布时间无法确认', signals: [] };
    }
  } else {
    const publishedAt = new Date(job.publishedAt);
    if (Number.isNaN(publishedAt.getTime())) {
      return { kind: 'REJECT', code: 'INVALID_DATE', reason: '职位发布时间无法确认', signals: [] };
    }
    const ageMs = now.getTime() - publishedAt.getTime();
    if (ageMs > freshnessDays * 24 * 60 * 60 * 1_000) {
      return { kind: 'REJECT', code: 'STALE_JOB', reason: `职位超过${freshnessDays}天`, signals: [] };
    }
  }

  const publicText = `${job.title}\n${job.description}\n${job.companyDescription}`;
  const exclusion = excludedPatterns.find(({ pattern }) => pattern.test(publicText));
  if (exclusion) {
    return { kind: 'REJECT', code: 'EXCLUDED_ROLE', reason: `命中硬排除项：${exclusion.code}`, signals: [exclusion.code] };
  }

  const strongSignalLabels = strongSignals
    .filter(({ pattern }) => pattern.test(publicText))
    .map(({ label }) => label);
  const physicalExclusion = nonItPhysicalPatterns.find(({ pattern }) => pattern.test(publicText));
  if (strongSignalLabels.length === 0 && physicalExclusion !== undefined) {
    return {
      kind: 'REJECT',
      code: 'EXCLUDED_ROLE',
      reason: `命中非IT物理运维排除项：${physicalExclusion.code}`,
      signals: [physicalExclusion.code],
    };
  }
  const signals = [...strongSignalLabels];
  if (strongSignalLabels.length > 0) {
    return { kind: 'APPLY', score: 90, reason: `命中明确AI信号：${strongSignalLabels.join('、')}`, signals };
  }

  const automationSignals = /自动化/iu.test(publicText) ? ['自动化'] : [];
  return {
    kind: 'MODEL',
    reason: /自动化/iu.test(publicText) ? '自动化语境需要本地模型判定' : '未命中明确AI信号，需要本地模型判定',
    signals: automationSignals,
  };
}

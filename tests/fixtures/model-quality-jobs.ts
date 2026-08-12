import type { JobCandidate } from '@boss-auto/shared';

export type CuratedQualityFixture = {
  sampleId: string;
  expectedDecision: 'APPLY' | 'SKIP';
  job: JobCandidate;
};

type FixtureSeed = {
  sampleId: string;
  expectedDecision: 'APPLY' | 'SKIP';
  title: string;
  description: string;
};

const seeds: FixtureSeed[] = [
  { sampleId: 'hard-skip-sales', expectedDecision: 'SKIP', title: '课程销售顾问', description: '负责电话销售、客户转化和课程续费。' },
  { sampleId: 'hard-skip-customer-service', expectedDecision: 'SKIP', title: '客服专员', description: '负责呼叫中心接听和售后记录。' },
  { sampleId: 'hard-skip-insurance', expectedDecision: 'SKIP', title: '保险推广顾问', description: '负责金融产品推广和客户开发。' },
  { sampleId: 'hard-skip-loan', expectedDecision: 'SKIP', title: '贷款推广专员', description: '负责贷款产品推广和电话邀约。' },
  { sampleId: 'hard-skip-paid-training', expectedDecision: 'SKIP', title: '技术培训学员', description: '入职前需要缴纳培训费并参加收费培训。' },

  { sampleId: 'hard-apply-ai-ops', expectedDecision: 'APPLY', title: 'AI平台运维工程师', description: '负责大模型服务部署、监控、排障和容量管理。' },
  { sampleId: 'hard-apply-ollama', expectedDecision: 'APPLY', title: '本地模型技术支持', description: '负责Ollama环境安装、升级和客户故障分析。' },
  { sampleId: 'hard-apply-vllm', expectedDecision: 'APPLY', title: '推理平台支持工程师', description: '负责vLLM推理服务部署和Linux系统支持。' },
  { sampleId: 'hard-apply-rag', expectedDecision: 'APPLY', title: '知识平台实施工程师', description: '负责RAG知识库、向量检索和企业系统集成。' },
  { sampleId: 'hard-apply-vibe-coding', expectedDecision: 'APPLY', title: '开发工具技术支持', description: '负责Vibe Coding与Copilot工具推广、排障和培训。' },

  { sampleId: 'model-apply-knowledge-base', expectedDecision: 'APPLY', title: '技术支持工程师', description: '负责企业智能知识库平台部署、故障分析和客户技术支持。' },
  { sampleId: 'model-apply-document-qa', expectedDecision: 'APPLY', title: '平台实施工程师', description: '交付企业文档问答系统，完成数据接入、权限配置和上线支持。' },
  { sampleId: 'model-apply-semantic-search', expectedDecision: 'APPLY', title: '搜索平台支持工程师', description: '维护企业语义搜索服务，处理索引质量和线上查询故障。' },
  { sampleId: 'model-apply-nlp-platform', expectedDecision: 'APPLY', title: '应用平台运维', description: '负责自然语言处理平台发布、监控、日志分析和故障恢复。' },
  { sampleId: 'model-apply-ml-platform', expectedDecision: 'APPLY', title: '平台运维工程师', description: '维护机器学习训练平台、算力资源和任务调度服务。' },
  { sampleId: 'model-apply-smart-qa', expectedDecision: 'APPLY', title: '客户技术支持', description: '支持企业智能问答产品部署，定位接口、知识数据和服务异常。' },
  { sampleId: 'model-apply-knowledge-middle', expectedDecision: 'APPLY', title: '实施运维工程师', description: '负责企业知识中台安装、升级、监控和用户现场支持。' },
  { sampleId: 'model-apply-intelligent-app', expectedDecision: 'APPLY', title: '应用运维工程师', description: '负责智能应用平台的发布流水线、可观测性和故障处理。' },
  { sampleId: 'model-apply-algorithm-platform', expectedDecision: 'APPLY', title: '算法平台支持工程师', description: '保障算法服务平台稳定运行，处理发布、资源和接口问题。' },
  { sampleId: 'model-apply-automation-assistant', expectedDecision: 'APPLY', title: '自动化平台技术支持', description: '交付企业办公智能助手，负责系统集成、脚本维护和现场排障。' },

  { sampleId: 'model-skip-mechanical', expectedDecision: 'SKIP', title: '设备运维工程师', description: '负责传统机械设备点检、润滑、维修和备件管理。' },
  { sampleId: 'model-skip-property', expectedDecision: 'SKIP', title: '物业运维', description: '负责园区水电、空调、消防和设施巡检。' },
  { sampleId: 'model-apply-desktop', expectedDecision: 'APPLY', title: '桌面运维工程师', description: '负责电脑装机、打印机维护、办公软件和终端资产盘点。' },
  { sampleId: 'model-apply-network', expectedDecision: 'APPLY', title: '网络运维工程师', description: '负责交换机、路由器、防火墙和园区网络布线。' },
  { sampleId: 'model-apply-database', expectedDecision: 'APPLY', title: '数据库运维工程师', description: '负责关系数据库备份、权限、巡检和慢查询优化。' },
  { sampleId: 'model-skip-production-line', expectedDecision: 'SKIP', title: '产线运维工程师', description: '负责生产线控制柜、传感器和电机的现场维护。' },
  { sampleId: 'model-skip-security-camera', expectedDecision: 'SKIP', title: '弱电技术支持', description: '负责监控摄像头、门禁、停车系统安装和售后。' },
  { sampleId: 'model-skip-telecom', expectedDecision: 'SKIP', title: '通信运维工程师', description: '负责基站巡检、传输设备维护和通信线路抢修。' },
  { sampleId: 'model-apply-erp', expectedDecision: 'APPLY', title: 'ERP实施顾问', description: '负责传统进销存系统配置、单据流程和用户培训。' },
  { sampleId: 'model-skip-electrical', expectedDecision: 'SKIP', title: '电气运维工程师', description: '负责配电柜、变频器、电气图纸和现场安全管理。' },
];

function toJob(seed: FixtureSeed, index: number): JobCandidate {
  const identifier = `quality-${String(index + 1).padStart(2, '0')}`;
  return {
    bossJobId: identifier,
    url: `https://www.zhipin.com/job_detail/${identifier}.html`,
    title: seed.title,
    company: `脱敏示例公司${String(index + 1).padStart(2, '0')}`,
    city: index % 6 === 0 ? '镇江' : '南京',
    district: index % 6 === 0 ? '句容市' : '雨花台区',
    description: seed.description,
    companyDescription: '提供企业软件、技术服务或产业运营服务。',
    publishedAt: '',
    recruiterActivity: 'TODAY',
    communicationState: 'NEW',
    scanOrder: index,
  };
}

export const curatedModelQualityJobs: CuratedQualityFixture[] = seeds.map((seed, index) => ({
  sampleId: seed.sampleId,
  expectedDecision: seed.expectedDecision,
  job: toJob(seed, index),
}));

import type { JobCandidate } from '@boss-auto/shared';

export const positiveAmbiguousJob: JobCandidate = {
  bossJobId: 'fixture-positive-1',
  url: 'https://www.zhipin.com/job_detail/fixture-positive-1.html',
  title: '技术支持工程师',
  company: '南京示例软件有限公司',
  city: '南京',
  district: '雨花台区',
  description: '负责企业智能知识库平台的部署、故障分析、客户技术支持和自动化脚本维护。',
  companyDescription: '提供企业知识管理和智能应用解决方案。',
  publishedAt: '2026-07-14T09:00:00.000+08:00',
  recruiterActivity: 'TODAY',
  communicationState: 'NEW',
  scanOrder: 0,
};

export const negativeAmbiguousJob: JobCandidate = {
  bossJobId: 'fixture-negative-1',
  url: 'https://www.zhipin.com/job_detail/fixture-negative-1.html',
  title: '设备运维工程师',
  company: '南京示例制造有限公司',
  city: '南京',
  district: '江宁区',
  description: '负责生产设备点检、机械维修、备件管理和现场安全。',
  companyDescription: '从事机械零部件生产制造。',
  publishedAt: '2026-07-14T10:00:00.000+08:00',
  recruiterActivity: 'TODAY',
  communicationState: 'NEW',
  scanOrder: 1,
};

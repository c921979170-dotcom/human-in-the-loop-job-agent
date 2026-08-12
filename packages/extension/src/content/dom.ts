export class DomAdapterError extends Error {
  public readonly code = 'UNKNOWN_DOM';

  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DomAdapterError';
  }
}

export const bossSelectors = {
  searchRoot: '[data-boss-search-results], .job-list-container, .rec-job-list',
  searchRootVariants: ['.rec-job-list', '[data-boss-search-results]', '.job-list-container'],
  jobCard: '[data-job-card], .job-card-wrapper, .job-card-box',
  jobLink: '[data-job-link], a.job-card-left, a.job-name',
  searchCardLocation: '[data-job-location], .job-area, .company-location',
  nextPage: '[data-next-page], a[ka="page-next"], .options-pages a.next',
  detailRoot:
    '[data-boss-job-detail], .job-detail-box, .job-detail-container, .job-primary.detail-box',
  title: '[data-job-title], .job-name, h1',
  company: '[data-company-name], .company-name',
  location: '[data-job-location], .location-address, .job-address-desc',
  description: '[data-job-description], .job-detail-section .job-sec-text',
  companyDescription: '[data-company-description], .company-info-box .company-intro',
  publishedAt: '[data-published-at], time.job-publish-time',
  recruiterActivity: '[data-recruiter-activity], .boss-active-time',
  communicationState: '[data-communication-state], .op-btn-chat, .btn-startchat',
  greetingStatus: '[data-greeting-status]',
  resumeTrigger: '[data-send-resume]',
  existingResume: '[data-existing-resume]',
  resumeStatus: '[data-resume-status]',
  securityChallenge:
    '[data-security-challenge], .geetest_panel, iframe[src*="captcha"], iframe[src*="verify"]',
} as const;

export function uniqueElement(root: ParentNode, selector: string, field: string): Element {
  const elements = root.querySelectorAll(selector);
  if (elements.length !== 1) {
    throw new DomAdapterError(`${field} expected exactly one element, found ${elements.length}`);
  }
  const element = elements.item(0);
  if (element === null) {
    throw new DomAdapterError(`${field} element is unavailable`);
  }
  return element;
}

export function visibleText(root: ParentNode, selector: string, field: string): string {
  const text = uniqueElement(root, selector, field).textContent?.replace(/\s+/gu, ' ').trim() ?? '';
  if (text.length === 0) {
    throw new DomAdapterError(`${field} is empty`);
  }
  return text;
}

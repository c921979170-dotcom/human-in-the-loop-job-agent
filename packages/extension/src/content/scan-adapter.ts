import {
  JobCandidateSchema,
  type JobCandidate,
} from '@boss-auto/shared/contracts';

import { bossSelectors, DomAdapterError, uniqueElement, visibleText } from './dom.js';

export { DomAdapterError } from './dom.js';

export type ScanPageKind = 'SEARCH' | 'DETAIL' | 'UNKNOWN';

function searchRoot(document: Document, required: boolean): Element | null {
  for (const selector of bossSelectors.searchRootVariants) {
    const elements = document.querySelectorAll(selector);
    if (elements.length > 1) {
      throw new DomAdapterError(
        `search root variant ${selector} expected at most one element, found ${elements.length}`,
      );
    }
    const element = elements.item(0);
    if (element !== null) {
      return element;
    }
  }
  if (required) {
    throw new DomAdapterError('search root expected exactly one element, found 0');
  }
  return null;
}

export function detectScanPageKind(document: Document): ScanPageKind {
  const detailRoots = document.querySelectorAll(bossSelectors.detailRoot);
  try {
    if (searchRoot(document, false) !== null) {
      return 'SEARCH';
    }
  } catch {
    return 'UNKNOWN';
  }
  if (detailRoots.length === 1) {
    return 'DETAIL';
  }
  return 'UNKNOWN';
}

export function describeScanPageStructure(document: Document): string {
  const searchRoots = document.querySelectorAll(bossSelectors.searchRoot).length;
  const detailRoots = document.querySelectorAll(bossSelectors.detailRoot).length;
  const cards = document.querySelectorAll(bossSelectors.jobCard);
  const ancestry: string[] = [];
  let current: Element | null = cards.item(0);
  while (current !== null && ancestry.length < 6 && current.tagName.toLocaleLowerCase() !== 'body') {
    const classes = Array.from(current.classList)
      .slice(0, 3)
      .map((value) => value.replace(/[^a-z0-9_-]/giu, ''))
      .filter((value) => value.length > 0)
      .join('.');
    ancestry.push(
      `${current.tagName.toLocaleLowerCase()}${classes.length > 0 ? `.${classes}` : ''}`,
    );
    current = current.parentElement;
  }
  return `searchRoots=${searchRoots}; detailRoots=${detailRoots}; cards=${cards.length}; firstCardPath=${ancestry.join('>')}`.slice(
    0,
    300,
  );
}

export function describeSearchLocationCandidates(document: Document): string {
  const root = searchRoot(document, false);
  if (root === null) {
    return 'searchLocationCandidates=search-root-unavailable';
  }
  const candidates = Array.from(root.querySelectorAll(bossSelectors.jobCard))
    .slice(0, 4)
    .flatMap((card) => Array.from(card.querySelectorAll('*')))
    .map((element) => {
      const directText = Array.from(element.childNodes)
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent ?? '')
        .join(' ')
        .replace(/\s+/gu, ' ')
        .trim();
      if (!/^(?:南京|镇江|句容)(?:市|[·•|,，/\s-].+)?$/u.test(directText)) {
        return null;
      }
      const classes = Array.from(element.classList)
        .slice(0, 3)
        .map((value) => value.replace(/[^a-z0-9_-]/giu, ''))
        .filter((value) => value.length > 0)
        .join('.');
      return `${element.tagName.toLocaleLowerCase()}${classes.length > 0 ? `.${classes}` : ''}=${directText.slice(0, 40)}`;
    })
    .filter((value): value is string => value !== null)
    .filter((value, index, values) => values.indexOf(value) === index)
    .slice(0, 12);
  return `searchLocationCandidates(${candidates.length})=[${candidates.join('|')}]`.slice(
    0,
    360,
  );
}

export function describeJobDetailStructure(document: Document): string {
  const detailLike = Array.from(
    document.querySelectorAll(
      '[class*="job-detail"], [class*="job-primary"], [class*="job-banner"]',
    ),
  );
  const descriptors = detailLike.slice(0, 8).map((element) => {
    const classes = Array.from(element.classList)
      .slice(0, 3)
      .map((value) => value.replace(/[^a-z0-9_-]/giu, ''))
      .filter((value) => value.length > 0)
      .join('.');
    return `${element.tagName.toLocaleLowerCase()}${classes.length > 0 ? `.${classes}` : ''}`;
  });
  const title = document.title.replace(/[\r\n;[\]]+/gu, ' ').trim().slice(0, 80);
  const jobNames = document.querySelectorAll('.job-name').length;
  const securityChallenges = document.querySelectorAll(bossSelectors.securityChallenge).length;
  return `title=${title}; jobNames=${jobNames}; security=${securityChallenges}; detailLike(${detailLike.length})=[${descriptors.join('|')}]`.slice(
    0,
    320,
  );
}

export function describeJobDescriptionStructure(document: Document): string {
  const descriptions = Array.from(document.querySelectorAll(bossSelectors.description));
  const entries = descriptions.slice(0, 4).map((description) => {
    const path: string[] = [];
    let current: Element | null = description;
    while (current !== null && path.length < 4) {
      const classes = Array.from(current.classList)
        .slice(0, 3)
        .map((value) => value.replace(/[^a-z0-9_-]/giu, ''))
        .filter((value) => value.length > 0)
        .join('.');
      path.push(
        `${current.tagName.toLocaleLowerCase()}${classes.length > 0 ? `.${classes}` : ''}`,
      );
      current = current.parentElement;
    }
    const section =
      description.closest('.job-detail-section, section') ?? description.parentElement;
    const headings = Array.from(
      section?.querySelectorAll('h1, h2, h3, h4, [class*="title"]') ?? [],
    )
      .map((heading) => heading.textContent?.replace(/\s+/gu, ' ').trim() ?? '')
      .filter((text, index, values) => text.length > 0 && values.indexOf(text) === index)
      .slice(0, 4);
    return `${path.join('>')} headings=[${headings.join('|')}]`;
  });
  return `descriptions=${descriptions.length}; ${entries.join('; ')}`.slice(0, 360);
}

export function describeCommunicationStructure(document: Document): string {
  const publicLabels =
    /^(?:立即沟通|继续沟通|已投递|已沟通|沟通中|等待回复|职位已关闭|停止招聘)$/u;
  const controls = Array.from(document.querySelectorAll('button, a, [role="button"]'))
    .filter((element) => {
      const text = (element.textContent ?? '').replace(/\s+/gu, ' ').trim();
      return (
        publicLabels.test(text) ||
        Array.from(element.classList).some((className) =>
          /(?:chat|communicat|greet)/iu.test(className),
        )
      );
    })
    .slice(0, 8)
    .map((element) => {
      const classes = Array.from(element.classList)
        .slice(0, 3)
        .map((value) => value.replace(/[^a-z0-9_-]/giu, ''))
        .filter((value) => value.length > 0)
        .join('.');
      const text = (element.textContent ?? '').replace(/\s+/gu, ' ').trim().slice(0, 32);
      return `${element.tagName.toLocaleLowerCase()}${classes.length > 0 ? `.${classes}` : ''}=${text}`;
    });
  return `communicationControls(${controls.length})=[${controls.join('|')}]`.slice(0, 300);
}

export function describePublishedTimeStructure(document: Document): string {
  const dateLike = Array.from(
    document.querySelectorAll('time, [class*="publish"], [class*="update"], [class*="time"]'),
  );
  const elements = dateLike.slice(0, 6).map((element) => {
    const classes = Array.from(element.classList)
      .slice(0, 3)
      .map((value) => value.replace(/[^a-z0-9_-]/giu, ''))
      .filter((value) => value.length > 0)
      .join('.');
    const text = (element.textContent ?? '').replace(/\s+/gu, ' ').trim().slice(0, 48);
    return `${element.tagName.toLocaleLowerCase()}${classes.length > 0 ? `.${classes}` : ''}=${text}`;
  });
  const markers = new Set<string>();
  const markerPattern =
    /__INITIAL_STATE__|zpData|datePosted|datePublished|lastModifyTime|publishTime|updateTime|createTime/giu;
  for (const script of Array.from(document.scripts)) {
    for (const match of script.textContent?.matchAll(markerPattern) ?? []) {
      if (match[0] !== undefined) {
        markers.add(match[0]);
      }
    }
  }
  const allResourcePaths = Array.from(
    document.defaultView?.performance.getEntriesByType('resource') ?? [],
  )
    .map((entry) => {
      try {
        const url = new URL(entry.name);
        return url.origin === 'https://www.zhipin.com' && url.pathname.startsWith('/wapi/')
          ? url.pathname
          : null;
      } catch {
        return null;
      }
    })
    .filter((value): value is string => value !== null)
    .filter((value, index, values) => values.indexOf(value) === index);
  const relevantResourcePaths = allResourcePaths.filter((value) =>
    /job|recommend|detail|search|card|position/iu.test(value),
  );
  const resourcePaths = (
    relevantResourcePaths.length > 0 ? relevantResourcePaths : allResourcePaths.slice(-8)
  ).slice(0, 10);
  return `dateLike(${dateLike.length})=[${elements.join('|')}]; scripts=${document.scripts.length}; markers=[${Array.from(markers).join('|')}]; resources=[${resourcePaths.join('|')}]`.slice(
    0,
    440,
  );
}

export function resolveJobSourceUrl(sourceUrl: unknown, visibleUrl: string): string {
  const candidate = typeof sourceUrl === 'string' ? sourceUrl : visibleUrl;
  try {
    const url = new URL(candidate);
    if (
      url.origin !== 'https://www.zhipin.com' ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      !/^\/job_detail\/[^/]+(?:\.html)?$/u.test(url.pathname)
    ) {
      throw new Error('invalid source job URL');
    }
    url.hash = '';
    return url.href;
  } catch (error) {
    throw new DomAdapterError('invalid source job URL', { cause: error });
  }
}

function stableJobId(root: Element, pageUrl: string): string {
  const attribute = root.getAttribute('data-job-id')?.trim();
  if (attribute !== undefined && attribute.length > 0) {
    return attribute;
  }
  const match = new URL(pageUrl).pathname.match(/\/job_detail\/([^/.]+)(?:\.html)?$/u);
  if (match?.[1] === undefined || match[1].length === 0) {
    throw new DomAdapterError('stable job ID is missing');
  }
  return match[1];
}

function parseLocation(value: string): { city: string; district: string } {
  const parts = value
    .split(/\s*[·•|,，/-]\s*/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const city = parts[0];
  const district = parts.slice(1).join(' · ');
  if (city !== undefined && district.length > 0) {
    return { city, district };
  }

  const compact = value.replace(/\s+/gu, '');
  for (const cityName of ['南京', '镇江'] as const) {
    if (!compact.startsWith(cityName)) {
      continue;
    }
    const afterCity = compact.slice(cityName.length).replace(/^市/u, '');
    const districtMatch = afterCity.match(/^(.{1,8}?(?:区|县|市))/u);
    if (districtMatch?.[1] !== undefined) {
      return { city: cityName, district: districtMatch[1] };
    }
    return { city: cityName, district: '' };
  }
  if (compact.startsWith('句容')) {
    return { city: '句容', district: '句容市' };
  }
  throw new DomAdapterError(`job location cannot be split into city and district: ${value}`);
}

function publicStructureSummary(document: Document, root: Element): string {
  const elementText = (element: Element): string =>
    (element.textContent?.replace(/\s+/gu, ' ').trim() ?? '')
      .replace(/[;|[\]]/gu, ' ')
      .slice(0, 48);
  const summarize = (scope: ParentNode, label: string, selector: string): string => {
    const elements = Array.from(scope.querySelectorAll(selector));
    const texts = elements
      .slice(0, 5)
      .map(elementText)
      .filter((text) => text.length > 0)
      .slice(0, 5);
    return `${label}(${elements.length})=[${texts.join('|')}]`;
  };
  const summarizeWithClass = (label: string, selector: string): string => {
    const elements = Array.from(root.querySelectorAll(selector));
    const values = elements.slice(0, 5).map((element) => {
      const classes = Array.from(element.classList).slice(0, 2).join('.');
      const identity = `${element.tagName.toLocaleLowerCase()}${classes.length > 0 ? `.${classes}` : ''}`;
      return `${identity}=${elementText(element)}`;
    });
    return `${label}(${elements.length})=[${values.join('|')}]`;
  };

  return [
    summarize(document, 'tags', 'ul[class*="tag-list"] > li'),
    summarize(document, 'addressLike', '[class*="location"], [class*="address"]'),
    summarize(document, 'headings', 'h1, h2, h3, h4'),
    summarizeWithClass('rootTags', 'ul[class*="tag-list"] > li'),
    summarizeWithClass('rootAddressLike', '[class*="location"], [class*="address"]'),
    summarizeWithClass('rootHeadings', 'h1, h2, h3, h4'),
  ]
    .join('; ')
    .slice(0, 360);
}

function readLocation(
  document: Document,
  root: Element,
  sourceLocation?: string,
): { city: string; district: string } {
  const detailLocations = root.querySelectorAll(bossSelectors.location);
  if (detailLocations.length > 1) {
    throw new DomAdapterError(
      `job location expected exactly one element, found ${detailLocations.length}`,
    );
  }

  if (detailLocations.length === 0) {
    const documentLocations = document.querySelectorAll(bossSelectors.location);
    if (documentLocations.length !== 1) {
      if (documentLocations.length === 0 && sourceLocation !== undefined) {
        return parseLocation(sourceLocation);
      }
      throw new DomAdapterError(
        `job location expected exactly one element, found ${documentLocations.length}; ${publicStructureSummary(document, root)}`,
      );
    }
  }

  const locationText =
    detailLocations.length === 1
      ? visibleText(root, bossSelectors.location, 'job location')
      : visibleText(document, bossSelectors.location, 'job location');
  return parseLocation(locationText);
}

function readUniquePublicText(
  document: Document,
  root: Element,
  selector: string,
  field: string,
): string {
  const rootElements = root.querySelectorAll(selector);
  if (rootElements.length === 1) {
    return visibleText(root, selector, field);
  }
  if (rootElements.length > 1) {
    throw new DomAdapterError(
      `${field} expected exactly one element, found ${rootElements.length}`,
    );
  }

  const documentElements = document.querySelectorAll(selector);
  if (documentElements.length !== 1) {
    const diagnostic =
      field === 'communication state' ? `; ${describeCommunicationStructure(document)}` : '';
    throw new DomAdapterError(
      `${field} expected exactly one element, found ${documentElements.length}${diagnostic}`,
    );
  }
  return visibleText(document, selector, field);
}

function readCompany(document: Document, root: Element): string {
  const rootCompanies = root.querySelectorAll(bossSelectors.company);
  if (rootCompanies.length === 1) {
    return visibleText(root, bossSelectors.company, 'company name');
  }
  if (rootCompanies.length > 1) {
    throw new DomAdapterError(
      `company name expected exactly one element, found ${rootCompanies.length}`,
    );
  }

  const documentCompanies = document.querySelectorAll(bossSelectors.company);
  if (documentCompanies.length === 1) {
    return visibleText(document, bossSelectors.company, 'company name');
  }

  const titleMatch = document.title.trim().match(/^「.+招聘」_(.+)招聘-BOSS直聘$/u);
  const company = titleMatch?.[1]?.trim();
  if (company !== undefined && company.length > 0) {
    return company;
  }
  throw new DomAdapterError(
    `company name expected exactly one element, found ${documentCompanies.length}`,
  );
}

function readJobDescription(document: Document, root: Element): string {
  const rootDescriptions = root.querySelectorAll(bossSelectors.description);
  if (rootDescriptions.length === 1) {
    return visibleText(root, bossSelectors.description, 'job description');
  }
  const documentDescriptions = document.querySelectorAll(bossSelectors.description);
  if (rootDescriptions.length === 0 && documentDescriptions.length === 1) {
    return visibleText(document, bossSelectors.description, 'job description');
  }

  const sections = Array.from(document.querySelectorAll('.job-detail-section, section'));
  const matchingSections = sections.filter((section) =>
    Array.from(section.querySelectorAll('h1, h2, h3, h4, .title')).some(
      (heading) =>
        (heading.textContent ?? '')
          .normalize('NFKC')
          .toLocaleLowerCase('zh-CN')
          .replace(/\s+/gu, '')
          .replace(/[a-z]+/giu, '')
          .replace(/直聘|来自/gu, '') === '职位描述',
    ),
  );
  if (matchingSections.length === 1) {
    const texts = Array.from(
      matchingSections[0]?.querySelectorAll(
        '[data-job-description], .job-sec-text, p.desc',
      ) ?? [],
    )
      .map((element) => element.textContent?.replace(/\s+/gu, ' ').trim() ?? '')
      .filter((text, index, values) => text.length > 0 && values.indexOf(text) === index);
    if (texts.length > 0) {
      return texts.join(' ');
    }
  }
  throw new DomAdapterError(
    `job description expected exactly one element, found ${documentDescriptions.length}; ${describeJobDescriptionStructure(document)}`,
  );
}

function readCompanyDescription(document: Document, root: Element): string {
  const rootDescriptions = root.querySelectorAll(bossSelectors.companyDescription);
  if (rootDescriptions.length === 1) {
    return visibleText(root, bossSelectors.companyDescription, 'company description');
  }
  const documentDescriptions = document.querySelectorAll(bossSelectors.companyDescription);
  if (rootDescriptions.length === 0 && documentDescriptions.length === 1) {
    return visibleText(document, bossSelectors.companyDescription, 'company description');
  }

  const matchingSections = Array.from(
    document.querySelectorAll('.job-detail-section, section, .company-info-box'),
  ).filter((section) =>
    Array.from(section.querySelectorAll('h1, h2, h3, h4, [class*="title"]')).some((heading) =>
      /^(?:公司介绍|公司简介)$/u.test(heading.textContent?.replace(/\s+/gu, ' ').trim() ?? ''),
    ),
  );
  if (matchingSections.length === 1) {
    const texts = Array.from(
      matchingSections[0]?.querySelectorAll(
        '[data-company-description], .company-intro, .job-sec-text, p.desc',
      ) ?? [],
    )
      .map((element) => element.textContent?.replace(/\s+/gu, ' ').trim() ?? '')
      .filter((text, index, values) => text.length > 0 && values.indexOf(text) === index);
    if (texts.length > 0) {
      return texts.join(' ');
    }
  }
  return '';
}

function parseRecruiterActivity(value: string): JobCandidate['recruiterActivity'] {
  if (/^(?:刚刚活跃|当前在线)$/u.test(value)) {
    return 'NOW';
  }
  if (/^今日活跃$/u.test(value)) {
    return 'TODAY';
  }
  if (/^(?:本周活跃|[1-7]日内活跃)$/u.test(value)) {
    return 'WEEK';
  }
  if (/^(?:近两周活跃|月内活跃)$/u.test(value)) {
    return 'OTHER';
  }
  if (/^(?:暂无活跃信息|活跃状态未知)$/u.test(value)) {
    return 'UNKNOWN';
  }
  throw new DomAdapterError(`unknown recruiter activity label: ${value}`);
}

function readRecruiterActivity(
  document: Document,
  root: Element,
): JobCandidate['recruiterActivity'] {
  const rootElements = root.querySelectorAll(bossSelectors.recruiterActivity);
  if (rootElements.length > 1) {
    throw new DomAdapterError(
      `recruiter activity expected at most one element in detail root, found ${rootElements.length}`,
    );
  }
  if (rootElements.length === 1) {
    return parseRecruiterActivity(
      visibleText(root, bossSelectors.recruiterActivity, 'recruiter activity'),
    );
  }

  const documentElements = document.querySelectorAll(bossSelectors.recruiterActivity);
  if (documentElements.length === 0) {
    return 'UNKNOWN';
  }
  if (documentElements.length !== 1) {
    throw new DomAdapterError(
      `recruiter activity expected at most one public element, found ${documentElements.length}`,
    );
  }
  return parseRecruiterActivity(
    visibleText(document, bossSelectors.recruiterActivity, 'recruiter activity'),
  );
}

function parseCommunicationState(value: string): JobCandidate['communicationState'] {
  if (/^立即沟通$/u.test(value)) {
    return 'NEW';
  }
  if (/^继续沟通$/u.test(value)) {
    return 'CONTINUE';
  }
  if (/^(?:已投递|已沟通)$/u.test(value)) {
    return 'APPLIED';
  }
  if (/^(?:沟通中|等待回复)$/u.test(value)) {
    return 'CONTACTED';
  }
  if (/^(?:职位已关闭|停止招聘)$/u.test(value)) {
    return 'CLOSED';
  }
  throw new DomAdapterError(`unknown communication state label: ${value}`);
}

function readPublishedAt(document: Document, root: Element): string {
  const fromElements = (scope: ParentNode): string | null => {
    const elements = scope.querySelectorAll(bossSelectors.publishedAt);
    if (elements.length === 0) {
      return null;
    }
    if (elements.length !== 1) {
      throw new DomAdapterError(
        `published time expected exactly one element, found ${elements.length}`,
      );
    }
    const value = elements.item(0)?.getAttribute('datetime')?.trim() ?? '';
    if (value.length === 0 || Number.isNaN(new Date(value).getTime())) {
      throw new DomAdapterError('published time must expose a valid datetime attribute');
    }
    return value;
  };

  const rootValue = fromElements(root);
  if (rootValue !== null) {
    return rootValue;
  }
  const documentValue = fromElements(document);
  if (documentValue !== null) {
    return documentValue;
  }

  const structuredDates: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value !== 'object' || value === null) {
      return;
    }
    for (const [key, nested] of Object.entries(value)) {
      if (
        (key === 'datePosted' || key === 'datePublished') &&
        typeof nested === 'string' &&
        !Number.isNaN(new Date(nested).getTime())
      ) {
        structuredDates.push(nested);
      } else {
        visit(nested);
      }
    }
  };
  for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      visit(JSON.parse(script.textContent ?? '') as unknown);
    } catch {
      continue;
    }
  }
  const uniqueDates = structuredDates.filter(
    (value, index, values) => values.indexOf(value) === index,
  );
  if (uniqueDates.length === 1) {
    return uniqueDates[0] as string;
  }
  if (uniqueDates.length === 0) {
    return '';
  }
  throw new DomAdapterError(
    `published time expected exactly one value, found ${uniqueDates.length}; ${describePublishedTimeStructure(document)}`,
  );
}

export type SearchJobReference = {
  url: string;
  location: string | null;
};

export function extractSearchJobReferences(document: Document): SearchJobReference[] {
  const root = searchRoot(document, true);
  if (root === null) {
    throw new DomAdapterError('search root is unavailable');
  }
  const cards = root.querySelectorAll(bossSelectors.jobCard);
  if (cards.length === 0) {
    throw new DomAdapterError('job cards expected at least one element, found 0');
  }
  const references: SearchJobReference[] = [];
  const seen = new Set<string>();
  cards.forEach((card) => {
    const link = uniqueElement(card, bossSelectors.jobLink, 'job link');
    const rawHref = link.getAttribute('href');
    if (rawHref === null) {
      throw new DomAdapterError('job link is missing href');
    }
    const url = new URL(rawHref, 'https://www.zhipin.com');
    if (
      url.origin !== 'https://www.zhipin.com' ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      !/^\/job_detail\/[^/]+(?:\.html)?$/u.test(url.pathname)
    ) {
      throw new DomAdapterError('unexpected job link structure');
    }
    if (!seen.has(url.href)) {
      seen.add(url.href);
      const locations = card.querySelectorAll(bossSelectors.searchCardLocation);
      if (locations.length > 1) {
        throw new DomAdapterError(
          `search-card location expected at most one element, found ${locations.length}`,
        );
      }
      const location =
        locations.length === 1
          ? visibleText(card, bossSelectors.searchCardLocation, 'search-card location')
          : null;
      references.push({ url: url.href, location });
    }
  });
  if (references.length === 0) {
    throw new DomAdapterError('job links expected at least one element, found 0');
  }
  return references;
}

export function extractSearchJobLinks(document: Document): string[] {
  return extractSearchJobReferences(document).map((reference) => reference.url);
}

export function extractNextSearchPageUrl(document: Document, pageUrl: string): string | null {
  const elements = document.querySelectorAll(bossSelectors.nextPage);
  if (elements.length === 0) {
    return null;
  }
  if (elements.length !== 1) {
    throw new DomAdapterError(`next page expected at most one element, found ${elements.length}`);
  }
  const element = elements.item(0);
  if (
    element === null ||
    element.getAttribute('aria-disabled') === 'true' ||
    element.classList.contains('disabled')
  ) {
    return null;
  }
  const href = element.getAttribute('href');
  if (href === null || href.trim().length === 0) {
    throw new DomAdapterError('next page link is missing href');
  }
  const url = new URL(href, pageUrl);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'www.zhipin.com' ||
    !url.pathname.startsWith('/web/geek/')
  ) {
    throw new DomAdapterError(`unexpected next page link: ${url.href}`);
  }
  url.hash = '';
  return url.href;
}

export function extractJobCandidate(
  document: Document,
  pageUrl: string,
  scanOrder: number,
  sourceLocation?: string,
): JobCandidate {
  const detailRoots = document.querySelectorAll(bossSelectors.detailRoot);
  if (detailRoots.length !== 1) {
    throw new DomAdapterError(
      `job detail root expected exactly one element, found ${detailRoots.length}; ${describeJobDetailStructure(document)}`,
    );
  }
  const root = detailRoots.item(0);
  if (root === null) {
    throw new DomAdapterError('job detail root is unavailable');
  }
  const location = readLocation(document, root, sourceLocation);
  const candidate = {
    bossJobId: stableJobId(root, pageUrl),
    url: pageUrl,
    title: visibleText(root, bossSelectors.title, 'job title'),
    company: readCompany(document, root),
    ...location,
    description: readJobDescription(document, root),
    companyDescription: readCompanyDescription(document, root),
    publishedAt: readPublishedAt(document, root),
    recruiterActivity: readRecruiterActivity(document, root),
    communicationState: parseCommunicationState(
      readUniquePublicText(
        document,
        root,
        bossSelectors.communicationState,
        'communication state',
      ),
    ),
    scanOrder,
  };
  return JobCandidateSchema.parse(candidate);
}

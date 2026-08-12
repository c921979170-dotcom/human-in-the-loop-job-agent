// @vitest-environment jsdom

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  detectScanPageKind,
  describeScanPageStructure,
  describeJobDetailStructure,
  describeJobDescriptionStructure,
  describeCommunicationStructure,
  describePublishedTimeStructure,
  describeSearchLocationCandidates,
  DomAdapterError,
  extractJobCandidate,
  extractNextSearchPageUrl,
  extractSearchJobReferences,
  extractSearchJobLinks,
  resolveJobSourceUrl,
} from './scan-adapter.js';

let searchHtml = '';
let liveSearchHtml = '';
let detailHtml = '';

beforeAll(async () => {
  searchHtml = await readFile(resolve(import.meta.dirname, '../../../../tests/mock-boss/search.html'), 'utf8');
  liveSearchHtml = await readFile(
    resolve(import.meta.dirname, '../../../../tests/mock-boss/search-live.html'),
    'utf8',
  );
  detailHtml = await readFile(
    resolve(import.meta.dirname, '../../../../tests/mock-boss/job-detail.html'),
    'utf8',
  );
});

function documentFrom(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

function expectUnknownDom(action: () => unknown): DomAdapterError {
  try {
    action();
    throw new Error('expected UNKNOWN_DOM');
  } catch (error) {
    expect(error).toBeInstanceOf(DomAdapterError);
    expect(error).toMatchObject({ code: 'UNKNOWN_DOM' });
    return error as DomAdapterError;
  }
}

function liveSearchDocumentWithHref(href: string): Document {
  const document = documentFrom(`
    <main class="job-list-container">
      <li class="job-card-box"><a class="job-name">Job</a></li>
    </main>
  `);
  const link = document.querySelector('a.job-name');
  if (link === null) {
    throw new Error('test job link is missing');
  }
  link.setAttribute('href', href);
  return document;
}

describe('scan adapter', () => {
  it('classifies a combined search-and-detail layout as a search page', () => {
    const document = documentFrom(`${searchHtml}${detailHtml}`);

    expect(detectScanPageKind(document)).toBe('SEARCH');
    expect(detectScanPageKind(documentFrom(detailHtml))).toBe('DETAIL');
    expect(detectScanPageKind(documentFrom('<main>unknown</main>'))).toBe('UNKNOWN');
  });

  it('describes only bounded structural clues for an unknown search container', () => {
    const document = documentFrom(`
      <main class="new-search-shell">
        <section class="new-list-column">
          <article class="job-card-box"><a class="job-name">公开职位</a></article>
        </section>
      </main>
    `);

    const summary = describeScanPageStructure(document);

    expect(summary).toContain('cards=1');
    expect(summary).toContain('article.job-card-box>section.new-list-column>main.new-search-shell');
    expect(summary).not.toContain('公开职位');
    expect(summary.length).toBeLessThanOrEqual(300);
  });

  it('describes bounded public structure clues for an unknown detail root', () => {
    const document = documentFrom(`
      <title>AI 运维工程师招聘</title>
      <main class="new-detail-shell">
        <section class="job-primary current-layout"><h1 class="job-name">AI 运维工程师</h1></section>
      </main>
    `);

    const summary = describeJobDetailStructure(document);

    expect(summary).toContain('title=AI 运维工程师招聘');
    expect(summary).toContain('jobNames=1');
    expect(summary).toContain('section.job-primary.current-layout');
    expect(summary.length).toBeLessThanOrEqual(320);
  });

  it('describes only bounded public communication control clues', () => {
    const document = documentFrom(`
      <main>
        <button class="btn btn-startchat">立即沟通</button>
        <a class="private-link">私人聊天正文</a>
      </main>
    `);

    const summary = describeCommunicationStructure(document);

    expect(summary).toContain('button.btn.btn-startchat=立即沟通');
    expect(summary).not.toContain('私人聊天正文');
    expect(summary.length).toBeLessThanOrEqual(300);
  });

  it('keeps the validated source job URL when BOSS rewrites the visible tab to search', () => {
    expect(
      resolveJobSourceUrl(
        'https://www.zhipin.com/job_detail/source-job-001.html?from=search',
        'https://www.zhipin.com/web/geek/jobs',
      ),
    ).toBe('https://www.zhipin.com/job_detail/source-job-001.html?from=search');

    expectUnknownDom(() =>
      resolveJobSourceUrl(
        'https://example.com/job_detail/source-job-001.html?token=private',
        'https://www.zhipin.com/web/geek/jobs',
      ),
    );
  });

  it('extracts stable public job links from the unique search root', () => {
    expect(extractSearchJobLinks(documentFrom(searchHtml))).toEqual([
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      'https://www.zhipin.com/job_detail/boss-job-002.html',
    ]);
  });

  it('extracts links from the current live BOSS search-card structure', () => {
    expect(extractSearchJobLinks(documentFrom(liveSearchHtml))).toEqual([
      'https://www.zhipin.com/job_detail/live-job-001.html',
      'https://www.zhipin.com/job_detail/live-job-002.html',
    ]);
  });

  it('binds the public search-card location to its exact validated job URL', () => {
    const document = liveSearchDocumentWithHref('/job_detail/live-job-location.html');
    document.querySelector('.job-card-box')?.insertAdjacentHTML(
      'beforeend',
      '<span class="job-area">南京 · 玄武区</span>',
    );

    expect(extractSearchJobReferences(document)).toEqual([
      {
        url: 'https://www.zhipin.com/job_detail/live-job-location.html',
        location: '南京 · 玄武区',
      },
    ]);
  });

  it('binds the current BOSS company-location field to its search card', () => {
    const document = liveSearchDocumentWithHref('/job_detail/live-company-location.html');
    document.querySelector('.job-card-box')?.insertAdjacentHTML(
      'beforeend',
      '<span class="company-location">南京·浦口区·江浦</span>',
    );

    expect(extractSearchJobReferences(document)[0]).toEqual({
      url: 'https://www.zhipin.com/job_detail/live-company-location.html',
      location: '南京·浦口区·江浦',
    });
  });

  it('describes bounded direct location text candidates inside search cards', () => {
    const document = liveSearchDocumentWithHref('/job_detail/live-job-location.html');
    document.querySelector('.job-card-box')?.insertAdjacentHTML(
      'beforeend',
      '<span class="new-city-field">南京·鼓楼区·汉中路</span><p>私人正文</p>',
    );

    const summary = describeSearchLocationCandidates(document);

    expect(summary).toContain('span.new-city-field=南京·鼓楼区·汉中路');
    expect(summary).not.toContain('私人正文');
    expect(summary.length).toBeLessThanOrEqual(360);
  });

  it('prefers the unique inner live list when BOSS also renders a matching outer container', () => {
    const document = documentFrom(liveSearchHtml);
    const inner = document.querySelector('.rec-job-list');
    if (inner === null) {
      throw new Error('live search fixture root missing');
    }
    const outer = document.createElement('div');
    outer.className = 'job-list-container';
    inner.replaceWith(outer);
    outer.append(inner);

    expect(extractSearchJobLinks(document)).toEqual([
      'https://www.zhipin.com/job_detail/live-job-001.html',
      'https://www.zhipin.com/job_detail/live-job-002.html',
    ]);
    expect(detectScanPageKind(document)).toBe('SEARCH');
  });

  it('extracts links from the legacy CSS search-card structure', () => {
    expect(
      extractSearchJobLinks(
        documentFrom(`
          <main class="job-list-container">
            <article class="job-card-wrapper">
              <a class="job-card-left" href="/job_detail/legacy-job-001.html">Legacy job</a>
            </article>
          </main>
        `),
      ),
    ).toEqual(['https://www.zhipin.com/job_detail/legacy-job-001.html']);
  });

  it('supports the card and link selector variants in one search root', () => {
    expect(
      extractSearchJobLinks(
        documentFrom(`
          <main data-boss-search-results>
            <article data-job-card>
              <a class="job-name" href="/job_detail/mixed-job-001.html">Mixed one</a>
            </article>
            <article class="job-card-wrapper">
              <a data-job-link href="/job_detail/mixed-job-002.html">Mixed two</a>
            </article>
            <article class="job-card-box">
              <a class="job-card-left" href="/job_detail/mixed-job-003.html">Mixed three</a>
            </article>
          </main>
        `),
      ),
    ).toEqual([
      'https://www.zhipin.com/job_detail/mixed-job-001.html',
      'https://www.zhipin.com/job_detail/mixed-job-002.html',
      'https://www.zhipin.com/job_detail/mixed-job-003.html',
    ]);
  });

  it('deduplicates repeated job URLs while preserving first-seen order', () => {
    expect(
      extractSearchJobLinks(
        documentFrom(`
          <main class="job-list-container">
            <article class="job-card-box">
              <a class="job-name" href="/job_detail/duplicate-job.html">First</a>
            </article>
            <article class="job-card-wrapper">
              <a class="job-card-left" href="/job_detail/duplicate-job.html">Duplicate</a>
            </article>
            <article data-job-card>
              <a data-job-link href="/job_detail/later-job.html">Later</a>
            </article>
          </main>
        `),
      ),
    ).toEqual([
      'https://www.zhipin.com/job_detail/duplicate-job.html',
      'https://www.zhipin.com/job_detail/later-job.html',
    ]);
  });

  it.each([
    ['a non-default port', 'https://www.zhipin.com:8443/job_detail/a.html'],
    ['userinfo', 'https://user:password@www.zhipin.com/job_detail/a.html'],
    ['an empty job ID', '/job_detail/'],
    ['a nested job path', '/job_detail/group/a.html'],
    ['an off-origin host', 'https://example.com/job_detail/a.html'],
    ['a non-job path', '/web/geek/jobs'],
  ])('fails closed for %s', (_case, href) => {
    expectUnknownDom(() => extractSearchJobLinks(liveSearchDocumentWithHref(href)));
  });

  it.each([
    [
      'a query string',
      '/job_detail/query-job.html?source=search',
      'https://www.zhipin.com/job_detail/query-job.html?source=search',
    ],
    [
      'an explicit default port',
      'https://www.zhipin.com:443/job_detail/default-port-job.html',
      'https://www.zhipin.com/job_detail/default-port-job.html',
    ],
  ])('accepts a valid job URL with %s', (_case, href, expected) => {
    expect(extractSearchJobLinks(liveSearchDocumentWithHref(href))).toEqual([expected]);
  });

  it('does not expose job-link query parameters in structural errors', () => {
    const error = expectUnknownDom(() =>
      extractSearchJobLinks(
        liveSearchDocumentWithHref(
          'https://example.com/job_detail/a.html?token=private-query-value',
        ),
      ),
    );

    expect(error.message).not.toContain('private-query-value');
    expect(error.message).not.toContain('?');
  });

  it('fails closed when a recognized search root has no recognized cards', () => {
    expectUnknownDom(() =>
      extractSearchJobLinks(
        documentFrom('<main class="job-list-container"><p>没有可验证的职位卡</p></main>'),
      ),
    );
  });

  it('fails closed when a current live card has no unique job-title link', () => {
    const missing = documentFrom(
      '<main class="job-list-container"><li class="job-card-box">缺少链接</li></main>',
    );
    const ambiguous = documentFrom(`
      <main class="job-list-container">
        <li class="job-card-box">
          <a class="job-name" href="/job_detail/a.html">A</a>
          <a class="job-name" href="/job_detail/b.html">B</a>
        </li>
      </main>
    `);

    expectUnknownDom(() => extractSearchJobLinks(missing));
    expectUnknownDom(() => extractSearchJobLinks(ambiguous));
  });

  it('accepts only a unique same-origin BOSS next-page link', () => {
    const document = documentFrom(searchHtml);
    const next = document.createElement('a');
    next.setAttribute('data-next-page', '');
    next.setAttribute('href', '/web/geek/jobs?page=2');
    document.body.append(next);

    expect(
      extractNextSearchPageUrl(document, 'https://www.zhipin.com/web/geek/jobs?page=1'),
    ).toBe('https://www.zhipin.com/web/geek/jobs?page=2');

    next.setAttribute('href', 'https://example.com/jobs?page=2');
    expectUnknownDom(() =>
      extractNextSearchPageUrl(document, 'https://www.zhipin.com/web/geek/jobs?page=1'),
    );
  });

  it('extracts all required public fields without chat message bodies', () => {
    const candidate = extractJobCandidate(
      documentFrom(detailHtml),
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      7,
    );

    expect(candidate).toEqual({
      bossJobId: 'boss-job-001',
      url: 'https://www.zhipin.com/job_detail/boss-job-001.html',
      title: 'AI 运维工程师',
      company: '南京示例科技有限公司',
      city: '南京',
      district: '雨花台区',
      description: '负责 Ollama、vLLM 与企业智能知识库平台部署运维。',
      companyDescription: '提供企业人工智能应用与技术服务。',
      publishedAt: '2026-07-14T09:00:00.000+08:00',
      recruiterActivity: 'TODAY',
      communicationState: 'NEW',
      scanOrder: 7,
    });
    expect(JSON.stringify(candidate)).not.toContain('私密聊天正文');
    expect(candidate).not.toHaveProperty('chatMessages');
  });

  it('extracts a job from the current live detail-container root', () => {
    const document = documentFrom(detailHtml);
    const root = document.querySelector('[data-boss-job-detail]');
    if (root === null) {
      throw new Error('fixture detail root missing');
    }
    root.removeAttribute('data-boss-job-detail');
    root.className = 'job-detail-container';

    expect(
      extractJobCandidate(
        document,
        'https://www.zhipin.com/job_detail/boss-job-001.html',
        10,
      ).bossJobId,
    ).toBe('boss-job-001');
  });

  it('extracts a job from the standalone BOSS job-primary detail header', () => {
    const document = documentFrom(detailHtml);
    const root = document.querySelector('[data-boss-job-detail]');
    if (root === null) {
      throw new Error('fixture detail root missing');
    }
    root.removeAttribute('data-boss-job-detail');
    root.className = 'job-primary detail-box';
    root.querySelector('[data-job-title]')?.removeAttribute('data-job-title');
    root.querySelector('[data-company-name]')?.remove();
    root.querySelector('[data-company-description]')?.remove();
    root.querySelector('[data-published-at]')?.remove();
    const description = root.querySelector('[data-job-description]');
    if (description === null) {
      throw new Error('fixture description missing');
    }
    document.body.append(description);
    document.title = '「AI 运维工程师招聘」_南京示例科技招聘-BOSS直聘';
    document.body.insertAdjacentHTML(
      'beforeend',
      '<script type="application/ld+json">{"@type":"JobPosting","datePosted":"2026-07-14T09:00:00.000+08:00"}</script>',
    );

    const publishedStructure = describePublishedTimeStructure(document);
    expect(publishedStructure).toContain('datePosted');
    expect(publishedStructure).not.toContain('2026-07-14');

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      11,
    );

    expect(candidate.bossJobId).toBe('boss-job-001');
    expect(candidate.company).toBe('南京示例科技');
    expect(candidate.companyDescription).toBe('');
    expect(candidate.publishedAt).toBe('2026-07-14T09:00:00.000+08:00');
  });

  it('reads the unique public job address when BOSS renders it outside the detail header', () => {
    const document = documentFrom(detailHtml);
    const location = document.querySelector('[data-job-location]');
    if (location === null) {
      throw new Error('fixture location missing');
    }
    document.body.append(location);

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      8,
    );

    expect(candidate.city).toBe('南京');
    expect(candidate.district).toBe('雨花台区');
  });

  it('reads the unique public recruiter activity when BOSS renders it outside the detail header', () => {
    const document = documentFrom(detailHtml);
    const root = document.querySelector('[data-boss-job-detail]');
    const recruiterActivity = document.querySelector('[data-recruiter-activity]');
    if (root === null || recruiterActivity === null) {
      throw new Error('fixture detail root or recruiter activity missing');
    }
    root.removeAttribute('data-boss-job-detail');
    root.className = 'job-primary detail-box';
    document.body.append(recruiterActivity);

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      14,
    );

    expect(candidate.recruiterActivity).toBe('TODAY');
  });

  it('uses UNKNOWN only when BOSS omits the optional public recruiter activity label', () => {
    const document = documentFrom(detailHtml);
    document.querySelector('[data-recruiter-activity]')?.remove();

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      16,
    );

    expect(candidate.recruiterActivity).toBe('UNKNOWN');
  });

  it('reads the current BOSS start-chat control from the standalone detail header', () => {
    const document = documentFrom(detailHtml);
    const root = document.querySelector('[data-boss-job-detail]');
    const communication = document.querySelector('[data-communication-state]');
    if (root === null || communication === null) {
      throw new Error('fixture detail root or communication control missing');
    }
    root.removeAttribute('data-boss-job-detail');
    root.className = 'job-primary detail-box';
    communication.removeAttribute('data-communication-state');
    communication.className = 'btn btn-startchat';
    document.body.insertAdjacentHTML(
      'beforeend',
      '<a class="btn btn-startchat">立即沟通</a>',
    );

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      15,
    );

    expect(candidate.communicationState).toBe('NEW');
  });

  it('extracts the current BOSS job-address element with a compact Chinese address', () => {
    const document = documentFrom(detailHtml);
    const location = document.querySelector('[data-job-location]');
    if (location === null) {
      throw new Error('fixture location missing');
    }
    location.removeAttribute('data-job-location');
    location.className = 'job-address-desc';
    location.textContent = '南京浦口区东方万汇城5层';

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      9,
    );

    expect(candidate.city).toBe('南京');
    expect(candidate.district).toBe('浦口区');
  });

  it('keeps the verified city and leaves district empty when the public address omits it', () => {
    const document = documentFrom(detailHtml);
    const location = document.querySelector('[data-job-location]');
    if (location === null) {
      throw new Error('fixture location missing');
    }
    location.textContent = '南京临淮街32号B座3楼';

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      17,
    );

    expect(candidate.city).toBe('南京');
    expect(candidate.district).toBe('');
  });

  it('uses the exact search-card location only when the detail page omits location', () => {
    const document = documentFrom(detailHtml);
    document.querySelector('[data-job-location]')?.remove();

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      18,
      '南京 · 建邺区',
    );

    expect(candidate.city).toBe('南京');
    expect(candidate.district).toBe('建邺区');
  });

  it('marks a missing public publish time as unverifiable for hard-rule rejection', () => {
    const document = documentFrom(detailHtml);
    document.querySelector('[data-published-at]')?.remove();

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      13,
    );

    expect(candidate.publishedAt).toBe('');
  });

  it('selects the unique job-description section when BOSS reuses job-sec-text', () => {
    const document = documentFrom(detailHtml);
    document.querySelector('[data-job-description]')?.remove();
    document.querySelector('[data-boss-job-detail]')?.insertAdjacentHTML(
      'beforeend',
      `
        <section class="job-detail-section">
          <h3 class="job-sec-title">职位描kanzhun述</h3>
          <div class="job-sec-text">负责企业 AI 运维与技术支持。</div>
          <div class="job-sec-text">处理模型部署和故障排查。</div>
        </section>
        <section class="job-detail-section">
          <h3 class="title">公司介绍</h3>
          <div class="job-sec-text">这段不是职位描述。</div>
        </section>
      `,
    );

    const structure = describeJobDescriptionStructure(document);
    expect(structure).toContain('div.job-sec-text>section.job-detail-section');
    expect(structure).toContain('headings=[职位描kanzhun述]');
    expect(structure).not.toContain('负责企业 AI 运维与技术支持');

    const candidate = extractJobCandidate(
      document,
      'https://www.zhipin.com/job_detail/boss-job-001.html',
      12,
    );

    expect(candidate.description).toBe('负责企业 AI 运维与技术支持。 处理模型部署和故障排查。');
  });

  it('reports bounded public structure clues when current location selectors are absent', () => {
    const document = documentFrom(detailHtml);
    document.querySelector('[data-job-location]')?.remove();
    document.querySelector('[data-boss-job-detail]')?.insertAdjacentHTML(
      'beforeend',
      `
        <ul class="job-tag-list"><li>南京</li><li>3-5年</li><li>本科</li></ul>
        <section><h3>工作地址</h3><p class="job-address-text">南京江宁区秣陵街道</p></section>
      `,
    );

    const error = expectUnknownDom(() =>
      extractJobCandidate(
        document,
        'https://www.zhipin.com/job_detail/boss-job-001.html',
        9,
      ),
    );

    expect(error.message).toContain('tags(3)=[南京|3-5年|本科]');
    expect(error.message).toContain('addressLike(1)=[南京江宁区秣陵街道]');
    expect(error.message).toContain('headings');
    expect(error.message).toContain(
      'rootAddressLike(1)=[p.job-address-text=南京江宁区秣陵街道]',
    );
    expect(error.message).not.toContain('私密聊天正文');
    expect(error.message.length).toBeLessThanOrEqual(420);
  });

  it.each([
    '<html><body></body></html>',
    `<html><body>${detailHtml.match(/<main[\s\S]*?<\/main>/u)?.[0] ?? ''}${
      detailHtml.match(/<main[\s\S]*?<\/main>/u)?.[0] ?? ''
    }</body></html>`,
  ])('fails closed when the detail root count is not exactly one', (html) => {
    expectUnknownDom(() =>
      extractJobCandidate(documentFrom(html), 'https://www.zhipin.com/job_detail/a.html', 0),
    );
  });

  it('fails closed for an unknown recruiter activity label', () => {
    const document = documentFrom(detailHtml);
    const label = document.querySelector('[data-recruiter-activity]');
    if (label === null) {
      throw new Error('fixture label missing');
    }
    label.textContent = '神秘活跃状态';

    expectUnknownDom(() =>
      extractJobCandidate(document, 'https://www.zhipin.com/job_detail/boss-job-001.html', 0),
    );
  });

  it('fails closed for an unknown communication-state label', () => {
    const document = documentFrom(detailHtml);
    const label = document.querySelector('[data-communication-state]');
    if (label === null) {
      throw new Error('fixture label missing');
    }
    label.textContent = '未知按钮';

    expectUnknownDom(() =>
      extractJobCandidate(document, 'https://www.zhipin.com/job_detail/boss-job-001.html', 0),
    );
  });
});

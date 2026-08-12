// @vitest-environment jsdom

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { DeliveryAdapter, DeliveryAdapterError } from './delivery-adapter.js';

let deliveryNewHtml = '';
let deliveryResumeFailedHtml = '';
let deliveryUnknownHtml = '';

beforeAll(async () => {
  const fixtureRoot = resolve(import.meta.dirname, '../../../../tests/mock-boss');
  [deliveryNewHtml, deliveryResumeFailedHtml, deliveryUnknownHtml] = await Promise.all([
    readFile(resolve(fixtureRoot, 'delivery-new.html'), 'utf8'),
    readFile(resolve(fixtureRoot, 'delivery-resume-failed.html'), 'utf8'),
    readFile(resolve(fixtureRoot, 'delivery-unknown.html'), 'utf8'),
  ]);
});

function documentFrom(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

function adapter(document: Document): DeliveryAdapter {
  return new DeliveryAdapter(document, { waitForDomChange: () => Promise.resolve() });
}

function button(document: Document, selector: string): HTMLButtonElement {
  const element = document.querySelector(selector);
  if (!(element instanceof HTMLButtonElement)) {
    throw new Error(`button fixture missing: ${selector}`);
  }
  return element;
}

function wireGreetingSuccess(document: Document): { greetingClicks: ReturnType<typeof vi.fn> } {
  const communication = button(document, '[data-communication-state]');
  const greetingClicks = vi.fn(() => {
    communication.textContent = '继续沟通';
    const greetingStatus = document.createElement('span');
    greetingStatus.setAttribute('data-greeting-status', 'sent');
    greetingStatus.textContent = '已发送招呼';
    communication.parentElement?.append(greetingStatus);
    const resumeTrigger = document.createElement('button');
    resumeTrigger.setAttribute('data-send-resume', '');
    resumeTrigger.textContent = '发送简历';
    communication.parentElement?.append(resumeTrigger);
  });
  communication.addEventListener('click', greetingClicks);
  return { greetingClicks };
}

function wireResumeChooser(
  document: Document,
  options: { confirmExistingResume: boolean },
): { triggerClicks: ReturnType<typeof vi.fn>; resumeClicks: ReturnType<typeof vi.fn> } {
  const triggerClicks = vi.fn(() => {
    if (document.querySelector('[data-existing-resume]') !== null) {
      return;
    }
    const existing = document.createElement('button');
    existing.setAttribute('data-existing-resume', '');
    existing.textContent = '发送在线简历';
    existing.addEventListener('click', resumeClicks);
    document.querySelector('[data-boss-job-detail]')?.append(existing);
  });
  const resumeClicks = vi.fn(() => {
    if (!options.confirmExistingResume || document.querySelector('[data-resume-status]') !== null) {
      return;
    }
    const status = document.createElement('span');
    status.setAttribute('data-resume-status', 'sent');
    status.setAttribute('data-resume-kind', 'existing');
    status.textContent = '在线简历已发送';
    document.querySelector('[data-boss-job-detail]')?.append(status);
  });
  document.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.matches('[data-send-resume]')) {
      triggerClicks();
    }
  });
  return { triggerClicks, resumeClicks };
}

async function expectDeliveryError(
  promise: Promise<unknown>,
  code: DeliveryAdapterError['code'],
): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(DeliveryAdapterError);
  expect(error).toMatchObject({ code });
}

describe('DeliveryAdapter pre-action safety', () => {
  it('rejects a mismatched job identity without clicking', async () => {
    const document = documentFrom(deliveryNewHtml);
    const communication = button(document, '[data-communication-state]');
    const clicked = vi.fn();
    communication.addEventListener('click', clicked);

    await expectDeliveryError(adapter(document).deliver('different-job'), 'JOB_ID_MISMATCH');

    expect(clicked).not.toHaveBeenCalled();
  });

  it('requires the job to still be in the unique NEW state', async () => {
    const document = documentFrom(deliveryNewHtml);
    const communication = button(document, '[data-communication-state]');
    const clicked = vi.fn();
    communication.textContent = '继续沟通';
    communication.addEventListener('click', clicked);

    await expectDeliveryError(adapter(document).deliver('boss-job-001'), 'NOT_NEW');
    expect(clicked).not.toHaveBeenCalled();

    const duplicate = communication.cloneNode(true);
    communication.parentElement?.append(duplicate);
    communication.textContent = '立即沟通';
    await expectDeliveryError(adapter(document).deliver('boss-job-001'), 'UNKNOWN_DOM');
    expect(clicked).not.toHaveBeenCalled();
  });

  it('stops before any click when a CAPTCHA or security challenge is visible', async () => {
    const document = documentFrom(deliveryNewHtml);
    const challenge = document.createElement('section');
    challenge.setAttribute('data-security-challenge', '');
    challenge.textContent = '安全验证';
    document.body.append(challenge);
    const clicked = vi.fn();
    button(document, '[data-communication-state]').addEventListener('click', clicked);

    await expectDeliveryError(adapter(document).deliver('boss-job-001'), 'SECURITY_CHALLENGE');
    expect(clicked).not.toHaveBeenCalled();
  });
});

describe('DeliveryAdapter action and verification pairs', () => {
  it('clicks greeting once and succeeds only after existing-resume confirmation', async () => {
    const document = documentFrom(deliveryNewHtml);
    const { greetingClicks } = wireGreetingSuccess(document);
    const resume = wireResumeChooser(document, { confirmExistingResume: true });

    await expect(adapter(document).deliver('boss-job-001')).resolves.toBe('SUCCESS');

    expect(greetingClicks).toHaveBeenCalledOnce();
    expect(resume.triggerClicks).toHaveBeenCalledOnce();
    expect(resume.resumeClicks).toHaveBeenCalledOnce();
  });

  it('never retries greeting when the post-click state is unknown', async () => {
    const document = documentFrom(deliveryUnknownHtml);
    const communication = button(document, '[data-communication-state]');
    const clicked = vi.fn();
    communication.addEventListener('click', clicked);

    await expect(adapter(document).deliver('boss-job-003')).resolves.toBe('UNKNOWN');
    expect(clicked).toHaveBeenCalledOnce();
  });

  it('retries only the resume step once, then returns PARTIAL', async () => {
    const document = documentFrom(deliveryResumeFailedHtml);
    const { greetingClicks } = wireGreetingSuccess(document);
    const resume = wireResumeChooser(document, { confirmExistingResume: false });

    await expect(adapter(document).deliver('boss-job-002')).resolves.toBe('PARTIAL');

    expect(greetingClicks).toHaveBeenCalledOnce();
    expect(resume.triggerClicks).toHaveBeenCalledTimes(2);
    expect(resume.resumeClicks).toHaveBeenCalledTimes(2);
  });

  it('does not accept a generic resume status without existing-resume evidence', async () => {
    const document = documentFrom(deliveryNewHtml);
    wireGreetingSuccess(document);
    const resume = wireResumeChooser(document, { confirmExistingResume: false });
    const genericStatus = document.createElement('span');
    genericStatus.setAttribute('data-resume-status', 'sent');
    genericStatus.textContent = '简历已发送';
    document.querySelector('[data-boss-job-detail]')?.append(genericStatus);

    await expect(adapter(document).deliver('boss-job-001')).resolves.toBe('PARTIAL');
    expect(resume.triggerClicks).toHaveBeenCalledTimes(2);
  });

  it('re-checks security after greeting and never clicks the resume control', async () => {
    const document = documentFrom(deliveryNewHtml);
    const communication = button(document, '[data-communication-state]');
    const resumeClicked = vi.fn();
    communication.addEventListener('click', () => {
      communication.textContent = '继续沟通';
      const status = document.createElement('span');
      status.setAttribute('data-greeting-status', 'sent');
      status.textContent = '已发送招呼';
      communication.parentElement?.append(status);
      const resume = document.createElement('button');
      resume.setAttribute('data-send-resume', '');
      resume.textContent = '发送简历';
      resume.addEventListener('click', resumeClicked);
      communication.parentElement?.append(resume);
      const challenge = document.createElement('div');
      challenge.setAttribute('data-security-challenge', '');
      challenge.textContent = '验证你的身份';
      document.body.append(challenge);
    });

    await expectDeliveryError(adapter(document).deliver('boss-job-001'), 'SECURITY_CHALLENGE');
    expect(resumeClicked).not.toHaveBeenCalled();
  });

  it('fails closed without a resume click when multiple resume controls appear', async () => {
    const document = documentFrom(deliveryNewHtml);
    const communication = button(document, '[data-communication-state]');
    const resumeClicked = vi.fn();
    communication.addEventListener('click', () => {
      communication.textContent = '继续沟通';
      const status = document.createElement('span');
      status.setAttribute('data-greeting-status', 'sent');
      status.textContent = '已发送招呼';
      communication.parentElement?.append(status);
      for (let index = 0; index < 2; index += 1) {
        const resume = document.createElement('button');
        resume.setAttribute('data-send-resume', '');
        resume.textContent = '发送简历';
        resume.addEventListener('click', resumeClicked);
        communication.parentElement?.append(resume);
      }
    });

    await expectDeliveryError(adapter(document).deliver('boss-job-001'), 'UNKNOWN_DOM');
    expect(resumeClicked).not.toHaveBeenCalled();
  });
});

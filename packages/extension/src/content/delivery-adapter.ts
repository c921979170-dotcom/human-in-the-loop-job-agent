import type { DeliveryStatus } from '@boss-auto/shared';

import { bossSelectors, DomAdapterError, uniqueElement, visibleText } from './dom.js';

export type DeliveryAdapterErrorCode =
  | 'UNKNOWN_DOM'
  | 'JOB_ID_MISMATCH'
  | 'NOT_NEW'
  | 'SECURITY_CHALLENGE';

export class DeliveryAdapterError extends Error {
  public constructor(
    public readonly code: DeliveryAdapterErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DeliveryAdapterError';
  }
}

export type DeliveryAdapterPorts = {
  waitForDomChange: () => Promise<void>;
};

function visibleControls(root: ParentNode, selector: string): HTMLElement[] {
  return Array.from(root.querySelectorAll(selector)).filter(
    (element): element is HTMLElement =>
      element instanceof HTMLElement &&
      !element.hidden &&
      element.getAttribute('aria-hidden') !== 'true' &&
      element.getAttribute('aria-disabled') !== 'true' &&
      !('disabled' in element && element.disabled === true),
  );
}

function uniqueControl(root: ParentNode, selector: string, label: string): HTMLElement {
  const controls = visibleControls(root, selector);
  if (controls.length !== 1) {
    throw new DeliveryAdapterError(
      'UNKNOWN_DOM',
      `${label} expected exactly one actionable control, found ${controls.length}`,
    );
  }
  const control = controls[0];
  if (control === undefined) {
    throw new DeliveryAdapterError('UNKNOWN_DOM', `${label} control is unavailable`);
  }
  return control;
}

function controlText(control: HTMLElement): string {
  return control.textContent?.replace(/\s+/gu, ' ').trim() ?? '';
}

export class DeliveryAdapter {
  public constructor(
    private readonly document: Document,
    private readonly ports: DeliveryAdapterPorts,
  ) {}

  public async deliver(expectedBossJobId: string): Promise<Exclude<DeliveryStatus, 'PENDING'>> {
    this.assertNoSecurityChallenge();
    const root = this.detailRoot();
    const actualJobId = root.getAttribute('data-job-id')?.trim() ?? '';
    if (actualJobId !== expectedBossJobId) {
      throw new DeliveryAdapterError(
        'JOB_ID_MISMATCH',
        `expected job ${expectedBossJobId}, found ${actualJobId || 'missing'}`,
      );
    }

    const communicate = uniqueControl(root, bossSelectors.communicationState, 'communicate');
    if (controlText(communicate) !== '立即沟通') {
      throw new DeliveryAdapterError('NOT_NEW', 'job is no longer in the NEW communication state');
    }

    communicate.click();
    await this.ports.waitForDomChange();
    this.assertNoSecurityChallenge();
    if (!this.greetingConfirmed()) {
      return 'UNKNOWN';
    }

    for (let resumeAttempt = 0; resumeAttempt < 2; resumeAttempt += 1) {
      await this.sendExistingResumeOnce();
      if (this.existingResumeConfirmed()) {
        return 'SUCCESS';
      }
    }
    return 'PARTIAL';
  }

  private detailRoot(): Element {
    try {
      return uniqueElement(this.document, bossSelectors.detailRoot, 'job detail root');
    } catch (error) {
      if (error instanceof DomAdapterError) {
        throw new DeliveryAdapterError('UNKNOWN_DOM', error.message, { cause: error });
      }
      throw error;
    }
  }

  private greetingConfirmed(): boolean {
    const root = this.detailRoot();
    const statuses = root.querySelectorAll(bossSelectors.greetingStatus);
    if (statuses.length > 1) {
      throw new DeliveryAdapterError('UNKNOWN_DOM', 'multiple greeting status indicators');
    }
    if (statuses.length === 0) {
      return false;
    }
    const status = visibleText(root, bossSelectors.greetingStatus, 'greeting status');
    const communication = visibleText(
      root,
      bossSelectors.communicationState,
      'communication state',
    );
    return status === '已发送招呼' && communication === '继续沟通';
  }

  private async sendExistingResumeOnce(): Promise<void> {
    this.assertNoSecurityChallenge();
    let root = this.detailRoot();
    const trigger = uniqueControl(root, bossSelectors.resumeTrigger, 'resume trigger');
    if (controlText(trigger) !== '发送简历') {
      throw new DeliveryAdapterError('UNKNOWN_DOM', 'unexpected resume trigger label');
    }
    trigger.click();
    await this.ports.waitForDomChange();
    this.assertNoSecurityChallenge();

    root = this.detailRoot();
    const existingResume = uniqueControl(root, bossSelectors.existingResume, 'existing resume');
    if (!/^(?:发送|使用)在线简历$/u.test(controlText(existingResume))) {
      throw new DeliveryAdapterError('UNKNOWN_DOM', 'unexpected existing-resume label');
    }
    existingResume.click();
    await this.ports.waitForDomChange();
    this.assertNoSecurityChallenge();
  }

  private existingResumeConfirmed(): boolean {
    const root = this.detailRoot();
    const statuses = root.querySelectorAll(bossSelectors.resumeStatus);
    if (statuses.length > 1) {
      throw new DeliveryAdapterError('UNKNOWN_DOM', 'multiple resume status indicators');
    }
    const status = statuses.item(0);
    if (status === null) {
      return false;
    }
    return (
      status.textContent?.replace(/\s+/gu, ' ').trim() === '在线简历已发送' &&
      status.getAttribute('data-resume-kind') === 'existing'
    );
  }

  private assertNoSecurityChallenge(): void {
    const challenges = visibleControls(this.document, bossSelectors.securityChallenge);
    if (challenges.length > 0) {
      throw new DeliveryAdapterError(
        'SECURITY_CHALLENGE',
        'CAPTCHA or security verification is visible',
      );
    }
  }
}

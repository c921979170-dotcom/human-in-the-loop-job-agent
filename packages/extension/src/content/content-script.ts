import { DeliveryAdapter } from './delivery-adapter.js';
import { bossSelectors } from './dom.js';
import {
  detectScanPageKind,
  describeScanPageStructure,
  extractJobCandidate,
  extractNextSearchPageUrl,
  extractSearchJobReferences,
  extractSearchJobLinks,
  resolveJobSourceUrl,
} from './scan-adapter.js';

function waitForPageUpdate(): Promise<void> {
  return new Promise((resolve) => {
    let completed = false;
    const finish = (): void => {
      if (completed) {
        return;
      }
      completed = true;
      observer.disconnect();
      resolve();
    };
    const observer = new MutationObserver(finish);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    window.setTimeout(finish, 250);
  });
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (typeof message !== 'object' || message === null || !('type' in message)) {
    return false;
  }
  if (message.type === 'SCAN_CURRENT_JOB') {
    try {
      const scanOrder =
        'scanOrder' in message && typeof message.scanOrder === 'number' ? message.scanOrder : 0;
      const sourceUrl = resolveJobSourceUrl(
        'sourceUrl' in message ? message.sourceUrl : undefined,
        window.location.href,
      );
      const sourceLocation =
        'sourceLocation' in message && typeof message.sourceLocation === 'string'
          ? message.sourceLocation
          : undefined;
      sendResponse({
        ok: true,
        job: extractJobCandidate(document, sourceUrl, scanOrder, sourceLocation),
      });
    } catch (error) {
      sendResponse({
        ok: false,
        code: 'UNKNOWN_DOM',
        summary: `${error instanceof Error ? error.message : String(error)} at ${window.location.href}`,
      });
    }
    return false;
  }
  if (message.type === 'SCAN_SEARCH_LINKS') {
    try {
      sendResponse({ ok: true, links: extractSearchJobLinks(document) });
    } catch (error) {
      sendResponse({
        ok: false,
        code: 'UNKNOWN_DOM',
        summary: `${error instanceof Error ? error.message : String(error)} at ${window.location.href}`,
      });
    }
    return false;
  }
  if (message.type === 'SCAN_SEARCH_PAGE') {
    const pageKind = detectScanPageKind(document);
    if (pageKind !== 'SEARCH') {
      sendResponse({
        ok: false,
        code: 'NOT_SEARCH_PAGE',
        pageKind,
        summary: `${describeScanPageStructure(document)} at ${window.location.href}`,
      });
      return false;
    }
    try {
      const references = extractSearchJobReferences(document);
      sendResponse({
        ok: true,
        pageKind,
        links: references.map((reference) => reference.url),
        references,
        nextUrl: extractNextSearchPageUrl(document, window.location.href),
      });
    } catch (error) {
      sendResponse({
        ok: false,
        code: 'UNKNOWN_DOM',
        pageKind,
        summary: `${error instanceof Error ? error.message : String(error)} at ${window.location.href}`,
      });
    }
    return false;
  }
  if (message.type === 'HEALTH_CURRENT_PAGE') {
    const securityChallenges = document.querySelectorAll(bossSelectors.securityChallenge);
    const pageKind = detectScanPageKind(document);
    sendResponse({
      ok: true,
      loggedIn: securityChallenges.length === 0 && pageKind !== 'UNKNOWN',
    });
    return false;
  }
  if (
    message.type === 'DELIVER_CURRENT_JOB' &&
    'expectedBossJobId' in message &&
    typeof message.expectedBossJobId === 'string'
  ) {
    const delivery = new DeliveryAdapter(document, { waitForDomChange: waitForPageUpdate });
    void delivery
      .deliver(message.expectedBossJobId)
      .then((status) => sendResponse({ ok: true, status }))
      .catch((error: unknown) =>
        sendResponse({
          ok: false,
          code:
            error instanceof Error && 'code' in error && typeof error.code === 'string'
              ? error.code
              : 'UNKNOWN_DOM',
          summary: error instanceof Error ? error.message : String(error),
        }),
      );
    return true;
  }
  return false;
});

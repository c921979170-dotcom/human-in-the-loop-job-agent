import { type MessageEnvelope } from '@boss-auto/shared/contracts';

import {
  BridgeConnectionManager,
  type PairingConfiguration,
  type SocketEvents,
} from './bridge/connection-manager.js';
import { handleBridgeFrame } from './bridge/frame-handler.js';
import { registerReconnectTriggers } from './bridge/reconnect-triggers.js';
import { requestSearchPageUntilReady } from './scan-readiness.js';

type ScanActiveTabMessage = { type: 'SCAN_ACTIVE_TAB' };
type DeliverActiveTabMessage = { type: 'DELIVER_ACTIVE_TAB'; expectedBossJobId: string };

const pairingStorageKey = 'pairingConfiguration';
let activeConfiguration: PairingConfiguration | null = null;
let configurationGeneration = 0;
let pairingInProgress = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function pairingConfiguration(value: unknown): PairingConfiguration | null {
  if (!isRecord(value)) {
    return null;
  }
  if (
    value.host !== '127.0.0.1' ||
    typeof value.port !== 'number' ||
    !Number.isInteger(value.port) ||
    value.port < 1 ||
    value.port > 65_535 ||
    typeof value.token !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.token) ||
    typeof value.sessionId !== 'string' ||
    value.sessionId.length === 0
  ) {
    return null;
  }
  return {
    host: '127.0.0.1',
    port: value.port,
    token: value.token,
    sessionId: value.sessionId,
  };
}

function isScanActiveTabMessage(message: unknown): message is ScanActiveTabMessage {
  return isRecord(message) && message.type === 'SCAN_ACTIVE_TAB';
}

function isDeliveryActiveTabMessage(message: unknown): message is DeliverActiveTabMessage {
  return (
    isRecord(message) &&
    message.type === 'DELIVER_ACTIVE_TAB' &&
    typeof message.expectedBossJobId === 'string'
  );
}

function tabRequest(tabId: number, message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response: unknown) => {
      if (chrome.runtime.lastError !== undefined) {
        resolve({ ok: false, code: 'CONTENT_SCRIPT_UNAVAILABLE' });
        return;
      }
      resolve(response);
    });
  });
}

function activeTabId(): Promise<number | null> {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(tabs[0]?.id ?? null);
    });
  });
}

async function activeTabRequest(message: unknown): Promise<unknown> {
  const tabId = await activeTabId();
  return tabId === null ? { ok: false, code: 'NO_ACTIVE_TAB' } : tabRequest(tabId, message);
}

function createBackgroundTab(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    chrome.tabs.create({ url, active: false }, (tab) => {
      const error = chrome.runtime.lastError;
      if (error !== undefined) {
        reject(new Error(error.message));
        return;
      }
      if (tab.id === undefined) {
        reject(new Error('created tab has no id'));
        return;
      }
      resolve(tab.id);
    });
  });
}

function removeTab(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    chrome.tabs.remove(tabId, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForContentScript(tabId: number, message: unknown): Promise<unknown> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const response = await tabRequest(tabId, message);
    if (!isRecord(response) || response.code !== 'CONTENT_SCRIPT_UNAVAILABLE') {
      return response;
    }
    await delay(125);
  }
  return { ok: false, code: 'CONTENT_SCRIPT_UNAVAILABLE' };
}

async function temporaryTabRequest(url: string, message: unknown): Promise<unknown> {
  const tabId = await createBackgroundTab(url);
  try {
    return await waitForContentScript(tabId, message);
  } finally {
    await removeTab(tabId);
  }
}

function existingTabId(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    chrome.tabs.query({ url }, (tabs) => resolve(tabs[0]?.id ?? null));
  });
}

async function jobPageRequest(url: string, message: unknown): Promise<unknown> {
  const tabId = await existingTabId(url);
  return tabId === null
    ? temporaryTabRequest(url, message)
    : waitForContentScript(tabId, message);
}

function jobDetailUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'www.zhipin.com' ||
      !/^\/job_detail\/[^/]+(?:\.html)?$/u.test(url.pathname)
    ) {
      return null;
    }
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function searchPageUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'www.zhipin.com' ||
      !url.pathname.startsWith('/web/geek/')
    ) {
      return null;
    }
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function responseErrorCode(response: unknown): string {
  return isRecord(response) && typeof response.code === 'string' ? response.code : 'UNKNOWN_DOM';
}

function responseErrorSummary(response: unknown): string | undefined {
  return isRecord(response) && typeof response.summary === 'string' ? response.summary : undefined;
}

function sendEnvelope(request: MessageEnvelope, type: MessageEnvelope['type'], payload: unknown): void {
  const response: MessageEnvelope = {
    version: 1,
    sessionId: request.sessionId,
    taskId: request.taskId,
    type,
    payload,
  };
  connectionManager.send(JSON.stringify(response));
}

async function handleBridgeRequest(request: MessageEnvelope): Promise<void> {
  if (activeConfiguration === null || request.sessionId !== activeConfiguration.sessionId) {
    sendEnvelope(request, 'ERROR', { code: 'STALE_SESSION' });
    return;
  }

  if (request.type === 'HEALTH_REQUEST') {
    const response = await activeTabRequest({ type: 'HEALTH_CURRENT_PAGE' });
    sendEnvelope(request, 'HEALTH_RESULT', {
      reachable: true,
      loggedIn: isRecord(response) && response.ok === true && response.loggedIn === true,
    });
    return;
  }

  if (request.type === 'SCAN_REQUEST') {
    const searchResponse = await requestSearchPageUntilReady(
      () => activeTabRequest({ type: 'SCAN_SEARCH_PAGE' }),
      () => delay(250),
      20,
    );
    if (isRecord(searchResponse) && searchResponse.ok === true && Array.isArray(searchResponse.links)) {
      const jobs: unknown[] = [];
      const seenJobUrls = new Set<string>();
      const seenSearchPages = new Set<string>();
      let pageResponse: unknown = searchResponse;
      let pageCount = 0;

      scanPages: while (pageCount < 20) {
        if (!isRecord(pageResponse) || pageResponse.ok !== true || !Array.isArray(pageResponse.links)) {
          sendEnvelope(request, 'ERROR', {
            code: responseErrorCode(pageResponse),
            summary: responseErrorSummary(pageResponse),
          });
          return;
        }
        pageCount += 1;
        const rawReferences: unknown[] = Array.isArray(pageResponse.references)
          ? pageResponse.references
          : pageResponse.links;
        for (const rawReference of rawReferences) {
          const rawLink = isRecord(rawReference) ? rawReference.url : rawReference;
          const sourceLocation =
            isRecord(rawReference) && typeof rawReference.location === 'string'
              ? rawReference.location
              : undefined;
          const url = jobDetailUrl(rawLink);
          if (url === null) {
            sendEnvelope(request, 'ERROR', { code: 'INVALID_JOB_URL' });
            return;
          }
          if (seenJobUrls.has(url)) {
            continue;
          }
          seenJobUrls.add(url);
          const scanOrder = jobs.length;
          const response = await jobPageRequest(url, {
            type: 'SCAN_CURRENT_JOB',
            scanOrder,
            sourceUrl: url,
            sourceLocation,
          });
          if (!isRecord(response) || response.ok !== true || !('job' in response)) {
            sendEnvelope(request, 'ERROR', {
              code: responseErrorCode(response),
              summary: responseErrorSummary(response),
              scanOrder,
            });
            return;
          }
          jobs.push(response.job);
          if (jobs.length >= 120) {
            break scanPages;
          }
        }

        if (pageResponse.nextUrl === null || pageResponse.nextUrl === undefined) {
          break;
        }
        const nextUrl = searchPageUrl(pageResponse.nextUrl);
        if (nextUrl === null) {
          sendEnvelope(request, 'ERROR', { code: 'INVALID_NEXT_PAGE_URL' });
          return;
        }
        if (seenSearchPages.has(nextUrl)) {
          sendEnvelope(request, 'ERROR', { code: 'PAGINATION_LOOP' });
          return;
        }
        seenSearchPages.add(nextUrl);
        pageResponse = await jobPageRequest(nextUrl, { type: 'SCAN_SEARCH_PAGE' });
      }
      sendEnvelope(request, 'SCAN_RESULT', { jobs });
      return;
    }

    if (!isRecord(searchResponse) || searchResponse.pageKind !== 'DETAIL') {
      sendEnvelope(request, 'ERROR', {
        code: responseErrorCode(searchResponse),
        summary: responseErrorSummary(searchResponse),
      });
      return;
    }

    const detailResponse = await activeTabRequest({ type: 'SCAN_CURRENT_JOB', scanOrder: 0 });
    if (!isRecord(detailResponse) || detailResponse.ok !== true || !('job' in detailResponse)) {
      sendEnvelope(request, 'ERROR', {
        code: responseErrorCode(detailResponse),
        summary: responseErrorSummary(detailResponse),
      });
      return;
    }
    sendEnvelope(request, 'SCAN_RESULT', { jobs: [detailResponse.job] });
    return;
  }

  if (request.type === 'DELIVERY_REQUEST') {
    const bossJobId =
      isRecord(request.payload) && typeof request.payload.bossJobId === 'string'
        ? request.payload.bossJobId
        : null;
    const url = isRecord(request.payload) ? jobDetailUrl(request.payload.url) : null;
    if (bossJobId === null || url === null) {
      sendEnvelope(request, 'ERROR', { code: 'INVALID_DELIVERY_REQUEST' });
      return;
    }
    const response = await jobPageRequest(url, {
      type: 'DELIVER_CURRENT_JOB',
      expectedBossJobId: bossJobId,
    });
    if (!isRecord(response) || response.ok !== true || typeof response.status !== 'string') {
      sendEnvelope(request, 'ERROR', {
        code: responseErrorCode(response),
      });
      return;
    }
    sendEnvelope(request, 'DELIVERY_RESULT', { status: response.status });
  }
}

function createBridgeSocket(configuration: PairingConfiguration, events: SocketEvents): WebSocket {
  const socket = new WebSocket(
    `ws://127.0.0.1:${configuration.port}/ws?token=${encodeURIComponent(configuration.token)}`,
  );
  socket.addEventListener('open', events.open);
  socket.addEventListener('message', (event) => events.message(String(event.data)));
  socket.addEventListener('error', events.error);
  socket.addEventListener('close', events.close);
  return socket;
}

function loadPairingConfiguration(): Promise<PairingConfiguration | null> {
  const generation = configurationGeneration;
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(pairingStorageKey, (stored) => {
      const error = chrome.runtime.lastError;
      if (error !== undefined) {
        reject(new Error(error.message));
        return;
      }
      if (pairingInProgress > 0 || generation !== configurationGeneration) {
        resolve(null);
        return;
      }
      const configuration = pairingConfiguration(stored[pairingStorageKey]);
      if (configuration !== null) {
        activeConfiguration = configuration;
      }
      resolve(configuration);
    });
  });
}

function savePairingConfiguration(configuration: PairingConfiguration): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set({ [pairingStorageKey]: configuration }, () => {
      const error = chrome.runtime.lastError;
      if (error !== undefined) {
        reject(new Error(error.message));
        return;
      }
      resolve();
    });
  });
}

function handleBridgeData(data: string): void {
  const valid = handleBridgeFrame(data, {
    send: (raw) => {
      connectionManager.send(raw);
    },
    onEnvelope: (request) => {
      void handleBridgeRequest(request).catch(() => {
        sendEnvelope(request, 'ERROR', { code: 'EXTENSION_REQUEST_FAILED' });
      });
    },
  });
  if (!valid) {
    connectionManager.close(1008, 'invalid message');
  }
}

const connectionManager = new BridgeConnectionManager({
  createSocket: createBridgeSocket,
  loadConfiguration: loadPairingConfiguration,
  saveConfiguration: savePairingConfiguration,
  onData: handleBridgeData,
});

async function pairBridge(configuration: PairingConfiguration): Promise<void> {
  const generation = configurationGeneration + 1;
  configurationGeneration = generation;
  pairingInProgress += 1;
  activeConfiguration = configuration;
  try {
    await connectionManager.pair(configuration);
  } catch (error) {
    if (configurationGeneration === generation) {
      activeConfiguration = null;
    }
    throw error;
  } finally {
    pairingInProgress -= 1;
  }
}

function restoreConfiguredBridge(): Promise<void> {
  return pairingInProgress > 0 ? Promise.resolve() : connectionManager.restore();
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (isRecord(message) && message.type === 'PAIR_LOCAL') {
    const configuration = pairingConfiguration(message.configuration);
    if (configuration === null) {
      sendResponse({ ok: false, code: 'INVALID_PAIRING_CONFIGURATION' });
      return false;
    }
    void pairBridge(configuration)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, code: 'BRIDGE_UNAVAILABLE' }));
    return true;
  }

  if (!isScanActiveTabMessage(message) && !isDeliveryActiveTabMessage(message)) {
    return false;
  }
  const contentMessage = isDeliveryActiveTabMessage(message)
    ? { type: 'DELIVER_CURRENT_JOB', expectedBossJobId: message.expectedBossJobId }
    : { type: 'SCAN_CURRENT_JOB' };
  void activeTabRequest(contentMessage).then(sendResponse);
  return true;
});

registerReconnectTriggers(
  {
    createAlarm: (name, periodInMinutes) => {
      void chrome.alarms.create(name, { periodInMinutes }).catch(() => undefined);
    },
    onAlarm: (listener) => {
      chrome.alarms.onAlarm.addListener((alarm) => listener(alarm.name));
    },
    onStartup: (listener) => {
      chrome.runtime.onStartup.addListener(listener);
    },
  },
  restoreConfiguredBridge,
);

void restoreConfiguredBridge().catch(() => undefined);

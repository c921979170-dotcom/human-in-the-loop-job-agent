import { describe, expect, it } from 'vitest';

import {
  BridgeConnectionManager,
  type BridgeConnectionManagerOptions,
  type ManagedSocket,
  type PairingConfiguration,
  type SocketEvents,
} from './connection-manager.js';

const configuration = {
  host: '127.0.0.1',
  port: 32145,
  token: 'a'.repeat(64),
  sessionId: 'desktop-session',
} as const satisfies PairingConfiguration;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolveDeferred!: (value: T) => void;
  let rejectDeferred!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveDeferred = (value) => resolve(value);
    rejectDeferred = reject;
  });
  return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

class FakeSocket implements ManagedSocket {
  public readyState = 0;
  public readonly sent: string[] = [];
  public readonly closeCalls: Array<readonly [number | undefined, string | undefined]> = [];
  private closeEventDeferred = false;

  public constructor(private readonly events: SocketEvents) {}

  public open(): void {
    this.readyState = 1;
    this.events.open();
  }

  public receive(data: string): void {
    this.events.message(data);
  }

  public error(): void {
    this.events.error();
  }

  public deferClose(): void {
    this.closeEventDeferred = true;
  }

  public finishClose(): void {
    this.closeEventDeferred = false;
    this.readyState = 3;
    this.events.close();
  }

  public send(data: string): void {
    this.sent.push(data);
  }

  public close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeCalls.push([code, reason]);
    if (!this.closeEventDeferred) {
      this.finishClose();
    }
  }
}

function managerFixture(overrides: Partial<BridgeConnectionManagerOptions> = {}): {
  manager: BridgeConnectionManager;
  sockets: FakeSocket[];
  createdFor: PairingConfiguration[];
  saved: PairingConfiguration[];
  received: string[];
} {
  const sockets: FakeSocket[] = [];
  const createdFor: PairingConfiguration[] = [];
  const saved: PairingConfiguration[] = [];
  const received: string[] = [];
  const options: BridgeConnectionManagerOptions = {
    createSocket: (nextConfiguration, events) => {
      const socket = new FakeSocket(events);
      createdFor.push(nextConfiguration);
      sockets.push(socket);
      return socket;
    },
    loadConfiguration: () => Promise.resolve(configuration),
    saveConfiguration: (nextConfiguration) => {
      saved.push(nextConfiguration);
      return Promise.resolve();
    },
    onData: (data) => {
      received.push(data);
    },
    ...overrides,
  };
  return {
    manager: new BridgeConnectionManager(options),
    sockets,
    createdFor,
    saved,
    received,
  };
}

describe('BridgeConnectionManager', () => {
  it('coalesces concurrent restore calls and reuses the open socket', async () => {
    const { manager, sockets, createdFor } = managerFixture();

    const first = manager.restore();
    const second = manager.restore();
    await Promise.resolve();

    expect(sockets).toHaveLength(1);
    expect(createdFor).toEqual([configuration]);
    sockets[0]?.open();
    await Promise.all([first, second]);

    await manager.restore();
    expect(sockets).toHaveLength(1);
  });

  it('reconnects after the current socket closes and ignores stale socket events', async () => {
    const { manager, sockets } = managerFixture();
    const firstRestore = manager.restore();
    await Promise.resolve();
    const firstSocket = sockets[0];
    expect(firstSocket).toBeDefined();
    firstSocket?.open();
    await firstRestore;

    firstSocket?.close();
    const secondRestore = manager.restore();
    await Promise.resolve();
    const secondSocket = sockets[1];
    expect(secondSocket).toBeDefined();
    secondSocket?.open();
    await secondRestore;

    firstSocket?.error();
    firstSocket?.close();
    expect(manager.send('new-socket-frame')).toBe(true);
    expect(secondSocket?.sent).toEqual(['new-socket-frame']);
    await manager.restore();
    expect(sockets).toHaveLength(2);
  });

  it('closes the old socket when switching configuration without letting its attempt clear the new one', async () => {
    const nextConfiguration = {
      ...configuration,
      port: 32146,
      sessionId: 'next-session',
    } as const satisfies PairingConfiguration;
    const { manager, sockets } = managerFixture();

    const firstPairResult = manager.pair(configuration).catch((error: unknown) => error);
    const secondPairOutcome = manager.pair(nextConfiguration).then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    const firstSocket = sockets[0];
    const secondSocket = sockets[1];

    expect(firstSocket?.closeCalls).toEqual([[undefined, undefined]]);
    expect(secondSocket).toBeDefined();
    await Promise.resolve();
    const concurrentSecondPair = manager.pair(nextConfiguration);
    expect(sockets).toHaveLength(2);

    secondSocket?.open();
    await concurrentSecondPair;
    const secondOutcome = await secondPairOutcome;
    if (secondOutcome.status !== 'rejected') {
      throw new Error('older same-configuration pair unexpectedly fulfilled');
    }
    expect(secondOutcome.error).toBeInstanceOf(Error);
    expect(secondOutcome.error).toMatchObject({ message: 'local bridge connection failed' });
    expect(await firstPairResult).toEqual(
      expect.objectContaining({ message: 'local bridge connection failed' }),
    );

    firstSocket?.open();
    firstSocket?.close();
    expect(manager.send('still-current')).toBe(true);
    expect(secondSocket?.sent).toEqual(['still-current']);
  });

  it('cancels a superseded pair before delayed stale socket events can save its configuration', async () => {
    const nextConfiguration = {
      ...configuration,
      port: 32146,
      sessionId: 'next-session',
    } as const satisfies PairingConfiguration;
    const { manager, sockets, saved, received } = managerFixture();

    const firstPairOutcome = manager.pair(configuration).then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    const firstSocket = sockets[0];
    expect(firstSocket).toBeDefined();
    firstSocket?.deferClose();

    const secondPair = manager.pair(nextConfiguration);
    const secondSocket = sockets[1];
    expect(secondSocket).toBeDefined();
    secondSocket?.open();
    await secondPair;
    expect(saved).toEqual([nextConfiguration]);

    firstSocket?.open();
    firstSocket?.receive('stale-inbound');
    firstSocket?.error();
    firstSocket?.finishClose();

    const firstOutcome = await firstPairOutcome;
    expect(saved).toEqual([nextConfiguration]);
    if (firstOutcome.status !== 'rejected') {
      throw new Error('superseded pair unexpectedly fulfilled');
    }
    expect(firstOutcome.error).toBeInstanceOf(Error);
    expect(firstOutcome.error).toMatchObject({ message: 'local bridge connection failed' });
    expect(manager.send('current-outbound')).toBe(true);
    expect(firstSocket?.sent).toEqual([]);
    expect(secondSocket?.sent).toEqual(['current-outbound']);
    expect(received).toEqual([]);
    secondSocket?.receive('current-inbound');
    expect(received).toEqual(['current-inbound']);
  });

  it('keeps an explicit pair when an older single-flight restore load resolves during save', async () => {
    const nextConfiguration = {
      ...configuration,
      port: 32146,
      sessionId: 'next-session',
    } as const satisfies PairingConfiguration;
    const loaded = deferred<PairingConfiguration | null>();
    const saveStarted = deferred<void>();
    const saveGate = deferred<void>();
    const saveRequests: PairingConfiguration[] = [];
    let stored: PairingConfiguration | null = null;
    let loadCalls = 0;
    const { manager, sockets, createdFor, received } = managerFixture({
      loadConfiguration: () => {
        loadCalls += 1;
        return loaded.promise;
      },
      saveConfiguration: (nextConfigurationToSave) => {
        saveRequests.push(nextConfigurationToSave);
        saveStarted.resolve(undefined);
        return saveGate.promise.then(() => {
          stored = nextConfigurationToSave;
        });
      },
    });

    const firstRestore = manager.restore();
    const secondRestore = manager.restore();
    const pairing = manager.pair(nextConfiguration);
    const pairedSocket = sockets[0];
    expect(pairedSocket).toBeDefined();
    pairedSocket?.open();
    await saveStarted.promise;

    const restoreDuringSave = manager.restore();
    loaded.resolve(configuration);
    await Promise.resolve();
    sockets[1]?.open();
    saveGate.resolve(undefined);
    await Promise.all([firstRestore, secondRestore, restoreDuringSave, pairing]);

    expect(createdFor).toEqual([nextConfiguration]);
    expect(loadCalls).toBe(1);
    expect(saveRequests).toEqual([nextConfiguration]);
    expect(stored).toEqual(nextConfiguration);
    expect(manager.send('paired-outbound')).toBe(true);
    expect(pairedSocket?.sent).toEqual(['paired-outbound']);
    pairedSocket?.receive('paired-inbound');
    expect(received).toEqual(['paired-inbound']);
  });

  it('serializes saves so a superseded pair rejects and the newest configuration persists last', async () => {
    const nextConfiguration = {
      ...configuration,
      port: 32146,
      sessionId: 'next-session',
    } as const satisfies PairingConfiguration;
    const firstSaveStarted = deferred<void>();
    const firstSave = deferred<void>();
    const saveRequests: PairingConfiguration[] = [];
    let stored: PairingConfiguration | null = null;
    const { manager, sockets } = managerFixture({
      saveConfiguration: (nextConfigurationToSave) => {
        saveRequests.push(nextConfigurationToSave);
        if (nextConfigurationToSave.sessionId === configuration.sessionId) {
          firstSaveStarted.resolve(undefined);
          return firstSave.promise.then(() => {
            stored = nextConfigurationToSave;
          });
        }
        stored = nextConfigurationToSave;
        return Promise.resolve();
      },
    });

    const firstPairOutcome = manager.pair(configuration).then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    sockets[0]?.open();
    await firstSaveStarted.promise;

    const secondPair = manager.pair(nextConfiguration);
    sockets[1]?.open();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    firstSave.resolve(undefined);

    await secondPair;
    const firstOutcome = await firstPairOutcome;
    expect(saveRequests).toEqual([configuration, nextConfiguration]);
    expect(stored).toEqual(nextConfiguration);
    if (firstOutcome.status !== 'rejected') {
      throw new Error('superseded pair unexpectedly fulfilled');
    }
    expect(firstOutcome.error).toBeInstanceOf(Error);
    expect(firstOutcome.error).toMatchObject({ message: 'local bridge connection failed' });
    expect(manager.send('newest-configuration')).toBe(true);
    expect(sockets[1]?.sent).toEqual(['newest-configuration']);
  });

  it('continues saving a newer pair after an older save fails', async () => {
    const nextConfiguration = {
      ...configuration,
      port: 32146,
      sessionId: 'next-session',
    } as const satisfies PairingConfiguration;
    const firstSaveStarted = deferred<void>();
    const firstSave = deferred<void>();
    const saveRequests: PairingConfiguration[] = [];
    let stored: PairingConfiguration | null = null;
    const { manager, sockets } = managerFixture({
      saveConfiguration: (nextConfigurationToSave) => {
        saveRequests.push(nextConfigurationToSave);
        if (nextConfigurationToSave.sessionId === configuration.sessionId) {
          firstSaveStarted.resolve(undefined);
          return firstSave.promise;
        }
        stored = nextConfigurationToSave;
        return Promise.resolve();
      },
    });

    const firstPair = manager.pair(configuration);
    const firstRejection = expect(firstPair).rejects.toThrow('storage unavailable');
    sockets[0]?.open();
    await firstSaveStarted.promise;

    const secondPair = manager.pair(nextConfiguration);
    sockets[1]?.open();
    firstSave.reject(new Error('storage unavailable'));

    await firstRejection;
    await secondPair;
    expect(saveRequests).toEqual([configuration, nextConfiguration]);
    expect(stored).toEqual(nextConfiguration);
    expect(sockets[1]?.closeCalls).toEqual([]);
    expect(manager.send('newest-after-old-save-failure')).toBe(true);
    expect(sockets[1]?.sent).toEqual(['newest-after-old-save-failure']);
  });

  it('disconnects the latest pair when saving fails and can restore the persisted configuration', async () => {
    const nextConfiguration = {
      ...configuration,
      port: 32146,
      sessionId: 'next-session',
    } as const satisfies PairingConfiguration;
    const saveStarted = deferred<void>();
    const saving = deferred<void>();
    const saveError = new Error('storage unavailable');
    const { manager, sockets, createdFor } = managerFixture({
      loadConfiguration: () => Promise.resolve(configuration),
      saveConfiguration: () => {
        saveStarted.resolve(undefined);
        return saving.promise;
      },
    });

    const pairing = manager.pair(nextConfiguration);
    const pairedSocket = sockets[0];
    expect(pairedSocket).toBeDefined();
    pairedSocket?.deferClose();
    pairedSocket?.open();
    await saveStarted.promise;
    saving.reject(saveError);

    await expect(pairing).rejects.toBe(saveError);
    expect(manager.send('after-save-failure')).toBe(false);
    expect(pairedSocket?.closeCalls).toEqual([[undefined, undefined]]);
    expect(pairedSocket?.sent).toEqual([]);

    const restoring = manager.restore();
    await Promise.resolve();
    const restoredSocket = sockets[1];
    expect(restoredSocket).toBeDefined();
    restoredSocket?.open();
    await restoring;

    expect(createdFor).toEqual([nextConfiguration, configuration]);
    expect(manager.send('after-restore')).toBe(true);
    expect(restoredSocket?.sent).toEqual(['after-restore']);
    pairedSocket?.finishClose();
    expect(manager.send('after-stale-close')).toBe(true);
  });

  it('saves pairing configuration only after a successful connection', async () => {
    const { manager, sockets, saved } = managerFixture();

    const pairing = manager.pair(configuration);
    expect(saved).toEqual([]);
    sockets[0]?.open();
    await pairing;

    expect(saved).toEqual([configuration]);
  });

  it('does not save pairing configuration when opening fails', async () => {
    const { manager, sockets, saved } = managerFixture();

    const pairing = manager.pair(configuration);
    sockets[0]?.error();

    await expect(pairing).rejects.toThrow('local bridge connection failed');
    expect(saved).toEqual([]);
  });

  it('creates a fresh socket when restoring after an opening error and close', async () => {
    const { manager, sockets } = managerFixture();

    const firstRestore = manager.restore();
    await Promise.resolve();
    sockets[0]?.error();
    sockets[0]?.close();
    await expect(firstRestore).rejects.toThrow('local bridge connection failed');

    const secondRestore = manager.restore();
    await Promise.resolve();
    expect(sockets).toHaveLength(2);
    sockets[1]?.open();
    await secondRestore;
    expect(manager.send('recovered')).toBe(true);
    expect(sockets[1]?.sent).toEqual(['recovered']);
  });

  it('sends only while open, forwards received data, and delegates close', async () => {
    const { manager, sockets, received } = managerFixture();
    const restoring = manager.restore();
    await Promise.resolve();
    const socket = sockets[0];

    expect(manager.send('too-soon')).toBe(false);
    expect(socket?.sent).toEqual([]);
    socket?.open();
    await restoring;

    expect(manager.send('outbound')).toBe(true);
    expect(socket?.sent).toEqual(['outbound']);
    socket?.receive('inbound');
    expect(received).toEqual(['inbound']);

    manager.close(1000, 'done');
    expect(socket?.closeCalls).toEqual([[1000, 'done']]);
    expect(manager.send('too-late')).toBe(false);
  });
});

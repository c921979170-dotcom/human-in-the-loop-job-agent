export type PairingConfiguration = {
  host: '127.0.0.1';
  port: number;
  token: string;
  sessionId: string;
};

export type SocketEvents = {
  open: () => void;
  message: (data: string) => void;
  error: () => void;
  close: () => void;
};

export type ManagedSocket = {
  readonly readyState: number;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
};

export type BridgeConnectionManagerOptions = {
  createSocket: (configuration: PairingConfiguration, events: SocketEvents) => ManagedSocket;
  loadConfiguration: () => Promise<PairingConfiguration | null>;
  saveConfiguration: (configuration: PairingConfiguration) => Promise<void>;
  onData: (data: string) => void;
};

const connectingState = 0;
const openState = 1;
const connectionFailureMessage = 'local bridge connection failed';

type OpeningAttempt = {
  key: string;
  promise: Promise<void>;
  cancel: () => void;
};

function configurationKey(configuration: PairingConfiguration): string {
  return `${configuration.host}:${String(configuration.port)}:${configuration.token}:${configuration.sessionId}`;
}

export class BridgeConnectionManager {
  private readonly options: BridgeConnectionManagerOptions;
  private socket: ManagedSocket | null = null;
  private activeKey: string | null = null;
  private generation = 0;
  private opening: OpeningAttempt | null = null;
  private pairVersion = 0;
  private pairsInProgress = 0;
  private restoring: Promise<void> | null = null;
  private saveQueue: Promise<void> = Promise.resolve();

  public constructor(options: BridgeConnectionManagerOptions) {
    this.options = options;
  }

  public async pair(configuration: PairingConfiguration): Promise<void> {
    const key = configurationKey(configuration);
    const pairVersion = this.pairVersion + 1;
    this.pairVersion = pairVersion;
    this.pairsInProgress += 1;
    this.restoring = null;
    try {
      await this.ensure(configuration);
      this.assertCurrentPair(pairVersion, key);
      const pairedSocket = this.socket;
      try {
        await this.queueSave(configuration);
      } catch (error) {
        this.rollbackFailedPair(pairVersion, key, pairedSocket);
        throw error;
      }
      this.assertCurrentPair(pairVersion, key);
    } finally {
      this.pairsInProgress -= 1;
    }
  }

  public restore(): Promise<void> {
    if (this.pairsInProgress > 0) {
      return Promise.resolve();
    }
    if (this.restoring !== null) {
      return this.restoring;
    }

    const pairVersion = this.pairVersion;
    const restoring = this.restoreAtVersion(pairVersion);
    const promise = restoring.finally(() => {
      if (this.restoring === promise) {
        this.restoring = null;
      }
    });
    this.restoring = promise;
    return promise;
  }

  public send(data: string): boolean {
    if (this.socket?.readyState !== openState) {
      return false;
    }
    this.socket.send(data);
    return true;
  }

  public close(code: number, reason: string): void {
    this.socket?.close(code, reason);
  }

  private assertCurrentPair(pairVersion: number, key: string): void {
    if (
      this.pairVersion !== pairVersion ||
      this.activeKey !== key ||
      this.socket?.readyState !== openState
    ) {
      throw new Error(connectionFailureMessage);
    }
  }

  private rollbackFailedPair(
    pairVersion: number,
    key: string,
    pairedSocket: ManagedSocket | null,
  ): void {
    if (
      this.pairVersion !== pairVersion ||
      this.activeKey !== key ||
      this.socket !== pairedSocket ||
      pairedSocket === null
    ) {
      return;
    }
    this.generation += 1;
    this.socket = null;
    this.activeKey = null;
    pairedSocket.close();
  }

  private queueSave(configuration: PairingConfiguration): Promise<void> {
    const saving = this.saveQueue.then(() => this.options.saveConfiguration(configuration));
    this.saveQueue = saving.catch(() => undefined);
    return saving;
  }

  private async restoreAtVersion(pairVersion: number): Promise<void> {
    if (this.pairsInProgress > 0 || this.pairVersion !== pairVersion) {
      return;
    }

    let configuration: PairingConfiguration | null;
    try {
      configuration = await this.options.loadConfiguration();
    } catch (error) {
      if (this.pairVersion !== pairVersion) {
        return;
      }
      throw error;
    }
    if (
      configuration === null ||
      this.pairsInProgress > 0 ||
      this.pairVersion !== pairVersion
    ) {
      return;
    }

    try {
      await this.ensure(configuration);
    } catch (error) {
      if (this.pairVersion !== pairVersion) {
        return;
      }
      throw error;
    }
  }

  private ensure(configuration: PairingConfiguration): Promise<void> {
    const key = configurationKey(configuration);
    if (this.activeKey === key && this.socket?.readyState === openState) {
      return Promise.resolve();
    }
    if (
      this.activeKey === key &&
      this.socket?.readyState === connectingState &&
      this.opening?.key === key
    ) {
      return this.opening.promise;
    }

    const previousSocket = this.socket;
    const previousOpening = this.opening;
    const generation = this.generation + 1;
    this.generation = generation;
    this.socket = null;
    this.opening = null;
    this.activeKey = key;
    previousOpening?.cancel();
    previousSocket?.close();

    let resolveOpening!: () => void;
    let rejectOpening!: (error: Error) => void;
    const opening = new Promise<void>((resolve, reject) => {
      resolveOpening = resolve;
      rejectOpening = reject;
    });
    let settled = false;
    let opened = false;
    let creating = true;
    let managedSocket: ManagedSocket | null = null;
    const rejectOnce = (): void => {
      if (!settled) {
        settled = true;
        rejectOpening(new Error(connectionFailureMessage));
      }
    };
    const resolveOnce = (): void => {
      if (!settled) {
        settled = true;
        resolveOpening();
      }
    };
    const isCurrentSocket = (): boolean =>
      this.generation === generation && (creating || this.socket === managedSocket);

    const promise = opening.finally(() => {
      if (this.opening?.promise === promise) {
        this.opening = null;
      }
    });
    const attempt = { key, promise, cancel: rejectOnce };
    this.opening = attempt;

    try {
      managedSocket = this.options.createSocket(configuration, {
        open: () => {
          if (!isCurrentSocket()) {
            return;
          }
          opened = true;
          resolveOnce();
        },
        message: (data) => {
          if (isCurrentSocket()) {
            this.options.onData(data);
          }
        },
        error: () => {
          if (isCurrentSocket()) {
            rejectOnce();
          }
        },
        close: () => {
          if (!isCurrentSocket()) {
            return;
          }
          this.socket = null;
          rejectOnce();
        },
      });
      creating = false;
      if (this.generation === generation && (!settled || opened)) {
        this.socket = managedSocket;
      }
    } catch {
      creating = false;
      rejectOnce();
    }
    return promise;
  }
}

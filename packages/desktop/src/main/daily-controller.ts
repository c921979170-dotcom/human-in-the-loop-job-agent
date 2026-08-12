import type { RunAction } from '@boss-auto/shared';

export type DailyManagedController = {
  handle: (action: RunAction) => Promise<void>;
  dispose: () => void;
};

type ScheduledTask = { cancel: () => void };

export type DailyControllerOptions = {
  now: () => Date;
  createController: (date: string) => DailyManagedController;
  schedule: (
    callback: () => void | Promise<void>,
    delayMs: number,
  ) => ScheduledTask;
  onActivated: (date: string) => void;
  onError: (error: Error) => void;
};

export function localDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function millisecondsUntilNextLocalDay(now: Date): number {
  const next = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    0,
    0,
  );
  return Math.max(1, next.getTime() - now.getTime());
}

export class DailyController {
  private activeDate: string;
  private active: DailyManagedController;
  private rolloverTask: ScheduledTask | null = null;
  private tail: Promise<void> = Promise.resolve();
  private disposed = false;

  public constructor(private readonly options: DailyControllerOptions) {
    this.activeDate = localDateKey(options.now());
    this.active = options.createController(this.activeDate);
    options.onActivated(this.activeDate);
    this.scheduleRollover();
  }

  public async handle(action: RunAction): Promise<void> {
    try {
      await this.enqueue(async () => {
        await this.rotateIfNeeded();
        await this.active.handle(action);
      });
    } catch (error) {
      this.options.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.rolloverTask?.cancel();
    this.rolloverTask = null;
    this.active.dispose();
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async rotateIfNeeded(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const nextDate = localDateKey(this.options.now());
    if (nextDate === this.activeDate) {
      return;
    }
    this.rolloverTask?.cancel();
    this.rolloverTask = null;
    await this.active.handle('STOP');
    this.active.dispose();
    this.activeDate = nextDate;
    this.active = this.options.createController(nextDate);
    this.options.onActivated(nextDate);
    this.scheduleRollover();
  }

  private scheduleRollover(): void {
    if (this.disposed) {
      return;
    }
    this.rolloverTask?.cancel();
    const delayMs = millisecondsUntilNextLocalDay(this.options.now());
    this.rolloverTask = this.options.schedule(
      () =>
        this.enqueue(async () => {
          const previousDate = this.activeDate;
          await this.rotateIfNeeded();
          if (this.activeDate === previousDate) {
            this.scheduleRollover();
          }
        }).catch((error: unknown) => {
          this.options.onError(error instanceof Error ? error : new Error(String(error)));
        }),
      delayMs,
    );
  }
}

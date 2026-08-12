export type StartupWarmupOptions = {
  waitForClient: (timeoutMs: number) => Promise<void>;
  prepare: () => Promise<void>;
  timeoutMs: number;
};

export async function warmReadOnlyQueue(options: StartupWarmupOptions): Promise<boolean> {
  try {
    await options.waitForClient(options.timeoutMs);
  } catch {
    return false;
  }
  await options.prepare();
  return true;
}

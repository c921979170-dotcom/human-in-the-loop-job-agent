export type ExtensionHealth = {
  reachable: boolean;
  loggedIn: boolean;
};

export type ModelHealth = {
  reachable: boolean;
  modelAvailable: boolean;
};

export type PreflightPorts = {
  extension: { health: () => Promise<ExtensionHealth> };
  model: { health: () => Promise<ModelHealth> };
  database: { health: () => Promise<boolean> };
};

export type PreflightFailure =
  | 'EXTENSION_UNAVAILABLE'
  | 'BOSS_NOT_LOGGED_IN'
  | 'MODEL_UNAVAILABLE'
  | 'DATABASE_UNAVAILABLE';

export type PreflightResult = {
  ok: boolean;
  failures: PreflightFailure[];
};

export async function runPreflight(ports: PreflightPorts): Promise<PreflightResult> {
  const [extensionResult, modelResult, databaseResult] = await Promise.allSettled([
    ports.extension.health(),
    ports.model.health(),
    ports.database.health(),
  ]);
  const failures: PreflightFailure[] = [];

  if (extensionResult.status === 'rejected' || !extensionResult.value.reachable) {
    failures.push('EXTENSION_UNAVAILABLE');
  } else if (!extensionResult.value.loggedIn) {
    failures.push('BOSS_NOT_LOGGED_IN');
  }

  if (
    modelResult.status === 'rejected' ||
    !modelResult.value.reachable ||
    !modelResult.value.modelAvailable
  ) {
    failures.push('MODEL_UNAVAILABLE');
  }

  if (databaseResult.status === 'rejected' || !databaseResult.value) {
    failures.push('DATABASE_UNAVAILABLE');
  }

  return { ok: failures.length === 0, failures };
}

import { describe, expect, it } from 'vitest';

import { runPreflight, type PreflightPorts } from './preflight.js';

function healthyPorts(): PreflightPorts {
  return {
    extension: {
      health: () => Promise.resolve({ reachable: true, loggedIn: true }),
    },
    model: {
      health: () => Promise.resolve({ reachable: true, modelAvailable: true }),
    },
    database: {
      health: () => Promise.resolve(true),
    },
  };
}

describe('runPreflight', () => {
  it('passes only when the extension, login, model, and database are healthy', async () => {
    await expect(runPreflight(healthyPorts())).resolves.toEqual({ ok: true, failures: [] });
  });

  it.each([
    {
      code: 'EXTENSION_UNAVAILABLE',
      mutate: (ports: PreflightPorts) => {
        ports.extension.health = () => Promise.resolve({ reachable: false, loggedIn: false });
      },
    },
    {
      code: 'BOSS_NOT_LOGGED_IN',
      mutate: (ports: PreflightPorts) => {
        ports.extension.health = () => Promise.resolve({ reachable: true, loggedIn: false });
      },
    },
    {
      code: 'MODEL_UNAVAILABLE',
      mutate: (ports: PreflightPorts) => {
        ports.model.health = () => Promise.resolve({ reachable: true, modelAvailable: false });
      },
    },
    {
      code: 'DATABASE_UNAVAILABLE',
      mutate: (ports: PreflightPorts) => {
        ports.database.health = () => Promise.resolve(false);
      },
    },
  ] as const)('fails closed with $code', async ({ code, mutate }) => {
    const ports = healthyPorts();
    mutate(ports);

    const result = await runPreflight(ports);

    expect(result.ok).toBe(false);
    expect(result.failures).toContain(code);
  });
});

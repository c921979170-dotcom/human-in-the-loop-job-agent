import { describe, expect, it } from 'vitest';

import { requestSearchPageUntilReady } from './scan-readiness.js';

describe('search-page readiness', () => {
  it('retries only a not-yet-mounted search layout and returns the first ready response', async () => {
    const responses = [
      { ok: false, code: 'NOT_SEARCH_PAGE', pageKind: 'DETAIL' },
      { ok: false, code: 'NOT_SEARCH_PAGE', pageKind: 'UNKNOWN' },
      { ok: true, pageKind: 'SEARCH', links: ['job'] },
    ];
    let attempts = 0;
    let waits = 0;

    const result = await requestSearchPageUntilReady(
      () => Promise.resolve(responses[attempts++] ?? responses.at(-1)),
      () => {
        waits += 1;
        return Promise.resolve();
      },
      5,
    );

    expect(result).toEqual(responses[2]);
    expect(attempts).toBe(3);
    expect(waits).toBe(2);
  });

  it('does not retry a concrete structural error', async () => {
    let attempts = 0;
    const response = { ok: false, code: 'UNKNOWN_DOM', pageKind: 'SEARCH' };

    const result = await requestSearchPageUntilReady(
      () => {
        attempts += 1;
        return Promise.resolve(response);
      },
      () => Promise.resolve(),
      5,
    );

    expect(result).toBe(response);
    expect(attempts).toBe(1);
  });
});

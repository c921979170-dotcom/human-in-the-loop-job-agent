function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export async function requestSearchPageUntilReady(
  request: () => Promise<unknown>,
  wait: () => Promise<void>,
  attemptLimit: number,
): Promise<unknown> {
  if (!Number.isInteger(attemptLimit) || attemptLimit < 1) {
    throw new Error('attempt limit must be a positive integer');
  }

  let response: unknown;
  for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
    response = await request();
    if (!isRecord(response) || response.code !== 'NOT_SEARCH_PAGE') {
      return response;
    }
    if (attempt + 1 < attemptLimit) {
      await wait();
    }
  }
  return response;
}

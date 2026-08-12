function sanitizedUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '[REDACTED_URL]';
  }
}

export function sanitizeErrorSummary(message: string): string {
  return message
    .replace(/https?:\/\/[^\s<>"']+/giu, sanitizedUrl)
    .replace(/\b[a-f0-9]{64}\b/giu, '[REDACTED]')
    .replace(/Bearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/token\s*=\s*\S+/giu, 'token=[REDACTED]')
    .replace(/[\r\n]+/gu, ' ')
    .trim()
    .slice(0, 500);
}

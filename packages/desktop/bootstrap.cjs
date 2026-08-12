const { appendFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const { app } = require('electron');

function sanitized(value) {
  return String(value)
    .replace(/\b[a-f0-9]{64}\b/giu, '[REDACTED]')
    .replace(/Bearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/[\r\n]+/gu, ' ')
    .trim();
}

const mainUrl = pathToFileURL(join(__dirname, 'dist', 'main', 'main.js')).href;
import(mainUrl).catch((error) => {
  const directory = app.getPath('userData');
  mkdirSync(directory, { recursive: true });
  appendFileSync(
    join(directory, 'bootstrap-errors.log'),
    `${new Date().toISOString()} ${sanitized(error?.stack ?? error)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  app.quit();
});

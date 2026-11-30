'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DSH_WEB_LOG = process.env.DSH_WEB_LOG || '/var/log/dsh-web.log';
const TOKEN_FILE_AUTO = process.env.DSH_TOKEN_FILE_AUTO || '/run/dsh/.dsh-launch-token';

let cachedToken = '';

/**
 * Extract the latest launch token from dsh-web log text.
 * @param {string} text
 * @returns {string}
 */
function extractTokenFromLog(text) {
  if (!text) return '';
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('dsh web:') || !line.includes('token=')) continue;
    const match = line.match(/dsh web:\s*(\S+)/);
    if (!match) continue;
    try {
      const url = new URL(match[1]);
      const tok = url.searchParams.get('token');
      if (tok) return tok;
    } catch {
      const tokMatch = match[1].match(/[?&]token=([^&#\s]+)/);
      if (tokMatch) return decodeURIComponent(tokMatch[1]);
    }
  }
  return '';
}

/**
 * Persist token into DSH_TOKEN_FILE_AUTO with 0600 permissions.
 * @param {string} token
 */
function persistTokenFile(token) {
  if (!token || !TOKEN_FILE_AUTO) return;
  try {
    fs.mkdirSync(path.dirname(TOKEN_FILE_AUTO), { recursive: true });
    fs.writeFileSync(TOKEN_FILE_AUTO, `${token}\n`, { mode: 0o600 });
  } catch {
    // Non-fatal: in-memory cache still holds the token.
  }
}

/**
 * Scan log and token file once and update cachedToken.
 * @returns {string}
 */
function scanOnce() {
  try {
    if (fs.existsSync(DSH_WEB_LOG)) {
      const logContent = fs.readFileSync(DSH_WEB_LOG, 'utf8');
      const fromLog = extractTokenFromLog(logContent);
      if (fromLog) {
        cachedToken = fromLog;
        persistTokenFile(fromLog);
        return fromLog;
      }
    }
  } catch {
    // Ignore log read errors and fall back to token file.
  }

  try {
    if (fs.existsSync(TOKEN_FILE_AUTO)) {
      const fromFile = fs.readFileSync(TOKEN_FILE_AUTO, 'utf8').trim();
      if (fromFile) {
        cachedToken = fromFile;
        return fromFile;
      }
    }
  } catch {
    // Ignore token file read errors.
  }

  return cachedToken;
}

/**
 * Return cached launch token or rescan when forced/missing.
 * @param {{ forceRefresh?: boolean }} [options]
 * @returns {string}
 */
function ensureToken(options = {}) {
  if (!options.forceRefresh && cachedToken) {
    return cachedToken;
  }
  return scanOnce();
}

module.exports = {
  extractTokenFromLog,
  scanOnce,
  ensureToken,
};

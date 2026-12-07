'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

// Same fields the GUI kept in localStorage ("eg-connection", "eg-eps", ...),
// plus the selected log types ("enabledStanzas").
const DEFAULTS = {
  splunkUrl: 'https://localhost:8089',
  splunkToken: '',
  hecUrl: 'https://localhost:8088',
  hecToken: '',
  verifySsl: false, // GUI default. Splunk ships with a self-signed cert.
  defaultEps: 200,
  logTypes: [],
};

// Environment variables win over the file (handy for CI / containers).
const ENV_MAP = {
  splunkUrl: 'SPLUNK_URL',
  splunkToken: 'SPLUNK_TOKEN',
  hecUrl: 'SPLUNK_HEC_URL',
  hecToken: 'SPLUNK_HEC_TOKEN',
  verifySsl: 'SPLUNK_VERIFY_SSL',
  defaultEps: 'SPLUNK_EPS',
};

const SECRET_KEYS = new Set(['splunkToken', 'hecToken']);

function configPath() {
  if (process.env.SPLUNK_EB_CONFIG) return process.env.SPLUNK_EB_CONFIG;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'splunk-event-cli', 'config.json');
}

function readFile() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`Cannot read config ${configPath()}: ${e.message}`);
  }
}

function writeFile(obj) {
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  // Tokens live in here: owner-only permissions.
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(p, 0o600);
}

function coerce(key, value) {
  if (key === 'verifySsl') {
    if (typeof value === 'boolean') return value;
    const v = String(value).toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
    throw new Error(`verifySsl must be true or false (got "${value}")`);
  }
  if (key === 'defaultEps') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1) throw new Error(`defaultEps must be a number >= 1 (got "${value}")`);
    return Math.round(n);
  }
  if (key === 'splunkUrl' || key === 'hecUrl') {
    const v = String(value).trim();
    if (!/^https?:\/\//i.test(v)) throw new Error(`${key} must start with http:// or https:// (got "${value}")`);
    return v.replace(/\/+$/, '');
  }
  return String(value);
}

// Effective config: defaults < file < environment. `source` tells where each value came from.
function load() {
  const file = readFile();
  const cfg = { ...DEFAULTS, ...file };
  const source = {};
  for (const k of Object.keys(DEFAULTS)) source[k] = k in file ? 'file' : 'default';
  for (const [k, env] of Object.entries(ENV_MAP)) {
    if (process.env[env] !== undefined && process.env[env] !== '') {
      cfg[k] = coerce(k, process.env[env]);
      source[k] = `env ${env}`;
    }
  }
  return { cfg, source };
}

function set(key, value) {
  if (!(key in DEFAULTS) || key === 'logTypes') {
    const valid = Object.keys(DEFAULTS).filter((k) => k !== 'logTypes').join(', ');
    throw new Error(`Unknown key "${key}". Valid keys: ${valid}`);
  }
  const file = readFile();
  file[key] = coerce(key, value);
  writeFile(file);
}

function unset(key) {
  const file = readFile();
  delete file[key];
  writeFile(file);
}

function setLogTypes(list) {
  const file = readFile();
  file.logTypes = [...new Set(list)].sort();
  writeFile(file);
}

function mask(key, value) {
  if (!SECRET_KEYS.has(key) || !value) return value;
  return value.length <= 8 ? '********' : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

module.exports = { DEFAULTS, ENV_MAP, SECRET_KEYS, configPath, load, set, unset, setLogTypes, mask, coerce };

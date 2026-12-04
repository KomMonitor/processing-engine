'use strict';
const { fork } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const contexts = require('./ExecutionContextService');
const progress = require('./ProgressHelperService');
const fetcher = require('./KomMonitorDataFetcherService');
const readArguments = { fetchScriptCodeById: 2, fetchSpatialUnitById: 3, fetchSpatialUnitsMetadata: 2,
  fetchAvailableSpatialUnits: 2, fetchTargetSpatialUnitAndHigher: 3, fetchGeoresourceById: 3,
  fetchGeoresourceMetadataById: 2, fetchGeoresourcesByIds: 3, fetchIndicatorById: 4,
  fetchIndicatorMetadataById: 2, fetchIndicatorsByIds: 4 };

exports.open = async function(code, scriptId, principal) {
  const job = contexts.state();
  if (!job) throw contexts.failure(401, 'Script execution context unavailable');
  const bytes = Buffer.isBuffer(code) ? code : Buffer.from(code);
  const digest = createHash('sha256').update(bytes).digest('hex');
  job.scripts.push({ scriptId, sha256: digest });
  let bindings;
  try { bindings = JSON.parse(process.env.PE_ALLOWED_SCRIPT_DIGESTS || '{}'); }
  catch (_) { throw contexts.failure(500, 'Invalid script source binding'); }
  const allowed = bindings[scriptId];
  if (!(Array.isArray(allowed) ? allowed : [allowed]).includes(digest)) {
    throw contexts.failure(403, 'Script source binding required');
  }
  const filename = progress.file('script-' + digest + '.cjs', job);
  fs.writeFileSync(filename, bytes, { mode: 0o600 });
  // This child receives public computation configuration only, never the parent's credentials.
  const env = { NODE_ENV: 'production', DISABLE_LOGS: 'true',
    KOMMONITOR_DATA_MANAGEMENT_URL: process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET || '',
    KOMMONITOR_DATA_MANAGEMENT_URL_GET: process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET || '' };
  for (const name of ['FEATURE_ID_PROPERTY_NAME', 'FEATURE_NAME_PROPERTY_NAME', 'OPEN_ROUTE_SERVICE_URL']) if (process.env[name]) env[name] = process.env[name];
  const child = fork(path.join(__dirname, 'ScriptWorkerService.js'), [filename], {
    cwd: progress.directory(job), env, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  const pending = new Map();
  let sequence = 0;
  let readyResolve, readyReject;
  let closed = false;
  const timeout = Number(process.env.PE_SCRIPT_TIMEOUT_MS || 30000);
  if (!Number.isFinite(timeout) || timeout < 1) { child.kill(); throw contexts.failure(500, 'Invalid script timeout'); }
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const startup = setTimeout(() => { readyReject(contexts.failure(500, 'Script startup timed out')); child.kill(); }, timeout);
  function send(message) { if (child.connected) child.send(message, () => {}); }
  child.on('message', async message => {
    if (message.kind === 'violation') {
      try { contexts.withExecution(job, principal, () => contexts.invalidate()); }
      catch (_) { /* Closed execution cannot publish further results. */ }
      return;
    }
    if (message.kind === 'ready') { clearTimeout(startup); readyResolve(); return; }
    if (message.kind === 'fatal') { clearTimeout(startup); readyReject(contexts.failure(500, 'Script module failed')); child.kill(); return; }
    if (message.kind === 'log') {
      if (typeof message.message !== 'string' || !['INFO', 'ERROR'].includes(message.level)) return;
      try {
        contexts.withExecution(job, principal, () => {
          const suffix = job.type === 'defaultComputation' ? 'defaultComputation' : 'customComputation';
          progress[(message.level === 'ERROR' ? 'addErrorLog_' : 'addInfoLog_') + suffix](message.message);
        });
      } catch (_) { /* Expired contexts cannot emit further private job logs. */ }
      return;
    }
    if (message.kind === 'read') {
      try {
        const value = await contexts.withExecution(job, principal, () => {
          if (message.method === 'axios.get') return fetcher.readScriptRequest(message.url, principal);
          const size = readArguments[message.method];
          if (size === undefined || !Array.isArray(message.args)) throw contexts.failure(403, 'Unsupported script read');
          return fetcher[message.method](...message.args.slice(0, size), principal);
        }, true);
        send({ kind: 'readResult', id: message.id, value });
      } catch (_) {
        try { contexts.withExecution(job, principal, () => contexts.invalidate()); }
        catch (_) { /* Closed execution cannot publish further results. */ }
        send({ kind: 'readResult', id: message.id, error: 'Script data request failed' });
      }
      return;
    }
    if (message.kind === 'result') {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id); clearTimeout(item.timer);
      message.error ? item.reject(contexts.failure(500, 'Script calculation failed')) : item.resolve(message.value);
    }
  });
  child.on('error', () => { readyReject(contexts.failure(500, 'Script process failed')); });
  child.on('exit', () => {
    clearTimeout(startup); readyReject(contexts.failure(500, 'Script process ended'));
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(contexts.failure(500, 'Script process ended')); }
    pending.clear();
  });
  try { await ready; } catch (error) { child.kill(); throw error; }
  return {
    call(method, args) {
      if (closed || !['computeIndicator', 'aggregateIndicator'].includes(method)) return Promise.reject(contexts.failure(500, 'Script unavailable'));
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(contexts.failure(500, 'Script timed out')); child.kill(); }, timeout);
        pending.set(id, { resolve, reject, timer }); send({ kind: 'call', id, method, args });
      });
    },
    close() { closed = true; child.kill(); }
  };
};

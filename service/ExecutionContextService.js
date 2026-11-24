'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID, createHash } = require('node:crypto');
const helper = require('kommonitor-keycloak-helper');
const principals = new WeakMap();
const jobs = new Map();
const secrets = new Map();
const running = new AsyncLocalStorage();
// This state is never serialized into Redis, a job DTO or a script message.
const captured = new WeakMap();

function failure(status, message) { return Object.assign(new Error(message), { status }); }
function validate(info) {
  if (!info || info.active !== true || typeof info.sub !== 'string' || !info.sub.trim()
      || !Number.isFinite(info.exp) || info.exp * 1000 <= Date.now()) throw failure(401, 'Valid authentication required');
  const role = process.env.KOMMONITOR_ADMIN_ROLENAME;
  if (!role || !info.realm_access || !Array.isArray(info.realm_access.roles) || !info.realm_access.roles.includes(role)) {
    throw failure(403, 'Configured service role required');
  }
  return info;
}
function bind(info, token) {
  const technical = (process.env.PE_TECHNICAL_SUBJECTS || '').split(',').map(x => x.trim()).filter(Boolean);
  const principal = Object.freeze({ sub: info.sub, expiresAt: info.exp * 1000,
    executionType: technical.includes(info.sub) ? 'technical' : 'interactive' });
  principals.set(principal, token);
  const expiry = setTimeout(() => principals.delete(principal), Math.max(1, Math.min(info.exp * 1000 - Date.now(), 2147483647)));
  expiry.unref();
  return principal;
}
async function authenticate(header) {
  if (typeof header !== 'string' || !/^Bearer [^\s]+$/.test(header)) throw failure(401, 'Valid authentication required');
  const token = header.slice(7);
  try { return bind(validate(await helper.introspectToken(token)), token); }
  catch (error) { throw error.status ? error : failure(401, 'Authentication unavailable'); }
}
function requirePrincipal(principal = current()) {
  if (!principal || !principals.has(principal) || principal.expiresAt <= Date.now()) throw failure(401, 'Execution context unavailable');
  return principal;
}
function config(principal) {
  principal = requirePrincipal(principal);
  return { headers: { Authorization: 'Bearer ' + principals.get(principal) }, timeout: 15000, maxRedirects: 0 };
}
function current() { return running.getStore()?.principal; }
function state() { return running.getStore()?.job; }
function createJob(input, type, principal) {
  requirePrincipal(principal);
  const id = randomUUID();
  const job = { id, type, owner: principal.sub, executionType: principal.executionType,
    input: structuredClone(input), inputs: [], scripts: [], complete: false, failed: false,
    progress: 0, logs: [], integration: [], createdAt: Date.now(), running: false };
  let targets;
  try {
    targets = JSON.parse(process.env.PE_PRIVATE_RESULT_TARGETS || '[]');
    if (!Array.isArray(targets) || targets.some(t => !t || ['indicatorId','spatialUnitId','scriptId'].some(k => typeof t[k] !== 'string' || !t[k] || t[k].length > 255)
        || !/^[0-9a-f]{64}$/.test(t.sha256)) || new Set(targets.map(t => JSON.stringify([t.indicatorId,t.spatialUnitId]))).size !== targets.length) throw Error();
  } catch (_) { throw failure(503, 'Private result binding unavailable'); }
  captured.set(job, { input: structuredClone(input), owner: principal.sub, type: principal.executionType,
    targets: structuredClone(targets), reads: [], codes: [], invalid: false, records: 0, generations: new Map() });
  return job;
}
function create(input, type, principal) {
  const job = createJob(input, type, principal);
  const id = job.id;
  jobs.set(id, job);
  const expiry = setTimeout(() => secrets.delete(id), Math.max(1, Math.min(principal.expiresAt - Date.now(), 2147483647)));
  expiry.unref();
  secrets.set(id, { token: principals.get(principal), expiresAt: principal.expiresAt, expiry });
  return { origin: { version: 1, contextId: id, owner: job.owner, executionType: job.executionType } };
}
async function withUnqueuedDefaultComputation(input, principal, work) {
  const job = createJob(input, 'defaultComputation', principal);
  try {
    return await withExecution(job, principal, work);
  } finally {
    require('./ProgressHelperService').remove(job);
  }
}
function origin(queuedJob, type) {
  const source = queuedJob?.data?.origin;
  const job = source?.version === 1 && jobs.get(source.contextId);
  if (!job || job.type !== type || job.owner !== source.owner || job.executionType !== source.executionType) {
    throw failure(404, 'Job unavailable');
  }
  if (job.queueId !== undefined && job.queueId !== String(queuedJob.id)) throw failure(404, 'Job unavailable');
  job.queueId = String(queuedJob.id);
  return job;
}
async function run(queuedJob, type, work) {
  const job = origin(queuedJob, type);
  const secret = secrets.get(job.id);
  job.running = true;
  job.phase = 'authentication';
  let principal;
  try {
    if (!secret || secret.expiresAt <= Date.now()) throw failure(401, 'Execution context unavailable');
    principal = await authenticate('Bearer ' + secret.token);
    if (principal.sub !== job.owner || principal.executionType !== job.executionType) throw failure(401, 'Execution identity changed');
    return await running.run({ job, principal }, async () => {
      phase('computation');
      const result = await work(principal, job);
      phase('verification');
      await require('./KomMonitorDataFetcherService').verifyInputs(job.inputs, principal);
      job.complete = true;
      require('./JobArchiveService').save(job);
      return result;
    });
  } catch (error) {
    job.complete = false;
    job.failed = true;
    job.failure = require('./JobFailureService').capture(job.phase, error.status);
    try {
      queuedJob.data.origin.inputs = structuredClone(job.inputs);
      queuedJob.data.origin.scripts = structuredClone(job.scripts);
      // The existing Bee-Queue terminal transition persists origin and a safe error.
      require('node:fs').writeFileSync(require('./ProgressHelperService').file('progress.json', job),
        JSON.stringify({ jobId: job.queueId, jobType: job.type, progress: job.progress,
          logs: job.logs, spatialUnitIntegration: job.integration }), { mode: 0o600 });
      require('./JobArchiveService').save(job);
    } catch (_) { /* No durable failure visibility without a complete archive. */ }
    throw failure(error.status || 500, 'Processing failed');
  } finally {
    job.running = false;
    if (principal) principals.delete(principal);
    if (secret) clearTimeout(secret.expiry);
    secrets.delete(job.id);
  }
}
async function authorize(queuedJob, type, requester) {
  requirePrincipal(requester);
  let job;
  try {
    job = jobs.get(queuedJob?.data?.origin?.contextId);
    if (!job) job = require('./JobArchiveService').load(queuedJob, type);
    else job = origin(queuedJob, type);
    if (require('./JobArchiveService').expired(job)) throw failure(404, 'Job unavailable');
  } catch (_) { throw failure(404, 'Job unavailable'); }
  if (job.owner !== requester.sub) throw failure(404, 'Job unavailable');
  try {
    await require('./KomMonitorDataFetcherService').verifyInputs(job.inputs, requester);
    if (!job.complete && !job.failed && !secrets.has(job.id)) throw failure(404, 'Job unavailable');
    return job;
  } catch (_) { throw failure(404, 'Job unavailable'); }
}
async function middleware(req, res, next) {
  try {
    const principal = req.executionPrincipal = await authenticate(req.get('Authorization'));
    const release = () => principals.delete(principal);
    res.once('finish', release); res.once('close', release);
    next();
  }
  catch (error) { res.status(error.status || 401).json({ error: error.message }); }
}
function record(input, evidence) {
  const job = state();
  if (job) {
    const capture = captured.get(job);
    if (capture) {
      if (capture.targets.some(t => t.indicatorId === capture.input.targetIndicatorId)
          && (capture.reads.length >= 256 || capture.records + (input.usedRecords?.length || 0) > 100000)) {
        capture.invalid = true;
        throw failure(413, 'Private result limits exceeded');
      }
      capture.reads.push(structuredClone({ ...input, evidence }));
      capture.records += input.usedRecords?.length || 0;
    }
    job.inputs.push(structuredClone(input));
  }
}
function privateState() {
  const job = state();
  const capture = job && captured.get(job);
  const principal = requirePrincipal();
  if (!capture || capture.owner !== principal.sub || capture.owner !== job.owner
      || capture.type !== principal.executionType || job.failed) throw failure(403, 'Private execution binding unavailable');
  return capture;
}
function codeExecuted(scriptId, code) {
  const capture = privateState();
  if (scriptId !== capture.input.scriptId) throw failure(403, 'Private code binding unavailable');
  capture.codes.push({ resourceId: scriptId, sha256: createHash('sha256').update(code).digest('hex') });
}
function invalidate() { const capture = state() && captured.get(state()); if (capture) capture.invalid = true; }
function discard(id) {
  const secret = secrets.get(id);
  if (secret) clearTimeout(secret.expiry);
  const job = jobs.get(id);
  if (job) require('./ProgressHelperService').remove(job);
  secrets.delete(id); jobs.delete(id);
}
function withExecution(job, principal, work, scriptRead = false) { return running.run({ job, principal: requirePrincipal(principal), scriptRead }, work); }
function isScriptRead() { return running.getStore()?.scriptRead === true; }
function phase(value) {
  if (!require('./JobFailureService').phases.has(value)) throw failure(500, 'Invalid processing phase');
  const job = state();
  if (job) job.phase = value;
}
// Preserve the former numeric temporary-file retention, including job-specific directories.
const cleanup = setInterval(() => {
  const holding = Number(process.env.PE_JOB_HOLD_MS || 302400000);
  if (!Number.isFinite(holding) || holding < 1) return;
  for (const [id, job] of jobs) if (!job.running && Date.now() - job.createdAt > holding) {
    try { discard(id); } catch (_) { /* Keep state for a later bounded cleanup attempt. */ }
  }
  try { require('./JobArchiveService').cleanup(); } catch (_) { /* Retry on next interval. */ }
}, 60000);
cleanup.unref();
module.exports = { authenticate, requirePrincipal, config, current, state, create, origin, run, authorize, middleware, record, discard, failure, withExecution,
  privateState, codeExecuted, invalidate, isScriptRead, phase, withUnqueuedDefaultComputation };

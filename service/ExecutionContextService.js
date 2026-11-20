'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const helper = require('kommonitor-keycloak-helper');
const principals = new WeakMap();
const jobs = new Map();
const secrets = new Map();
const running = new AsyncLocalStorage();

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
function create(input, type, principal) {
  requirePrincipal(principal);
  const id = randomUUID();
  const job = { id, type, owner: principal.sub, executionType: principal.executionType,
    input: structuredClone(input), inputs: [], scripts: [], complete: false, failed: false,
    progress: 0, logs: [], integration: [], createdAt: Date.now(), running: false };
  jobs.set(id, job);
  const expiry = setTimeout(() => secrets.delete(id), Math.max(1, Math.min(principal.expiresAt - Date.now(), 2147483647)));
  expiry.unref();
  secrets.set(id, { token: principals.get(principal), expiresAt: principal.expiresAt, expiry });
  return { origin: { version: 1, contextId: id, owner: job.owner, executionType: job.executionType } };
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
  let principal;
  try {
    if (!secret || secret.expiresAt <= Date.now()) throw failure(401, 'Execution context unavailable');
    principal = await authenticate('Bearer ' + secret.token);
    if (principal.sub !== job.owner || principal.executionType !== job.executionType) throw failure(401, 'Execution identity changed');
    return await running.run({ job, principal }, async () => {
      const result = await work(principal, job);
      await require('./KomMonitorDataFetcherService').verifyInputs(job.inputs, principal);
      job.complete = true;
      return result;
    });
  } catch (error) {
    job.failed = true;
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
  const job = origin(queuedJob, type);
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
function record(input) { const job = state(); if (job) job.inputs.push(structuredClone(input)); }
function discard(id) {
  const secret = secrets.get(id);
  if (secret) clearTimeout(secret.expiry);
  const job = jobs.get(id);
  if (job) require('./ProgressHelperService').remove(job);
  secrets.delete(id); jobs.delete(id);
}
function withExecution(job, principal, work) { return running.run({ job, principal: requirePrincipal(principal) }, work); }
// Preserve the former numeric temporary-file retention, including job-specific directories.
const cleanup = setInterval(() => {
  const holding = Number(process.env.PE_JOB_HOLD_MS || 302400000);
  if (!Number.isFinite(holding) || holding < 1) return;
  for (const [id, job] of jobs) if (!job.running && Date.now() - job.createdAt > holding) {
    try { discard(id); } catch (_) { /* Keep state for a later bounded cleanup attempt. */ }
  }
}, 60000);
cleanup.unref();
module.exports = { authenticate, requirePrincipal, config, current, state, create, origin, run, authorize, middleware, record, discard, failure, withExecution };

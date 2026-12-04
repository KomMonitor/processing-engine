'use strict';
const fs = require('node:fs');
const path = require('node:path');
const contexts = require('./ExecutionContextService');
const root = path.resolve(process.env.PE_JOB_ROOT || 'tmp/jobs');

function directory(job = contexts.state()) {
  if (!job || !/^[0-9a-f-]{36}$/.test(job.id)) throw contexts.failure(404, 'Job storage unavailable');
  const result = path.join(root, job.id);
  fs.mkdirSync(result, { recursive: true, mode: 0o700 });
  return result;
}
function file(name, job) {
  if (!/^[a-zA-Z0-9.-]+$/.test(name)) throw contexts.failure(404, 'Job file unavailable');
  return path.join(directory(job), name);
}
function readFile(name, job) {
  const target = file(name, job);
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(target)) !== fs.realpathSync(directory(job))) {
    throw contexts.failure(404, 'Job file unavailable');
  }
  return fs.readFileSync(target, 'utf8');
}
exports.directory = directory;
exports.file = file;
exports.readFile = readFile;
exports.remove = function(job) {
  if (!job || !/^[0-9a-f-]{36}$/.test(job.id)) throw contexts.failure(404, 'Job storage unavailable');
  const target = path.join(root, job.id);
  if (path.dirname(target) !== root) throw contexts.failure(404, 'Job storage unavailable');
  if (fs.existsSync(target) && !fs.lstatSync(target).isSymbolicLink()) fs.rmSync(target, { recursive: true, force: true });
};
exports.persistJobProgress = function(jobId, type, progress) {
  const job = contexts.state();
  if (!job || job.type !== type || job.queueId !== String(jobId)) throw contexts.failure(404, 'Job progress unavailable');
  job.progress = progress;
  fs.writeFileSync(file('progress.json', job), JSON.stringify({ jobId: String(jobId), jobType: type, progress,
    logs: job.logs, spatialUnitIntegration: job.integration }), { mode: 0o600 });
};
exports.readJobProgress = function(jobId, type, job) {
  if (!job || job.type !== type || job.queueId !== String(jobId)) throw contexts.failure(404, 'Job progress unavailable');
  return JSON.parse(readFile('progress.json', job));
};
function log(type, level, message) {
  const job = contexts.state();
  if (!job || job.type !== type) return;
  // Never serialize an Axios error/config or a caller-supplied authorization value.
  const text = typeof message === 'string' ? message : 'Processing message';
  job.logs.push({ message: text.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 2000), type: level });
  // shortcut: Keep the latest 1000 messages of at most 2000 characters per job.
  // Add a separately authorized archive if longer audit retention becomes required.
  if (job.logs.length > 1000) job.logs.shift();
}
exports.clearLogs_defaultComputation = () => { const job = contexts.state(); if (job?.type === 'defaultComputation') job.logs = []; };
exports.clearLogs_customComputation = () => { const job = contexts.state(); if (job?.type === 'customizedComputation') job.logs = []; };
exports.addInfoLog_defaultComputation = message => log('defaultComputation', 'INFO', message);
exports.addErrorLog_defaultComputation = message => log('defaultComputation', 'ERROR', message);
exports.addInfoLog_customComputation = message => log('customizedComputation', 'INFO', message);
exports.addErrorLog_customComputation = message => log('customizedComputation', 'ERROR', message);
exports.clearSpatialUnitIntegration = () => { const job = contexts.state(); if (job) job.integration = []; };
exports.addSuccessfulSpatialUnitIntegration = function(dates, unit, geojson) {
  contexts.state()?.integration.push({ spatialUnitId: unit.spatialUnitId, spatialUnitName: unit.spatialUnitLevel,
    numberOfIntegratedIndicatorFeatures: geojson.features.length, numberOfIntegratedTargetDates: dates.length,
    integratedTargetDates: [...dates], errorOccurred: null });
};
exports.addFailedSpatialUnitIntegration = function(unit) {
  contexts.state()?.integration.push({ spatialUnitId: unit.spatialUnitId, spatialUnitName: unit.spatialUnitLevel,
    numberOfIntegratedIndicatorFeatures: 0, numberOfIntegratedTargetDates: 0,
    integratedTargetDates: [], errorsOccurred: [{ message: 'Integration failed', code: 500 }] });
};

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const progress = require('./ProgressHelperService');
const keys = ['id', 'queueId', 'type', 'owner', 'executionType', 'inputs', 'scripts', 'createdAt',
  'complete', 'failed', 'resultFile', 'resultUrl', 'failure'];
function expired(job) {
  const holding = Number(process.env.PE_JOB_HOLD_MS || 302400000);
  return !Number.isFinite(job.createdAt) || job.createdAt > Date.now() || !Number.isFinite(holding) || holding < 1 || Date.now() - job.createdAt > holding;
}
function save(job) {
  const record = { version: 1 };
  for (const key of keys) if (job[key] !== undefined) record[key] = structuredClone(job[key]);
  const temporary = progress.file('archive.pending', job);
  fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(temporary, progress.file('archive.json', job));
}
function load(queuedJob, type) {
  const origin = queuedJob?.data?.origin;
  if (origin?.version !== 1 || !/^[0-9a-f-]{36}$/.test(origin.contextId)) throw Error('Missing origin');
  const record = JSON.parse(progress.readFile('archive.json', { id: origin.contextId }));
  if (record.version !== 1 || record.id !== origin.contextId || record.queueId !== String(queuedJob.id)
      || record.type !== type || typeof record.owner !== 'string' || !record.owner
      || record.owner !== origin.owner || !['interactive', 'technical'].includes(record.executionType)
      || record.executionType !== origin.executionType
      || !((record.complete === true && record.failed === false && queuedJob.status === 'succeeded')
        || (record.complete === false && record.failed === true && queuedJob.status === 'failed'
          && require('./JobFailureService').describe(record.failure)))
      || !Array.isArray(record.inputs) || !Array.isArray(record.scripts)
      || JSON.stringify(record.inputs) !== JSON.stringify(origin.inputs)
      || JSON.stringify(record.scripts) !== JSON.stringify(origin.scripts) || expired(record)
      || (record.complete && (type === 'customizedComputation' ? record.resultFile !== 'result.geojson' : typeof record.resultUrl !== 'string'))) throw Error('Invalid archive binding');
  return { ...record, input: {}, logs: [], integration: [], progress: 100, running: false };
}
function cleanup() {
  const root = path.resolve(process.env.PE_JOB_ROOT || 'tmp/jobs');
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue;
    try {
      const record = JSON.parse(progress.readFile('archive.json', { id: entry.name }));
      if (record.id === entry.name && expired(record)) progress.remove(record);
    } catch (_) { /* Unbound legacy files are never deleted by inference. */ }
  }
}
module.exports = { save, load, expired, cleanup };

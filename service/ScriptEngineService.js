'use strict';
const Queue = require('bee-queue');
const fs = require('node:fs');
const contexts = require('./ExecutionContextService');
const execution = require('./ScriptExecutionHelperService');
const progress = require('./ProgressHelperService');
const queues = {};
const fields = {
  defaultComputation: ['scriptId', 'targetIndicatorId', 'targetDates', 'baseIndicatorIds', 'georesourceIds', 'defaultProcessProperties', 'useAggregationForHigherSpatialUnits'],
  customizedComputation: ['scriptId', 'targetDate', 'targetSpatialUnitId', 'baseIndicatorIds', 'georesourceIds', 'customProcessProperties']
};
function inputOnly(input, type) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw contexts.failure(400, 'Invalid computation input');
  const selected = {};
  for (const key of fields[type]) if (Object.hasOwn(input, key)) selected[key] = structuredClone(input[key]);
  return selected;
}
for (const type of Object.keys(fields)) {
  const queue = queues[type] = new Queue(type === 'defaultComputation' ? 'defaultComputation' : 'customizedComputation', {
    redis: { host: process.env.REDIS_HOST, port: process.env.REDIS_PORT }, isWorker: true
  });
  queue.process(async job => {
    try {
      return await contexts.run(job, type, async (principal, source) => {
        progress.persistJobProgress(job.id, type, 5);
        let result;
        if (type === 'defaultComputation') {
          const p = source.input;
          result = await execution.executeDefaultComputation(job, p.scriptId, p.targetIndicatorId, p.targetDates,
            p.baseIndicatorIds, p.georesourceIds, p.defaultProcessProperties, p.useAggregationForHigherSpatialUnits, principal);
          source.resultUrl = result;
        } else {
          const p = source.input;
          const geojson = await execution.executeCustomizedComputation(job, p.scriptId, p.targetDate,
            p.baseIndicatorIds, p.georesourceIds, p.targetSpatialUnitId, p.customProcessProperties, principal);
          const bytes = Buffer.from(JSON.stringify(geojson)).toString('base64');
          contexts.phase('result-storage');
          fs.writeFileSync(progress.file('result.geojson', source), bytes, { mode: 0o600 });
          source.resultFile = 'result.geojson';
          result = 'result.geojson';
        }
        // Queue metadata is non-secret provenance; result paths and bearer stay outside Redis.
        contexts.phase('queue-finalization');
        job.data.origin.inputs = structuredClone(source.inputs);
        job.data.origin.scripts = structuredClone(source.scripts);
        // Bee-Queue _finishJob serializes this data with the original ID. save()
        // would call addJob again and replace an existing job ID with null.
        progress.persistJobProgress(job.id, type, 100);
        return type === 'defaultComputation' ? result : 'completed';
      });
    } catch (_) {
      throw new Error('Processing failed');
    }
  });
}
async function post(input, type, requester) {
  contexts.requirePrincipal(requester);
  const selected = inputOnly(input, type);
  const data = contexts.create(selected, type, requester);
  try { const job = await queues[type].createJob(data).save(); contexts.origin(job, type); return job.id; }
  catch (_) { contexts.discard(data.origin.contextId); throw contexts.failure(500, 'Unable to enqueue job'); }
}
async function dto(job, type, source, result) {
  const response = { jobId: String(job.id), status: job.status, progress: source.progress,
    logs: structuredClone(source.logs), jobData: structuredClone(source.input) };
  try {
    const stored = progress.readJobProgress(job.id, type, source);
    response.progress = stored.progress; response.logs = stored.logs;
    if (type === 'defaultComputation') response.spatialUnitIntegrationSummary = [...stored.spatialUnitIntegration]
      .sort((a, b) => a.numberOfIntegratedIndicatorFeatures - b.numberOfIntegratedIndicatorFeatures);
  } catch (error) {
    if (error.code !== 'ENOENT') throw contexts.failure(404, 'Job progress unavailable');
  }
  if (result && source.complete) {
    if (type === 'customizedComputation' && source.resultFile) response.result_geoJSON_base64 = progress.readFile('result.geojson', source);
    if (type === 'defaultComputation' && source.resultUrl) response.result_urls = source.resultUrl;
  }
  if (source.failed) {
    const diagnostic = require('./JobFailureService').describe(source.failure);
    response.error = diagnostic ? diagnostic.phase + ' / ' + diagnostic.category + '. ' + diagnostic.message : 'Processing failed';
  }
  return response;
}
async function get(id, type, requester) {
  contexts.requirePrincipal(requester);
  let job;
  try { job = await queues[type].getJob(String(id)); } catch (_) { throw contexts.failure(404, 'Job unavailable'); }
  const source = await contexts.authorize(job, type, requester);
  return dto(job, type, source, true);
}
async function authorizedJobs(type, requester) {
  contexts.requirePrincipal(requester);
  const all = [];
  for (const status of ['succeeded', 'failed', 'waiting', 'delayed', 'active']) {
    const options = status === 'succeeded' || status === 'failed' ? { size: 1000 } : { start: 0, end: 1000 };
    for (const job of await queues[type].getJobs(status, options)) {
      try { all.push({ job, source: await contexts.authorize(job, type, requester) }); } catch (_) { /* private/legacy jobs stay closed */ }
    }
  }
  return all.sort((a, b) => Number(a.job.id) - Number(b.job.id));
}
async function list(type, requester) {
  const visible = await authorizedJobs(type, requester);
  return Promise.all(visible.map(({ job, source }) => dto(job, type, source, false)));
}
async function health(type, requester) {
  const visible = await authorizedJobs(type, requester);
  const count = status => visible.filter(({ job }) => job.status === status).length;
  return { queueStatus: queues[type].isRunning() ? 'READY' : 'NOT READY', newestJobId: visible.at(-1)?.job.id || null,
    waitingJobs: count('waiting'), activeJobs: count('active'), delayedJobs: count('delayed'),
    succeededJobs: count('succeeded'), failedJobs: count('failed') };
}
exports.postDefaultIndicatorComputation = (input, requester) => post(input, 'defaultComputation', requester);
exports.postCustomizableIndicatorComputation = (input, requester) => post(input, 'customizedComputation', requester);
exports.getDefaultIndicatorComputation = (id, requester) => get(id, 'defaultComputation', requester);
exports.getCustomizableIndicatorComputation = (id, requester) => get(id, 'customizedComputation', requester);
exports.getDefaultIndicatorComputationJobOverview = requester => list('defaultComputation', requester);
exports.getCustomizableIndicatorComputationJobOverview = requester => list('customizedComputation', requester);
exports.getDefaultIndicatorComputationHealth = requester => health('defaultComputation', requester);
exports.getCustomizableIndicatorComputationHealth = requester => health('customizedComputation', requester);

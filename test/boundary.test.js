'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
process.env.KOMMONITOR_ADMIN_ROLENAME = 'configured-service-role';
process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET = 'http://controlled-dm';
process.env.KOMMONITOR_DATA_MANAGEMENT_URL_CRUD = 'http://controlled-dm';
process.env.FEATURE_ID_PROPERTY_NAME = 'ID';
process.env.FEATURE_NAME_PROPERTY_NAME = 'NAME';
process.env.MAX_NUMBER_OF_TARGET_DATES_PER_PUT_REQUEST = '100';
process.env.DISABLE_LOGS = 'true';
fs.mkdirSync('tmp', { recursive: true });

const queues = new Map();
class QueueDouble {
  constructor(name) { this.name = name; this.jobs = new Map(); queues.set(name, this); }
  on() {} process(fn) { this.worker = fn; }
  isRunning() { return true; }
  createJob(data) {
    const queue = this;
    return { id: String(this.jobs.size + 1), status: 'waiting', data: JSON.parse(JSON.stringify(data)),
      async save() { queue.jobs.set(this.id, this); return this; } };
  }
  async getJob(id) { const job = this.jobs.get(String(id)); if (!job) throw Error('missing'); return job; }
  async getJobs(status) { return [...this.jobs.values()].filter(job => job.status === status); }
  async checkHealth() { return { newestJob: String(this.jobs.size), waiting: this.jobs.size, active: 0, delayed: 0, succeeded: 0, failed: 0 }; }
}
const originalLoad = Module._load;
Module._load = function(name, ...args) {
  if (name === 'bee-queue') return QueueDouble;
  if (name === 'cron-file-cleaner') return { FileCleaner: class {} };
  return originalLoad.call(this, name, ...args);
};
const helper = require('kommonitor-keycloak-helper');
helper.initKeycloakHelper = () => {};
helper.requestAccessToken = async () => ({ headers: { Authorization: 'Bearer technical-comparison' } });
helper.introspectToken = async token => ({ active: true, sub: token === 'person-b' ? 'B' : 'A', exp: Math.floor(Date.now() / 1000) + 300,
  realm_access: { roles: ['configured-service-role'] } });
const fetcher = require('../service/KomMonitorDataFetcherService');
const persister = require('../service/KomMonitorIndicatorPersistanceService');
const engine = require('../service/ScriptEngineService');
Module._load = originalLoad;
const contexts = fs.existsSync('service/ExecutionContextService.js') ? require('../service/ExecutionContextService') : null;
const principal = async token => contexts ? contexts.authenticate('Bearer ' + token) : { sub: token === 'person-b' ? 'B' : 'A', bearer: 'Bearer ' + token };
const axios = require('axios');
const calls = [];
const collection = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { ID: 'area-a', DATE_2026_01_01: 100, 'DATE_2026-01-01': 100 }, geometry: { type: 'Point', coordinates: [0, 0] } }] };
axios.get = async (url, config) => { calls.push({ method: 'GET', url, config }); return { status: 200, data: JSON.parse(JSON.stringify(collection)) }; };
axios.put = async (url, data, config) => { calls.push({ method: 'PUT', url, config, data }); return { status: 200, data: {} }; };
const base = 'http://controlled-dm';
const date = '2026-01-01';
const reads = [
  ['script', p => fetcher.fetchScriptCodeById(base, 'script', p)],
  ['spatial geometry', p => fetcher.fetchSpatialUnitById(base, 'space', date, p)],
  ['spatial metadata', p => fetcher.fetchSpatialUnitsMetadata(base, date, p)],
  ['georesource geometry', p => fetcher.fetchGeoresourceById(base, 'geo', date, p)],
  ['georesource metadata', p => fetcher.fetchGeoresourceMetadataById(base, 'geo', p)],
  ['indicator geometry and values', p => fetcher.fetchIndicatorById(base, 'indicator', date, 'space', p)],
  ['indicator metadata', p => fetcher.fetchIndicatorMetadataById(base, 'indicator', p)]
];
for (const [name, read] of reads) test(name + ' uses the authenticated personal bearer', async () => {
  calls.length = 0;
  await read(await principal('person-a'));
  assert.equal(calls[0].config.headers.Authorization, 'Bearer person-a');
});
test('PUT uses the same personal bearer', async () => {
  calls.length = 0;
  const metadata = { indicatorId: 'target', indicatorName: 'target', applicableSpatialUnits: [{ spatialUnitId: 'space', spatialUnitName: 'local', permissions: [], isPublic: false, ownerId: 'owner' }] };
  await persister.putIndicatorById(base, metadata, [date], { spatialUnitId: 'space', spatialUnitLevel: 'local' }, structuredClone(collection), await principal('person-a'));
  assert.equal(calls[0].config.headers.Authorization, 'Bearer person-a');
});
const defaultInput = { scriptId: 'script', targetIndicatorId: 'target', targetDates: [date], baseIndicatorIds: ['indicator'], georesourceIds: [], defaultProcessProperties: [], useAggregationForHigherSpatialUnits: false };
const customInput = { scriptId: 'script', targetDate: date, targetSpatialUnitId: 'space', baseIndicatorIds: ['indicator'], georesourceIds: [], customProcessProperties: [] };
for (const [name, input, post, list, get] of [
  ['default', defaultInput, engine.postDefaultIndicatorComputation, engine.getDefaultIndicatorComputationJobOverview, engine.getDefaultIndicatorComputation],
  ['custom', customInput, engine.postCustomizableIndicatorComputation, engine.getCustomizableIndicatorComputationJobOverview, engine.getCustomizableIndicatorComputation]
]) {
  test(name + ' list excludes another owner', async () => {
    await post(input, await principal('person-a'));
    assert.deepEqual(await list(await principal('person-b')), []);
  });
  test(name + ' status excludes another owner', async () => {
    const id = await post(input, await principal('person-a'));
    await assert.rejects(() => get(id, awaitPrincipalB), error => error.status === 404);
  });
}
// A separately authenticated requester is retained only for these direct service tests.
let awaitPrincipalB;
test.before(async () => { awaitPrincipalB = await principal('person-b'); });
test('missing context cannot enqueue a private job', async () => {
  await assert.rejects(() => engine.postDefaultIndicatorComputation(defaultInput), error => error.status === 401);
});

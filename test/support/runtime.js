'use strict';
const fs = require('node:fs');
const Module = require('node:module');
const http = require('node:http');
const { createHash } = require('node:crypto');
process.env.KOMMONITOR_ADMIN_ROLENAME = 'configured-service-role';
process.env.PE_TECHNICAL_SUBJECTS = 'technical-subject';
process.env.FEATURE_ID_PROPERTY_NAME = 'ID';
process.env.FEATURE_NAME_PROPERTY_NAME = 'NAME';
process.env.MAX_NUMBER_OF_TARGET_DATES_PER_PUT_REQUEST = '1';
process.env.DISABLE_LOGS = 'true';
process.env.KEYCLOAK_CLIENT_SECRET = 'controlled-parent-only-secret';
process.env.KEYCLOAK_ADMIN_RIGHTS_USER_PASSWORD = 'controlled-parent-only-password';
const queues = new Map();
class QueueDouble {
  constructor(name) { this.name = name; this.jobs = new Map(); this.persisted = new Map(); this.next = 0; this.serialized = []; queues.set(name, this); }
  on() {} process(worker) { this.worker = worker; }
  isRunning() { return true; }
  createJob(data) {
    return this.hydrate(String(++this.next), { status: 'waiting', data: structuredClone(data) });
  }
  hydrate(id, record) {
    const queue = this;
    return { id, ...structuredClone(record), async save() {
      // Bee-Queue addJob.lua does not update an existing record. _save assigns nil to id.
      if (queue.persisted.has(this.id)) { this.id = null; return this; }
      queue.serialized.push(JSON.stringify(this.data)); queue.jobs.set(this.id, this);
      queue.persisted.set(this.id, { status: this.status, data: structuredClone(this.data) }); return this;
    } };
  }
  reload() { this.jobs = new Map([...this.persisted].map(([id, record]) => [id, this.hydrate(id, record)])); }
  async getJob(id) { const job = this.jobs.get(String(id)); if (!job) throw Error('missing'); return job; }
  async getJobs(status) { return [...this.jobs.values()].filter(job => job.status === status); }
  async run(id) {
    const job = await this.getJob(id); job.status = 'active';
    try { const result = await this.worker(job); job.status = 'succeeded'; this.serialized.push(JSON.stringify(result)); return result; }
    catch (error) { job.status = 'failed'; throw error; }
    finally { this.persisted.set(String(job.id), { status: job.status, data: structuredClone(job.data) }); }
  }
}
const load = Module._load;
Module._load = function(name, ...args) { return name === 'bee-queue' ? QueueDouble : load.call(this, name, ...args); };
const helper = require('kommonitor-keycloak-helper');
helper.initKeycloakHelper = () => {};
const tokens = new Map();
helper.introspectToken = async token => structuredClone(tokens.get(token) || { active: false });
helper.requestAccessToken = async () => { throw Error('Forbidden technical fallback'); };
const engine = require('../../service/ScriptEngineService');
Module._load = load;
const contexts = require('../../service/ExecutionContextService');
const date = '2026-01-01';
const feature = (id, value) => ({ type: 'Feature', properties: { ID: id, NAME: id, ['DATE_' + date]: value },
  geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] } });
const fc = features => ({ type: 'FeatureCollection', features });
const standardScript = `const km = require('kmhelper');
exports.computeIndicator = async function(date, units, indicators) {
  km.log('controlled-private-job-log-'+(units.features[0]?.properties.ID || 'empty'));
  await new Promise(resolve => setTimeout(resolve, 20));
  const values = indicators.get('base');
  return {type:'FeatureCollection', features:units.features.map(unit => {
    const result=structuredClone(unit); const source=values.features.find(f=>f.properties.ID===unit.properties.ID);
    return km.setIndicatorValue(result,date,source ? km.getIndicatorValue(source,date) : 0);
  })};
};
exports.aggregateIndicator = function(date, units, lower) {
  const sum=lower.features.reduce((n,f)=>n+km.getIndicatorValue(f,date),0);
  return {type:'FeatureCollection', features:units.features.map(unit=>km.setIndicatorValue(structuredClone(unit),date,sum))};
};`;
const customScript = standardScript.replace('source ? km.getIndicatorValue(source,date) : 0', 'source ? 2*km.getIndicatorValue(source,date) : 0');
const dynamicScript = `const dm=require('../service/KomMonitorDataFetcherService'); const axios=require('axios');
exports.computeIndicator=async function(date, units, indicators) {
  const base=process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET;
  const one=await dm.fetchIndicatorById(base,'extra',date,'low');
  const two=(await axios.get(base+'/indicators/extra/low/2026/1/1')).data;
  return {type:'FeatureCollection',features:units.features.map(unit=>{
    const result=structuredClone(unit); result.properties['DATE_'+date]=indicators.get('base').features[0].properties['DATE_'+date]+one.features[0].properties['DATE_'+date]+two.features[0].properties['DATE_'+date]; return result;
  })};
};`;
const environmentScript = `exports.computeIndicator=async function(date,units){
const result=structuredClone(units); result.features[0].properties.secretVisible=Object.keys(process.env).some(k=>/SECRET|PASSWORD|TOKEN|KEYCLOAK/.test(k)); return result; };`;
const scripts = { standard: standardScript, custom: customScript, dynamic: dynamicScript, environment: environmentScript };
process.env.PE_ALLOWED_SCRIPT_DIGESTS = JSON.stringify(Object.fromEntries(Object.entries(scripts).map(([id, code]) => [id, createHash('sha256').update(code).digest('hex')])));

async function fixture(options = {}) {
  for (const queue of queues.values()) { queue.jobs.clear(); queue.persisted.clear(); queue.serialized = []; }
  for (const [token, sub] of [['token-a', 'A'], ['token-a-fresh', 'A'], ['token-b', 'B'], ['technical-token', 'technical-subject']]) {
    tokens.set(token, { active: true, sub, exp: Math.floor(Date.now() / 1000) + 600, realm_access: { roles: ['configured-service-role'] } });
  }
  const grants = { A: ['a'], B: ['b'], 'technical-subject': ['a', 'b', 'secret'] };
  const values = { a: 10, b: 20, secret: 900 };
  const calls = [];
  const puts = [];
  const denied = new Set();
  const missingDates = new Set();
  const generations = new Map();
  const manifests = new Map();
  let producerRequests = 0;
  const server = http.createServer(async (req, res) => {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    const info = tokens.get(token);
    calls.push({ method: req.method, path: req.url, token });
    if (options.privateResult && req.url === '/realms/synthetic/protocol/openid-connect/token/introspect') {
      let bytes = ''; for await (const chunk of req) bytes += chunk;
      const form = new URLSearchParams(bytes);
      if (form.get('client_id') !== 'kommonitor-private-result-pe' || form.get('client_secret') !== 'synthetic-own-producer-secret') {
        res.writeHead(401); res.end('{}'); return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(tokens.get(form.get('token')) || { active: false })); return;
    }
    if (options.privateResult && req.url === '/realms/synthetic/protocol/openid-connect/token') {
      producerRequests++;
      let bytes = ''; for await (const chunk of req) bytes += chunk;
      const form = new URLSearchParams(bytes);
      if (options.redirectProducer) { res.writeHead(302, { Location: '/forbidden-redirect' }); res.end(); return; }
      if (form.get('client_id') !== 'kommonitor-private-result-pe' || form.get('client_secret') !== 'synthetic-own-producer-secret'
          || form.get('grant_type') !== 'client_credentials' || req.headers.authorization) {
        res.writeHead(401); res.end('{}'); return;
      }
      const info = { active: true, sub: 'synthetic-producer-sub', exp: Math.floor(Date.now() / 1000) + 60,
        iss: options.producerIssuer || base + '/realms/synthetic', aud: ['synthetic-dm'], azp: 'kommonitor-private-result-pe',
        resource_access: { 'synthetic-dm': { roles: ['private-result-producer'] } } };
      options.mutateProducerInfo?.(info);
      tokens.set('synthetic-parent-producer-token', info);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'synthetic-parent-producer-token', token_type: 'Bearer', expires_in: 60 })); return;
    }
    if (!info?.active || info.exp * 1000 <= Date.now() || denied.has(req.url)) { res.writeHead(403); res.end('{}'); return; }
    const ids = grants[info.sub] || [];
    let body;
    if (req.method === 'PUT') {
      let bytes = ''; for await (const chunk of req) bytes += chunk;
      const data = JSON.parse(bytes);
      const headers = { ...req.headers };
      const error = options.checkPut?.({ body: data, headers, subject: info.sub, generations, manifests });
      if (error) { res.writeHead(error); res.end('{}'); return; }
      puts.push({ subject: info.sub, body: data, path: req.url, headers }); body = {};
      if (options.privateResult && data.privateResult) {
        const origin = data.privateResult;
        generations.set(origin.targetSpatialUnitId, (generations.get(origin.targetSpatialUnitId) || 0) + 1);
        const times = manifests.get(origin.targetSpatialUnitId) || new Map();
        for (const time of origin.targetTimes) times.set(time.timestamp, time.sources);
        manifests.set(origin.targetSpatialUnitId, times);
      }
    } else if (req.url.startsWith('/process-scripts/')) body = scripts[decodeURIComponent(req.url.split('/')[2])] || 'exports.computeIndicator=()=>{throw Error("unbound")};';
    else if (req.url === '/spatial-units') body = [
      { spatialUnitId: 'high', spatialUnitLevel: 'high', hierarchies: [{ hierarchyId: 'H', hierarchyLevel: 1, nextUpperSpatialUnitId: null, nextLowerSpatialUnitId: 'low' }] },
      { spatialUnitId: 'low', spatialUnitLevel: 'low', hierarchies: [{ hierarchyId: 'H', hierarchyLevel: 2, nextUpperSpatialUnitId: 'high', nextLowerSpatialUnitId: null }] }
    ];
    else if (req.url === '/indicators/target') body = { indicatorId: 'target', indicatorName: 'target', lowestSpatialUnitForComputation: 'low',
      isPublic: !options.privateResult, ownerId: 'owner', permissions: ['bounded-readers'],
      applicableSpatialUnits: options.privateResult ? [...generations].map(([id, generation]) => ({ spatialUnitId: id, spatialUnitName: id, isPublic: false, ownerId: 'owner', permissions: ['bounded-readers'], privateResultGeneration: options.badAcknowledgement ? generation + 1 : generation, privateResultState: 'ACTIVE' }))
      : ['low', 'high'].map(id => ({ spatialUnitId: id, spatialUnitName: id, isPublic: true, ownerId: 'owner', permissions: ['bounded-readers'] })) };
    else if (/^\/indicators\/[^/]+$/.test(req.url)) body = { indicatorId: req.url.split('/')[2], indicatorName: req.url.split('/')[2],
      applicableSpatialUnits: ['low','high'].map(spatialUnitId => ({ spatialUnitId, ...(options.derivedSource ? { privateResultGeneration: 3, privateResultState: 'ACTIVE' } : {}) })),
      regionalReferenceValues: options.regionalMetadata ? [{ referenceValue: 900 }] : [] };
    else if (/^\/georesources\/[^/]+$/.test(req.url)) body = { georesourceId: req.url.split('/')[2], datasetName: 'poi' };
    else if (req.url.startsWith('/indicators/extra/')) body = fc(ids.map(id => feature(id, 3)));
    else if (req.url.includes('/high/')) body = fc([feature('K', ids.reduce((sum, id) => sum + values[id], 0))]);
    else body = fc(ids.map(id => feature(id, values[id])));
    const stamp = req.url.match(/\/(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\?|$)/);
    if (stamp && body.features) {
      const requestedDate = `${stamp[1]}-${stamp[2].padStart(2, '0')}-${stamp[3].padStart(2, '0')}`;
      for (const feature of body.features) {
        feature.properties['DATE_' + requestedDate] = feature.properties['DATE_' + date];
        if (missingDates.has(req.url)) delete feature.properties['DATE_' + requestedDate];
      }
    }
    const responseHeaders = { 'Content-Type': 'application/json' };
    const concrete = req.url.match(/^\/indicators\/([^/]+)\/([^/]+)\//);
    if (options.privateResult && concrete && !options.omitJoinHeader) responseHeaders['X-Kommonitor-Indicator-Join-Id'] = 'actual-' + concrete[1] + '-' + concrete[2];
    if (options.privateResult && concrete && options.derivedSource && !options.omitOriginHeaders) {
      responseHeaders['X-Kommonitor-Private-Result-Generation'] = '3';
      responseHeaders['X-Kommonitor-Private-Result-Revision'] = '00000000-0000-4000-8000-000000000003';
    }
    options.mutateBody?.(body, req.url);
    options.mutateHeaders?.(responseHeaders, req.url);
    res.writeHead(req.method === 'PUT' ? (options.putStatus || 200) : 200, responseHeaders); res.end(JSON.stringify(options.wrapResponse ? options.wrapResponse(body) : body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  process.env.KOMMONITOR_DATA_MANAGEMENT_URL = base;
  process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET = base;
  process.env.KOMMONITOR_DATA_MANAGEMENT_URL_CRUD = base;
  return { base, grants, values, calls, puts, denied, missingDates, tokens, scripts, contexts, engine, queues, date, generations, manifests,
    producerRequests: () => producerRequests,
    principal: token => contexts.authenticate('Bearer ' + token),
    defaultInput: { scriptId: 'standard', targetIndicatorId: 'target', targetDates: [date], baseIndicatorIds: ['base'], georesourceIds: ['poi'], defaultProcessProperties: [], useAggregationForHigherSpatialUnits: false },
    customInput: { scriptId: 'custom', targetDate: date, targetSpatialUnitId: 'low', baseIndicatorIds: ['base'], georesourceIds: ['poi'], customProcessProperties: [] },
    async close() { await new Promise(resolve => server.close(resolve)); }
  };
}
module.exports = { fixture, queues, contexts, engine, scripts };

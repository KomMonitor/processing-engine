'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { fixture } = require('./support/runtime');
const execution = require('../service/ScriptExecutionHelperService');
const persist = require('../service/KomMonitorIndicatorPersistanceService');
const recovery = require('../service/PrivateResultRecoveryService');
const fetcher = require('../service/KomMonitorDataFetcherService');
const wire = require('./private-result-wire-v1.json');
const schemas = require('./private-result-schemas-v1.json');
const sha = value => createHash('sha256').update(value).digest('hex');

// Test oracle for the unchanged shared OpenAPI schemas, not a product validator.
function valid(value, schema) {
  if (schema.$ref) return valid(value, schemas[schema.$ref.split('/').at(-1)]);
  if (value === null && schema.nullable) return !schema.enum || schema.enum.includes(null);
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.anyOf && !schema.anyOf.some(s => valid(value, s))) return false;
  if (schema.allOf && !schema.allOf.every(s => valid(value, s))) return false;
  if (schema.not && valid(value, schema.not)) return false;
  const type = schema.type;
  if (type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) return false;
  if (type === 'array' && !Array.isArray(value)) return false;
  if (type === 'string' && typeof value !== 'string') return false;
  if (type === 'integer' && !Number.isInteger(value)) return false;
  if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return false;
  if (type === 'boolean' && typeof value !== 'boolean') return false;
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) return false;
  if (typeof value === 'string') {
    if (value.length < (schema.minLength || 0) || value.length > (schema.maxLength || Infinity)) return false;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return false;
    if (schema.format === 'uuid' && !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) return false;
    if (schema.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems || 0) || value.length > (schema.maxItems ?? Infinity)) return false;
    if (schema.items && !value.every(v => valid(v, schema.items))) return false;
    if (schema.uniqueItems && new Set(value.map(v => JSON.stringify(v))).size !== value.length) return false;
  } else if (value && typeof value === 'object') {
    if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
    if (schema.additionalProperties === false && Object.keys(value).some(key => !schema.properties?.[key])) return false;
    if (schema.properties && !Object.entries(schema.properties).every(([key, s]) => !Object.hasOwn(value, key) || valid(value[key], s))) return false;
  }
  return true;
}
let f, options, directory;
const producerKeys = ['PE_PRIVATE_RESULT_TARGETS','PRIVATE_RESULT_PRODUCER_CLIENT_ID','PRIVATE_RESULT_PRODUCER_SECRET_FILE',
  'PRIVATE_RESULT_PRODUCER_SUBJECT','PRIVATE_RESULT_PRODUCER_AUDIENCE','PRIVATE_RESULT_PRODUCER_ISSUER','KEYCLOAK_AUTH_SERVER_URL','KEYCLOAK_REALM',
  'ENCRYPTION_ENABLED','ENCRYPTION_PASSWORD','ENCRYPTION_IV_LENGTH_BYTE'];
const originalScripts = require('./support/runtime').scripts;
const originalScriptIds = Object.keys(originalScripts);
const bind = (scriptId = 'standard') => {
  process.env.PE_PRIVATE_RESULT_TARGETS = JSON.stringify(['low', 'high'].map(spatialUnitId => ({ indicatorId: 'target', spatialUnitId,
    scriptId, sha256: sha(f.scripts[scriptId]) })));
};
function oracle({ body, headers, subject, generations }) {
  const p = body.privateResult;
  if (!p || !valid(p, schemas.PrivateResultWriteInput)) return 400;
  if (headers['x-kommonitor-producer-authorization'] !== 'Bearer synthetic-parent-producer-token') return 401;
  if (p.actorSubject !== subject || p.producerId !== 'kommonitor-private-result-pe') return 403;
  if (!['low','high'].includes(p.targetSpatialUnitId) || body.applicableSpatialUnit !== p.targetSpatialUnitId
      || p.outputDigest !== persist.outputDigest('target', p.targetSpatialUnitId, body)) return 400;
  if (body.isPublic !== false || body.ownerId !== 'owner' || JSON.stringify(body.permissions) !== '["bounded-readers"]') return 409;
  if (p.expectedGeneration !== (generations.get(p.targetSpatialUnitId) || 0)) return 409;
  if (p.codeBindings.some(c => !Object.values(f.scripts).some(code => sha(code) === c.sha256))) return 403;
  return 0;
}
async function standard(input = {}, token = 'token-a') {
  const id = await f.engine.postDefaultIndicatorComputation({ ...f.defaultInput, ...input }, await f.principal(token));
  await f.queues.get('defaultComputation').run(id);
  return id;
}
test.beforeEach(async () => {
  options = { privateResult: true, checkPut: oracle };
  f = await fixture(options);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'private-result-'));
  const file = path.join(directory, 'producer.secret');
  fs.writeFileSync(file, 'synthetic-own-producer-secret', { mode: 0o600 });
  Object.assign(process.env, { PRIVATE_RESULT_PRODUCER_CLIENT_ID: 'kommonitor-private-result-pe',
    PRIVATE_RESULT_PRODUCER_SECRET_FILE: file, PRIVATE_RESULT_PRODUCER_SUBJECT: 'synthetic-producer-sub',
    PRIVATE_RESULT_PRODUCER_AUDIENCE: 'synthetic-dm', PRIVATE_RESULT_PRODUCER_ISSUER: f.base + '/realms/synthetic',
    KEYCLOAK_AUTH_SERVER_URL: f.base, KEYCLOAK_REALM: 'synthetic' });
  bind();
});
test.afterEach(async () => {
  for (const key of producerKeys) delete process.env[key];
  await f.close();
  fs.rmSync(directory, { recursive: true });
  for (const key of Object.keys(f.scripts)) if (!originalScriptIds.includes(key)) delete f.scripts[key];
  process.env.PE_ALLOWED_SCRIPT_DIGESTS = JSON.stringify(Object.fromEntries(Object.entries(f.scripts).map(([id, code]) => [id,sha(code)])));
});
function addScript(code) {
  f.scripts.probe = code;
  process.env.PE_ALLOWED_SCRIPT_DIGESTS = JSON.stringify(Object.fromEntries(Object.entries(f.scripts).map(([id, code]) => [id,sha(code)])));
  bind('probe');
}

const coronaParameters = [
  { name: 'GEORESOURCE_ID', value: 'covid' }, { name: 'GEORESOURCE_START_DATE', value: 'onset' },
  { name: 'AGE_PROPERTY_NAME', value: 'age' }, { name: 'AGE_RANGE', value: '20-40' }
];
function coronaData(body, url) {
  if (url !== '/georesources/covid/allFeatures') return;
  body.features = [
    ['early', '2025-12-01', 25], ['older', '2025-12-02', 60], ['future', '2027-01-01', 30]
  ].map(([id, onset, age]) => ({ type: 'Feature', id: 'record-' + id,
    properties: { ID: id, onset, age, validStartDate: null, validEndDate: null },
    geometry: { type: 'Point', coordinates: [0.5, 0.5] } }));
}
function useCorona(file = 'kommonitor-node-module_Anzahl-kumuliert.js') {
  addScript(fs.readFileSync(path.join(__dirname, '../resources/example-scripts/corona', file), 'utf8'));
  options.mutateBody = coronaData;
}
async function corona() {
  return standard({ scriptId: 'probe', baseIndicatorIds: [], georesourceIds: [], defaultProcessProperties: coronaParameters });
}

for (const [file, expected] of [['kommonitor-node-module_Anzahl-kumuliert.js', 2],
  ['kommonitor-node-module_Anzahl-kumuliert_Alterskohorten.js', 1]]) {
  test('maintainer compatibility executes unchanged corona ' + file, async () => {
    useCorona(file);
    const id = await corona();
    assert.equal(f.puts.length, 2);
    for (const put of f.puts) {
      assert.equal(put.body.indicatorValues[0].valueMapping[0].indicatorValue, expected);
      const sources = put.body.privateResult.targetTimes[0].sources;
      const source = sources.find(s => s.resourceId === 'covid' && s.selector.type === 'FEATURE_COLLECTION');
      assert.equal(source.readMode, 'UNDATED'); assert.equal(source.date, null);
      assert.deepEqual(source.usedRecords.map(r => r.recordId), ['record-early', 'record-older', 'record-future']);
      assert.ok(source.usedRecords.every(r => r.geometryDate === null && r.validStartDate === null
        && r.validEndDate === null && r.valueTimes.length === 0));
    }
    await f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh'));
    assert.ok(f.calls.filter(c => c.path === '/georesources/covid/allFeatures').every(c => ['token-a','token-a-fresh'].includes(c.token)));
  });
}

test('maintainer compatibility executes unchanged RNK with unused fs import', async () => {
  addScript(fs.readFileSync(path.join(__dirname, '../resources/example-scripts/kommonitor-node-module_Versiegelungsgrad-nach-RNK.js'), 'utf8'));
  const rnk = '619de1fd-c706-42d4-99db-f9b9972e110f';
  options.mutateBody = (body, url) => {
    if (url.startsWith('/georesources/' + rnk + '/')) for (const feature of body.features) {
      feature.properties.code = 10;
      feature.geometry.coordinates = [[[-0.1, -0.1], [0.5, -0.1], [0.5, 1.1], [-0.1, 1.1], [-0.1, -0.1]]];
    }
  };
  await standard({ scriptId: 'probe', baseIndicatorIds: [], georesourceIds: [rnk] });
  assert.equal(f.puts.length, 2);
  assert.ok(f.puts.every(p => Math.abs(p.body.indicatorValues[0].valueMapping[0].indicatorValue - 30) < 1e-9));
  assert.ok(f.puts.every(p => p.body.privateResult.codeBindings[0].sha256 === sha(f.scripts.probe)));
});

for (const change of ['permission', 'feature', 'record', 'lifetime']) test('allFeatures retrieval revalidates ' + change, async () => {
  useCorona(); const id = await corona();
  if (change === 'permission') f.denied.add('/georesources/covid/allFeatures');
  else options.mutateBody = (body, url) => {
    coronaData(body, url);
    if (url !== '/georesources/covid/allFeatures') return;
    if (change === 'feature') body.features.shift();
    if (change === 'record') body.features[0].id = 'replacement';
    if (change === 'lifetime') body.features[0].properties.validEndDate = '2025-12-31';
  };
  await assert.rejects(async () => f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh')), e => e.status === 404);
});

test('allFeatures denied before execution cannot persist', async () => {
  useCorona(); f.denied.add('/georesources/covid/allFeatures');
  await assert.rejects(() => corona()); assert.equal(f.puts.length, 0);
});

test('allFeatures revocation before persistence prevents every PUT', async () => {
  useCorona(); let reads = 0;
  options.mutateBody = (body, url) => {
    coronaData(body, url);
    if (url === '/georesources/covid/allFeatures' && ++reads > 2) body.features.shift();
  };
  await assert.rejects(() => corona()); assert.equal(f.puts.length, 0);
});

test('allFeatures additional grants preserve used records', async () => {
  useCorona(); const id = await corona();
  options.mutateBody = (body, url) => {
    coronaData(body, url);
    if (url === '/georesources/covid/allFeatures') body.features.push({ ...structuredClone(body.features[0]), id: 'additional-record' });
  };
  await f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh'));
});

test('allFeatures retains distinct validity records sharing a feature identity', async () => {
  useCorona(); let removed = false;
  options.mutateBody = (body, url) => {
    coronaData(body, url);
    if (url !== '/georesources/covid/allFeatures' || removed) return;
    const historical = structuredClone(body.features[0]);
    historical.id = 'earlier-record'; historical.properties.validStartDate = '2020-01-01';
    historical.properties.validEndDate = '2024-12-31'; body.features.push(historical);
  };
  const id = await corona();
  const source = f.puts[0].body.privateResult.targetTimes[0].sources.find(s => s.resourceId === 'covid');
  assert.equal(source.usedRecords.filter(r => r.featureId === 'early').length, 2);
  removed = true;
  await assert.rejects(async () => f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh')), e => e.status === 404);
});

test('unused legacy fs import exposes no filesystem even when access failure is caught', async () => {
  addScript(`const fs=require('fs'); exports.computeIndicator=async function(date,units){
    try{fs.readFileSync('/free-file');}catch(e){} return units; };`);
  await assert.rejects(() => standard({ scriptId: 'probe' })); assert.equal(f.puts.length, 0);
});

test('unchanged maintainer script still needs an explicit allowed digest', async () => {
  useCorona(); process.env.PE_ALLOWED_SCRIPT_DIGESTS = '{}';
  await assert.rejects(() => corona()); assert.equal(f.puts.length, 0);
  assert.ok(!f.calls.some(c => c.path === '/georesources/covid/allFeatures'));
});

test('allFeatures cannot cross actor boundaries', async () => {
  useCorona(); const id = await corona();
  await assert.rejects(async () => f.engine.getDefaultIndicatorComputation(id, await f.principal('token-b')), e => e.status === 404);
});

for (const suffix of ['/allFeatures/export', '/allFeatures/free', '/allFeatures?unbound=true']) {
  test('allFeatures bridge rejects unbound route ' + suffix, async () => {
    addScript(`const axios=require('axios'); exports.computeIndicator=async function(date,units){
      try{await axios.get(process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET+'/georesources/covid${suffix}');}catch(e){} return units; };`);
    await assert.rejects(() => standard({ scriptId: 'probe' })); assert.equal(f.puts.length, 0);
    assert.ok(!f.calls.some(c => c.path === '/georesources/covid' + suffix));
  });
}

test('original persister must bind actual private provenance to the PUT', async () => {
  const id = await standard();
  assert.equal(f.puts.length, 2);
  for (const put of f.puts) {
    const p = put.body.privateResult;
    assert.equal(p.actorSubject, 'A'); assert.equal(p.executionType, 'PERSONAL');
    assert.equal(p.expectedGeneration, 0); assert.equal(put.body.isPublic, false);
    assert.ok(p.executionId && p.writeId && p.outputDigest);
    assert.equal(p.codeBindings[0].sha256, sha(f.scripts.standard));
    assert.ok(p.targetTimes[0].sources.some(s => s.resourceType === 'INDICATOR' && s.sourceJoinId === 'actual-base-low'));
    assert.ok(p.targetTimes[0].sources.some(s => s.selector.type === 'RESOURCE' && s.resourceType === 'INDICATOR'));
  }
  const dto = await f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh'));
  assert.ok(dto.result_urls);
  const state = f.queues.get('defaultComputation').serialized.join('\n') + JSON.stringify(dto);
  assert.ok(!/synthetic-parent-producer-token|synthetic-own-producer-secret|producer\.secret/.test(state));
  assert.ok(f.calls.filter(c => c.method === 'GET').every(c => c.token === 'token-a' || c.token === 'token-a-fresh'));
});
test('producer issuer transport split accepts the separately bound public identity', async () => {
  const issuer = 'http://public-issuer.invalid:28080/realms/synthetic';
  process.env.PRIVATE_RESULT_PRODUCER_ISSUER = issuer;
  options.producerIssuer = issuer;
  await standard({ PRIVATE_RESULT_PRODUCER_ISSUER: 'http://caller.invalid/realms/foreign', KEYCLOAK_AUTH_SERVER_URL: 'http://caller.invalid/' });
  assert.equal(f.puts.length, 2);
  assert.equal(f.producerRequests(), 2);
  assert.ok(f.calls.filter(c => c.method === 'POST').every(c => c.path.startsWith('/realms/synthetic/protocol/openid-connect/token')));
});
async function issuerClosed() {
  let status;
  const original = persist.putIndicatorById;
  persist.putIndicatorById = async (...args) => {
    try { return await original(...args); } catch (error) { status = error.status; throw error; }
  };
  try { await assert.rejects(() => standard()); } finally { persist.putIndicatorById = original; }
  assert.equal(status, 503); assert.equal(f.puts.length, 0);
}
test('producer issuer wrong identity remains closed with reachable internal transport', async () => {
  process.env.PRIVATE_RESULT_PRODUCER_ISSUER = 'http://public-issuer.invalid:28080/realms/synthetic';
  options.producerIssuer = 'http://foreign-issuer.invalid/realms/synthetic';
  await issuerClosed(); assert.equal(f.producerRequests(), 1);
  assert.ok(f.calls.some(c => c.path.endsWith('/token/introspect')));
});
test('producer issuer permits a separate HTTPS public identity and path prefix', async () => {
  const issuer = 'https://public-issuer.invalid/auth/realms/synthetic';
  process.env.PRIVATE_RESULT_PRODUCER_ISSUER = issuer; options.producerIssuer = issuer;
  await standard(); assert.equal(f.puts.length, 2);
});
test('producer issuer missing binding fails before token transport and private PUT', async () => {
  delete process.env.PRIVATE_RESULT_PRODUCER_ISSUER;
  await issuerClosed(); assert.equal(f.producerRequests(), 0);
});
for (const issuer of ['ftp://public-issuer.invalid/realms/synthetic','http://user:pass@public-issuer.invalid/realms/synthetic',
  'http://public-issuer.invalid/realms/synthetic?query=value','http://public-issuer.invalid/realms/synthetic?',
  'http://public-issuer.invalid/realms/synthetic#fragment','http://public-issuer.invalid/realms/foreign',
  'http://public-issuer.invalid/realms/synthetic/','http://public-issuer.invalid/a/../realms/synthetic',
  '/realms/synthetic',' http://public-issuer.invalid/realms/synthetic']) {
  test('producer issuer invalid configuration closes before requests: ' + issuer, async () => {
    process.env.PRIVATE_RESULT_PRODUCER_ISSUER = issuer;
    await issuerClosed(); assert.equal(f.producerRequests(), 0);
  });
}
test('producer issuer rejects an invalid transport URL before sending credentials', async () => {
  process.env.KEYCLOAK_AUTH_SERVER_URL = f.base + '/?unexpected=true';
  await issuerClosed(); assert.equal(f.producerRequests(), 0);
});
test('producer issuer rejects a realm containing path segments', async () => {
  process.env.KEYCLOAK_REALM = 'synthetic/other';
  await issuerClosed(); assert.equal(f.producerRequests(), 0);
});
test('aggregation binds real lower inputs to a separate higher output', async () => {
  f.grants.A = ['a','b'];
  await standard({ useAggregationForHigherSpatialUnits: true });
  const higher = f.puts.find(p => p.body.privateResult.targetSpatialUnitId === 'high').body;
  assert.equal(higher.indicatorValues[0].valueMapping[0].indicatorValue, 30);
  const source = higher.privateResult.targetTimes[0].sources.filter(s => s.resourceType === 'INDICATOR');
  assert.ok(source.every(s => s.spatialUnitId === 'low' && s.sourceJoinId === 'actual-base-low'));
  assert.deepEqual(source.find(s => s.selector.type === 'FEATURE_COLLECTION').usedRecords.map(r => r.featureId), ['a','b']);
});
test('both queues retain separate personal/limited-technical runs and custom has no PUT', async () => {
  const custom = await f.engine.postCustomizableIndicatorComputation({ ...f.customInput, scriptId: 'environment' }, await f.principal('token-a'));
  const normal = await f.engine.postDefaultIndicatorComputation(f.defaultInput, await f.principal('technical-token'));
  await Promise.all([f.queues.get('defaultComputation').run(normal), f.queues.get('customizedComputation').run(custom)]);
  assert.ok(f.puts.every(p => p.body.privateResult.executionType === 'TECHNICAL' && p.body.privateResult.actorSubject === 'technical-subject'));
  const dto = await f.engine.getCustomizableIndicatorComputation(custom, await f.principal('token-a'));
  assert.equal(JSON.parse(Buffer.from(dto.result_geoJSON_base64,'base64')).features[0].properties.secretVisible, false);
  const serialized = [...f.queues.values()].flatMap(q => q.serialized).join('\n') + JSON.stringify(dto);
  assert.ok(!/synthetic-parent-producer-token|synthetic-own-producer-secret|producer\.secret/.test(serialized));
});
test('actual records, lifespans, geometry reference and all returned value times are captured', async () => {
  options.mutateBody = (body, url) => {
    if (url.startsWith('/indicators/base/')) for (const feature of body.features) {
      feature.id = 'record-' + feature.properties.ID;
      Object.assign(feature.properties, { validStartDate: '2020-01-01', validEndDate: null, 'DATE_2025-01-01': 7 });
    }
  };
  await standard();
  const record = f.puts.find(p => p.body.privateResult.targetSpatialUnitId === 'low').body.privateResult.targetTimes[0].sources.find(s => s.resourceType === 'INDICATOR' && s.usedRecords.length && s.spatialUnitId === 'low').usedRecords[0];
  assert.deepEqual(record, { featureId: 'a', recordId: 'record-a', validStartDate: '2020-01-01', validEndDate: null,
    geometryDate: f.date, valueTimes: ['2025-01-01', f.date] });
});
test('valid empty usedRecords differs from missing source capture', async () => {
  options.mutateBody = (body, url) => { if (url.startsWith('/indicators/base/')) body.features = []; };
  await standard();
  const sources = f.puts[0].body.privateResult.targetTimes[0].sources;
  const empty = sources.find(s => s.resourceType === 'INDICATOR' && s.selector.type === 'FEATURE_COLLECTION');
  assert.deepEqual(empty.usedRecords, []);
  assert.equal(f.puts[0].body.indicatorValues[0].valueMapping[0].indicatorValue, 0);
  assert.equal(valid({ ...empty, usedRecords: undefined }, schemas.PrivateResultSourceInput), false);
});
for (const option of ['omitJoinHeader','omitOriginHeaders']) test('missing required source header closes private writes: ' + option, async () => {
  options[option] = true; options.derivedSource = true;
  await assert.rejects(() => standard()); assert.equal(f.puts.length, 0); assert.equal(f.producerRequests(), 0);
});
test('derived source generation and historical revision survive real HTTP reads', async () => {
  options.derivedSource = true; await standard();
  const sources = f.puts[0].body.privateResult.targetTimes[0].sources.filter(s => s.resourceType === 'INDICATOR' && s.selector.type === 'FEATURE_COLLECTION');
  assert.equal(sources[0].privateResultGeneration, 3);
  assert.equal(sources[0].privateResultRevision, '00000000-0000-4000-8000-000000000003');
});
test('date chunks use unique write IDs, confirmed generations and preserve preceding dependencies', async () => {
  const dates = [f.date,'2026-02-01']; await standard({ targetDates: dates });
  assert.equal(f.puts.length, 4);
  assert.equal(new Set(f.puts.map(p => p.body.privateResult.writeId)).size, 4);
  for (const level of ['low','high']) {
    const parts = f.puts.filter(p => p.body.privateResult.targetSpatialUnitId === level);
    assert.deepEqual(parts.map(p => p.body.privateResult.expectedGeneration), [0,1]);
    assert.deepEqual(parts.map(p => p.body.privateResult.targetTimes.map(t => t.timestamp)), dates.map(d => [d]));
    assert.deepEqual([...f.manifests.get(level).keys()], dates);
  }
});
async function prepareDefaultPut(input, spatialUnitId = 'low', recoveryTarget) {
  const type = 'defaultComputation';
  const data = f.contexts.create(input, type, await f.principal('token-a'));
  const job = { id: 'internal', data };
  try {
    return await f.contexts.run(job, type, (principal, { input: bound }) => {
      if (execution.prepareDefaultComputationPut) return execution.prepareDefaultComputationPut(spatialUnitId, recoveryTarget);
      return execution.executeDefaultComputation(job, bound.scriptId, bound.targetIndicatorId, bound.targetDates,
        bound.baseIndicatorIds, bound.georesourceIds, bound.defaultProcessProperties,
        bound.useAggregationForHigherSpatialUnits, principal);
    });
  } finally {
    f.contexts.discard(data.origin.contextId);
  }
}
test('internal default computation yields one complete private body without persistence', async () => {
  const dates = [f.date, '2026-02-01'];
  options.derivedSource = true;
  f.generations.set('low', 4);
  addScript(`const km=require('kmhelper');
    exports.computeIndicator=(date,units,indicators)=>{
      for(const feature of units.features) {
        const value=indicators.get('base').features.find(source=>source.properties.ID===feature.properties.ID);
        km.setIndicatorValue(feature,date,date==='2026-01-01' ? km.getIndicatorValue(value,date) : null);
      }
      return units;
    };`);
  const body = await prepareDefaultPut({ ...f.defaultInput, scriptId: 'probe', targetDates: dates });
  assert.equal(f.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(f.producerRequests(), 0);
  assert.equal(f.generations.get('low'), 4);
  assert.equal(f.queues.get('defaultComputation').serialized.length, 0);
  assert.equal(body.applicableSpatialUnit, 'low');
  assert.equal(body.ownerId, 'owner');
  assert.equal(body.isPublic, false);
  assert.deepEqual(body.permissions, ['bounded-readers']);
  assert.deepEqual(body.indicatorValues, [{ spatialReferenceKey: 'a', valueMapping: dates.map((timestamp, index) =>
    ({ timestamp, indicatorValue: index ? null : f.values.a })) }]);
  assert.ok(valid(body.privateResult, schemas.PrivateResultWriteInput));
  assert.equal(body.privateResult.expectedGeneration, 4);
  assert.equal(body.privateResult.actorSubject, 'A');
  assert.equal(body.privateResult.producerId, 'kommonitor-private-result-pe');
  assert.equal(body.privateResult.codeBindings[0].sha256, sha(f.scripts.probe));
  assert.equal(body.privateResult.outputDigest, persist.outputDigest('target', 'low', body));
  assert.deepEqual(body.privateResult.targetTimes.map(time => time.timestamp), dates);
  for (const { sources } of body.privateResult.targetTimes) {
    assert.ok(sources.some(source => source.sourceJoinId === 'actual-base-low' && source.privateResultGeneration === 3
      && source.privateResultRevision === '00000000-0000-4000-8000-000000000003'));
  }
  assert.ok(f.calls.filter(call => call.method === 'GET').every(call => call.token === 'token-a'));
});
for (const state of ['BLOCKED', 'FAILED']) test('closed target rejects normal and internal computation: ' + state, async () => {
  f.generations.set('low', 4);
  options.mutateBody = (body, url) => {
    if (url === '/indicators/target') body.applicableSpatialUnits[0].privateResultState = state;
  };
  const flags = { maintenanceTicket: 'caller-ticket', expectedGeneration: 4, verified: true };
  await assert.rejects(() => standard(flags));
  await assert.rejects(() => prepareDefaultPut({ ...f.defaultInput, ...flags }), error => error.status === 409);
  assert.equal(f.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(f.producerRequests(), 0);
  assert.equal(f.generations.get('low'), 4);
});

function preparedRecoveryTarget() {
  return {
    ticketId: '00000000-0000-4000-8000-000000000021',
    pendingRevision: '00000000-0000-4000-8000-000000000020',
    indicatorId: 'target', spatialUnitId: 'low', spatialUnitName: 'low', generation: 4,
    actorSubject: 'A', targetTimes: [f.date], ownerId: 'owner', permissions: ['bounded-readers']
  };
}

test('a prepared recovery computes the complete blocked target and binds the ticket without PUT', async () => {
  f.generations.set('low', 4);
  options.mutateBody = (body, url) => {
    if (url === '/indicators/target') body.applicableSpatialUnits[0].privateResultState = 'BLOCKED';
  };
  const target = preparedRecoveryTarget();
  const body = await prepareDefaultPut(f.defaultInput, 'low', target);
  assert.equal(body.privateResult.writeId, target.ticketId);
  assert.equal(body.privateResult.expectedGeneration, target.generation);
  assert.equal(body.privateResult.outputDigest, persist.outputDigest('target', 'low', body));
  assert.equal(f.puts.length, 0);
  assert.equal(f.producerRequests(), 0);
  assert.equal(f.generations.get('low'), 4);
});

test('the local recovery adapter keeps the producer separate and bypasses job persistence', async () => {
  f.generations.set('low', 4);
  options.mutateBody = (body, url) => {
    if (url === '/indicators/target') body.applicableSpatialUnits[0].privateResultState = 'FAILED';
  };
  const target = preparedRecoveryTarget();
  const result = await recovery.prepare({
    target, input: f.defaultInput, actorAuthorization: 'Bearer token-a'
  });
  assert.equal(result.body.privateResult.writeId, target.ticketId);
  assert.equal(result.body.privateResult.actorSubject, target.actorSubject);
  assert.equal(result.producerAuthorization, 'Bearer synthetic-parent-producer-token');
  assert.equal(f.puts.length, 0);
  assert.equal(f.queues.get('defaultComputation').serialized.length, 0);
  assert.equal(f.producerRequests(), 1);
});

test('the local recovery adapter rejects a different actor, target time, or observed generation', async () => {
  const target = preparedRecoveryTarget();
  const invocation = { target, input: f.defaultInput, actorAuthorization: 'Bearer token-a' };
  await assert.rejects(() => recovery.prepare({
    ...invocation, target: { ...target, actorSubject: 'B' }
  }), error => error.status === 403);
  await assert.rejects(() => recovery.prepare({
    ...invocation, target: { ...target, targetTimes: ['2025-01-01'] }
  }), error => error.status === 403);
  f.generations.set('low', 3);
  options.mutateBody = (body, url) => {
    if (url === '/indicators/target') body.applicableSpatialUnits[0].privateResultState = 'BLOCKED';
  };
  await assert.rejects(() => recovery.prepare(invocation), error => error.status === 409);
  assert.equal(f.puts.length, 0);
  assert.equal(f.producerRequests(), 0);
});

test('the local recovery command returns one status without echoing invalid input', () => {
  const child = spawnSync(process.execPath, [require.resolve('../service/PrivateResultRecoveryService')], {
    input: 'synthetic-invalid-invocation', encoding: 'utf8', timeout: 10000
  });
  assert.equal(child.status, 1);
  assert.deepEqual(JSON.parse(child.stdout), { status: 400 });
  assert.equal(child.stderr.includes('synthetic-invalid-invocation'), false);
});
test('internal default body rejects a missing target value and an unbound spatial unit', async () => {
  addScript(`exports.computeIndicator=(date,units)=>{
    for(const feature of units.features) delete feature.properties['DATE_'+date];
    return units;
  };`);
  await assert.rejects(() => prepareDefaultPut({ ...f.defaultInput, scriptId: 'probe' }), error => error.status === 409);
  await assert.rejects(() => prepareDefaultPut(f.defaultInput, 'unbound'), error => error.status === 403);
  assert.equal(f.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(f.producerRequests(), 0);
});
test('internal default body revalidates the actual source record before returning it', async () => {
  let reads = 0;
  options.mutateBody = (body, url) => {
    if (url.startsWith('/indicators/base/low/') && ++reads > 1) body.features[0].id = 'changed-record';
  };
  await assert.rejects(() => prepareDefaultPut(f.defaultInput), error => error.status === 403);
  assert.ok(reads >= 2);
  assert.equal(f.calls.filter(call => call.method === 'PUT').length, 0);
  assert.equal(f.producerRequests(), 0);
});
test('201 confirms the stored generation before the next date chunk', async () => {
  options.putStatus = 201;
  await standard({ targetDates: [f.date, '2026-02-01'] });
  for (const level of ['low', 'high']) {
    const chunks = f.puts.filter(p => p.body.privateResult.targetSpatialUnitId === level);
    assert.deepEqual(chunks.map(p => p.body.privateResult.expectedGeneration), [0, 1]);
  }
});
for (const status of [200, 201]) test('unconfirmed generation stops after PUT ' + status, async () => {
  options.putStatus = status;
  options.badAcknowledgement = true;
  await assert.rejects(() => standard({ targetDates: [f.date,'2026-02-01'] })); assert.equal(f.puts.length, 1);
});
for (const key of ['PRIVATE_RESULT_PRODUCER_CLIENT_ID','PRIVATE_RESULT_PRODUCER_SECRET_FILE','PRIVATE_RESULT_PRODUCER_SUBJECT','PRIVATE_RESULT_PRODUCER_AUDIENCE','PE_PRIVATE_RESULT_TARGETS']) {
  test('missing server configuration has no legacy PUT fallback: ' + key, async () => {
    delete process.env[key]; await assert.rejects(() => standard()); assert.equal(f.puts.length, 0);
  });
}
test('producer redirects are not followed and cannot write', async () => {
  options.redirectProducer = true; await assert.rejects(() => standard()); assert.equal(f.puts.length, 0);
  assert.ok(!f.calls.some(c => c.path === '/forbidden-redirect'));
});
for (const [name, mutation] of Object.entries({ actor: i => i.sub = 'foreign', client: i => i.azp = 'foreign',
  issuer: i => i.iss = 'http://foreign', audience: i => i.aud = ['foreign'], role: i => i.resource_access = {},
  roleShape: i => i.resource_access['synthetic-dm'].roles = 'private-result-producer',
  expired: i => i.exp = 1, longLife: i => i.exp += 600, notBefore: i => i.nbf = Date.now()/1000 + 60 })) {
  test('producer validation fails closed for ' + name, async () => {
    options.mutateProducerInfo = mutation; await assert.rejects(() => standard()); assert.equal(f.puts.length, 0);
  });
}
test('caller provenance and producer parameters never override protected bindings', async () => {
  await standard({ actorSubject: 'foreign', privateResult: wire.cases[0].body.privateResult, producerId: 'foreign',
    targetSpatialUnitId: 'foreign', authorization: 'foreign' });
  assert.ok(f.puts.every(p => p.body.privateResult.actorSubject === 'A' && p.body.privateResult.producerId === 'kommonitor-private-result-pe'));
});
test('a target-bound wrong script digest fails before token acquisition', async () => {
  const bindings = JSON.parse(process.env.PE_PRIVATE_RESULT_TARGETS); bindings[0].sha256 = 'a'.repeat(64);
  process.env.PE_PRIVATE_RESULT_TARGETS = JSON.stringify(bindings);
  await assert.rejects(() => standard()); assert.equal(f.puts.length, 0); assert.equal(f.producerRequests(), 0);
});
test('historical value change and extra grants retain job availability', async () => {
  const id = await standard(); f.values.a = 95; f.grants.A.push('b');
  assert.ok((await f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh'))).result_urls);
  f.grants.A = ['b'];
  await assert.rejects(async () => f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh')), e => e.status === 404);
});
test('changed actual record closes job without comparing historical values', async () => {
  const id = await standard();
  options.mutateBody = (body, url) => { if (url.startsWith('/indicators/base/')) body.features[0].id = 'different-record'; };
  await assert.rejects(async () => f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh')), e => e.status === 404);
});
test('original public legacy import remains functional without producer configuration', async () => {
  options.privateResult = false; options.checkPut = null;
  for (const key of producerKeys) delete process.env[key];
  await standard(); assert.equal(f.puts.length, 2);
  assert.ok(f.puts.every(p => !p.body.privateResult && !p.headers['x-kommonitor-producer-authorization'] && p.body.isPublic));
});
test('regional metadata numbers cannot be legitimized by an empty RESOURCE record set', async () => {
  options.regionalMetadata = true;
  addScript(`const dm=require('../service/KomMonitorDataFetcherService');
    exports.computeIndicator=async function(date,units){
      const meta=await dm.fetchIndicatorMetadataById(process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET,'base');
      for(const feature of units.features) feature.properties['DATE_'+date]=meta.regionalReferenceValues[0].referenceValue;
      return units;
    };`);
  await assert.rejects(() => standard({ scriptId: 'probe' }));
  assert.equal(f.puts.length, 0); assert.equal(f.producerRequests(), 0);
});
test('a metadata-only dynamic input without a concrete join cannot persist privately', async () => {
  addScript(`const dm=require('../service/KomMonitorDataFetcherService');
    exports.computeIndicator=async function(date,units){
      await dm.fetchIndicatorMetadataById(process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET,'metadata-only'); return units;
    };`);
  await assert.rejects(() => standard({ scriptId: 'probe' })); assert.equal(f.puts.length, 0);
});
test('known bridged dynamic reads bind their real additional joins', async () => {
  bind('dynamic'); await standard({ scriptId: 'dynamic' });
  assert.ok(f.puts.every(p => p.body.privateResult.targetTimes[0].sources.some(s => s.resourceId === 'extra' && s.sourceJoinId === 'actual-extra-low')));
});
test('catching an unknown HTTP source still taints private provenance', async () => {
  addScript(`const axios=require('axios'); exports.computeIndicator=async function(date,units){
    try{await axios.get('http://unbound.invalid/free');}catch(e){} return units; };`);
  await assert.rejects(() => standard({ scriptId: 'probe' })); assert.equal(f.puts.length, 0);
  assert.ok(f.calls.every(c => !c.path.includes('/free')));
});
test('a free file dependency or unknown script cannot create a private result', async () => {
  addScript(`const fs=require('node:fs'); exports.computeIndicator=()=>fs.readFileSync('/free-file');`);
  await assert.rejects(() => standard({ scriptId: 'probe' })); assert.equal(f.puts.length, 0);
  await assert.rejects(() => standard({ scriptId: 'unbound' })); assert.equal(f.puts.length, 0);
});
test('a dynamically fetched unapproved second script cannot produce private provenance', async () => {
  addScript(`const dm=require('../service/KomMonitorDataFetcherService'); exports.computeIndicator=async function(date,units){
    await dm.fetchScriptCodeById(process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET,'unknown-second-script'); return units; };`);
  await assert.rejects(() => standard({scriptId:'probe'})); assert.equal(f.puts.length,0); assert.equal(f.producerRequests(),0);
});
for (const field of ['scriptId','targetIndicatorId']) test('mutating protected execution ' + field + ' closes before PUT', async () => {
  const id = await f.engine.postDefaultIndicatorComputation(f.defaultInput, await f.principal('token-a'));
  const job = f.queues.get('defaultComputation').jobs.get(id);
  f.contexts.origin(job,'defaultComputation').input[field] = field === 'scriptId' ? 'custom' : 'foreign';
  options.mutateBody = (body,url) => { if (url === '/indicators/foreign') Object.assign(body,{isPublic:true,ownerId:'foreign',permissions:[]}); };
  await assert.rejects(() => f.queues.get('defaultComputation').run(id)); assert.equal(f.puts.length, 0);
});
test('revocation of an actually used contribution before persistence prevents every PUT', async () => {
  let reads = 0;
  options.mutateBody = (body,url) => {
    if (url.startsWith('/indicators/base/low/') && ++reads > 1) body.features = [];
  };
  await assert.rejects(() => standard()); assert.equal(f.puts.length, 0);
});
test('missing feature capture is not a valid empty input', async () => {
  options.mutateBody = (body,url) => { if (url.startsWith('/indicators/base/')) delete body.features; };
  await assert.rejects(() => standard()); assert.equal(f.puts.length, 0);
});
test('source bounds fail without manifest truncation or legacy PUT', async () => {
  addScript(`const dm=require('../service/KomMonitorDataFetcherService'); exports.computeIndicator=async function(date,units){
    for(let n=0;n<260;n++) await dm.fetchIndicatorById(process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET,'extra',date,'low');
    return units; };`);
  await assert.rejects(() => standard({scriptId:'probe'})); assert.equal(f.puts.length, 0);
});
test('decryption retains join, generation and revision headers', async () => {
  const crypto = require('crypto-js');
  Object.assign(process.env, { ENCRYPTION_ENABLED:'true', ENCRYPTION_PASSWORD:'synthetic-own-encryption', ENCRYPTION_IV_LENGTH_BYTE:'16' });
  options.derivedSource = true;
  options.wrapResponse = body => {
    const iv=crypto.enc.Hex.parse('00112233445566778899aabbccddeeff');
    const encrypted=crypto.AES.encrypt(JSON.stringify(body),crypto.SHA256('synthetic-own-encryption'),{iv});
    return {encryptedData: iv.clone().concat(encrypted.ciphertext).toString(crypto.enc.Base64)};
  };
  await standard();
  const source=f.puts[0].body.privateResult.targetTimes[0].sources.find(s=>s.resourceType==='INDICATOR' && s.selector.type==='FEATURE_COLLECTION');
  assert.ok(source.sourceJoinId); assert.equal(source.privateResultGeneration,3);
  assert.ok(source.privateResultRevision);
});
test('shared positive/negative wire cases match the integrated schema', () => {
  for (const item of wire.cases) assert.equal(valid(item.body.privateResult, schemas.PrivateResultWriteInput), item.schemaValid, item.id);
});
test('shared output digests bind the entire actual body plus path and level', () => {
  for (const vector of wire.outputDigestVectors) {
    const item = wire.cases.find(c => c.id === vector.caseId);
    assert.equal(persist.outputDigest(item.indicatorId,item.body.privateResult.targetSpatialUnitId,item.body), vector.sha256);
    const altered = structuredClone(item.body); altered.ownerId += 'changed';
    assert.notEqual(persist.outputDigest(item.indicatorId,item.body.privateResult.targetSpatialUnitId,altered), vector.sha256);
    assert.notEqual(persist.outputDigest('other',item.body.privateResult.targetSpatialUnitId,item.body), vector.sha256);
    for (const field of ['permissions','isPublic','indicatorValues']) {
      const changed=structuredClone(item.body);
      changed[field] = field === 'permissions' ? [] : field === 'isPublic' ? true : [{spatialReferenceKey:'TR1',valueType:'CATEGORICAL',valueMapping:[{indicatorValue:null,timestamp:'2021-01-01'}]}];
      assert.notEqual(persist.outputDigest(item.indicatorId,item.body.privateResult.targetSpatialUnitId,changed),vector.sha256);
    }
  }
});
test('all shared RFC8785 vectors match exact UTF8 and SHA256', () => {
  for (const vector of wire.rfc8785Vectors) {
    const canonical = persist.canonicalize(JSON.parse(vector.inputJson));
    assert.equal(canonical, vector.canonicalUtf8, vector.id); assert.equal(sha(canonical), vector.sha256, vector.id);
  }
  assert.equal(persist.canonicalize({ '2': true, '10': false }), '{"10":false,"2":true}');
});
test('JCS rejects non-JSON values, lone surrogates, nonfinite numbers and cycles', () => {
  const cycle = {}; cycle.self = cycle;
  for (const value of [NaN, Infinity, -Infinity, undefined, 1n, Symbol('x'), '\ud800', '\udfff', { '\ud800': 1 },
    [undefined], Array(1), { x: undefined }, new Date(), cycle]) assert.throws(() => persist.canonicalize(value));
});

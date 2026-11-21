'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./support/runtime');
const fetcher = require('../service/KomMonitorDataFetcherService');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const membership = (hierarchyId, hierarchyLevel, nextUpperSpatialUnitId = null, nextLowerSpatialUnitId = null) =>
  ({ hierarchyId, hierarchyLevel, nextUpperSpatialUnitId, nextLowerSpatialUnitId });
const unit = (id, hierarchies = [], name = id) => ({ spatialUnitId: id, spatialUnitLevel: name, hierarchies });
let f, options, catalog, directory;
test.beforeEach(async () => {
  catalog = [unit('K',[membership('H',1,null,'S')]), unit('S',[membership('H',2,'K')])];
  options = { mutateBody(body,url) {
    if (url === '/spatial-units') body.splice(0,body.length,...structuredClone(catalog));
    if (url === '/indicators/target' && options.lowest) body.lowestSpatialUnitForComputation=options.lowest;
    if (url.startsWith('/indicators/base/') && body.features) for (const feature of body.features) {
      feature.id='record-'+url.split('/')[3]+'-'+feature.properties.ID;
      feature.properties.validStartDate='2020-01-01'; feature.properties.validEndDate=null;
    }
  } };
  f = await fixture(options);
});
test.afterEach(async () => {
  await f.close(); if(directory){fs.rmSync(directory,{recursive:true});directory=null;}
  for(const key of ['PE_PRIVATE_RESULT_TARGETS','PRIVATE_RESULT_PRODUCER_CLIENT_ID','PRIVATE_RESULT_PRODUCER_SECRET_FILE',
    'PRIVATE_RESULT_PRODUCER_SUBJECT','PRIVATE_RESULT_PRODUCER_AUDIENCE','PRIVATE_RESULT_PRODUCER_ISSUER','KEYCLOAK_AUTH_SERVER_URL','KEYCLOAK_REALM']) delete process.env[key];
});
async function selected(selector = 'S') {
  const result = await fetcher.fetchTargetSpatialUnitAndHigher(f.base,f.date,selector,await f.principal('token-a'));
  return [...result.keys()].map(u => u.spatialUnitId);
}
for (const [label,order,hierarchy,expected] of [
  ['unrelated catalog prefix',['U','K','S'],true,['K','S']],
  ['lowest catalog first',['S','U','K'],true,['K','S']],
  ['no declared hierarchy',['U','S'],false,['S']]
]) test('original spatial hierarchy selection: ' + label, async () => {
  const nodes=new Map([...catalog,unit('U')].map(u=>[u.spatialUnitId,u]));
  catalog=order.map(id=>nodes.get(id)); if(!hierarchy) catalog.find(u=>u.spatialUnitId==='S').hierarchies=[];
  assert.deepEqual(await selected(),expected);
  assert.ok(!f.calls.some(c=>c.path.startsWith('/spatial-units/U/')));
});
test('upper chains are complete, deduplicated and do not expand foreign memberships', async () => {
  catalog=[unit('U',[membership('foreign',1,null,'K')]),unit('T',[membership('H',1,null,'K')]),
    unit('K',[membership('H',2,'T','S'),membership('other',1,null,'S'),membership('foreign',2,'U')]),
    unit('S',[membership('H',3,'K','D'),membership('other',2,'K')]),unit('D',[membership('H',4,'S')])];
  assert.deepEqual(await selected(),['K','T','S']);
  assert.equal(f.calls.filter(c=>c.path.startsWith('/spatial-units/K/')).length,1);
  assert.ok(!f.calls.some(c=>/^\/spatial-units\/(U|D)\//.test(c.path)));
  f.calls.length=0;catalog.reverse();catalog.find(u=>u.spatialUnitId==='S').hierarchies.reverse();
  assert.deepEqual(await selected(),['K','T','S']);
});
test('an exact ID takes priority over another resource with that name', async () => {
  catalog.find(u=>u.spatialUnitId==='S').spatialUnitLevel='Quarter';catalog.unshift(unit('U',[],'S'));
  assert.deepEqual(await selected('S'),['K','S']);
});
test('a unique visible name resolves to the actual ID', async () => {
  catalog.find(u=>u.spatialUnitId==='S').spatialUnitLevel='Quarter';
  assert.deepEqual(await selected('Quarter'),['K','S']);
});
test('ambiguous names across mandants fail before any feature read', async () => {
  Object.assign(catalog[1],{spatialUnitLevel:'Quarter',mandantId:'A'});catalog.push({...unit('U',[],'Quarter'),mandantId:'B'});
  await assert.rejects(()=>selected('Quarter'),e=>e.status===403);
  assert.ok(!f.calls.some(c=>/^\/spatial-units\/.+\//.test(c.path)));
});
for (const [name,mutate] of Object.entries({
  'missing upper metadata':()=>catalog.shift(),
  'missing matching membership':()=>catalog[0].hierarchies=[],
  'inconsistent reciprocal binding':()=>catalog[0].hierarchies[0].nextLowerSpatialUnitId='foreign',
  'reversed levels':()=>catalog[0].hierarchies[0].hierarchyLevel=4,
  'cycle':()=>catalog[0].hierarchies[0].nextUpperSpatialUnitId='S',
  'duplicate originating membership':()=>catalog[1].hierarchies.push({...catalog[1].hierarchies[0]}),
  'duplicate resource identity':()=>catalog.push(structuredClone(catalog[1])),
  'disconnected declared upper':()=>catalog.unshift(unit('T',[membership('H',0,null,'K')])),
  'duplicate hierarchy position':()=>catalog[0].hierarchies[0].hierarchyLevel=2
})) test('closed hierarchy before feature reads: '+name, async()=>{
  mutate();await assert.rejects(()=>selected());
  assert.ok(!f.calls.some(c=>/^\/spatial-units\/.+\//.test(c.path)));assert.equal(f.puts.length,0);
});
function privateSetup(order=['U','high','low'], hierarchy=true) {
  options.privateResult=true; options.lowest='low';
  const nodes=[unit('U'),unit('high',hierarchy?[membership('H',1,null,'low')]:[],'City'),
    unit('low',hierarchy?[membership('H',2,'high')]:[],'Quarter')];
  catalog=order.map(id=>nodes.find(u=>u.spatialUnitId===id));
  directory=fs.mkdtempSync(path.join(os.tmpdir(),'spatial-hierarchy-'));
  const secret=path.join(directory,'producer.secret');fs.writeFileSync(secret,'synthetic-own-producer-secret',{mode:0o600});
  Object.assign(process.env,{PRIVATE_RESULT_PRODUCER_CLIENT_ID:'kommonitor-private-result-pe',PRIVATE_RESULT_PRODUCER_SECRET_FILE:secret,
    PRIVATE_RESULT_PRODUCER_SUBJECT:'synthetic-producer-sub',PRIVATE_RESULT_PRODUCER_AUDIENCE:'synthetic-dm',
    PRIVATE_RESULT_PRODUCER_ISSUER:f.base+'/realms/synthetic',KEYCLOAK_AUTH_SERVER_URL:f.base,KEYCLOAK_REALM:'synthetic'});
  process.env.PE_PRIVATE_RESULT_TARGETS=JSON.stringify(['low','high'].map(spatialUnitId=>({indicatorId:'target',spatialUnitId,scriptId:'standard',
    sha256:createHash('sha256').update(f.scripts.standard).digest('hex')})));
  f.grants.A=['a','b'];
}
async function compute(aggregate=false,selector=options.lowest) {
  options.lowest=selector;
  const id=await f.engine.postDefaultIndicatorComputation({...f.defaultInput,useAggregationForHigherSpatialUnits:aggregate,hierarchyId:'foreign'},await f.principal('token-a'));
  await f.queues.get('defaultComputation').run(id);return id;
}
for (const aggregate of [false,true]) for (const order of [['U','high','low'],['low','U','high']]) {
  test('private real computation uses declared levels, aggregation='+aggregate+', order='+order.join(','),async()=>{
    privateSetup(order);await compute(aggregate);
    assert.deepEqual(new Set(f.puts.map(p=>p.body.privateResult.targetSpatialUnitId)),new Set(['low','high']));
    assert.equal(f.puts.length,2);assert.ok(!f.calls.some(c=>/^\/spatial-units\/U\//.test(c.path)));
    const high=f.puts.find(p=>p.body.privateResult.targetSpatialUnitId==='high').body;
    assert.equal(high.indicatorValues[0].valueMapping[0].indicatorValue,30);
    assert.equal(high.applicableSpatialUnit,'City');assert.equal(high.isPublic,false);
    const sources=high.privateResult.targetTimes[0].sources;
    assert.ok(sources.some(s=>s.resourceType==='INDICATOR' && s.sourceJoinId==='actual-base-low' && s.usedRecords.some(r=>r.recordId==='record-low-a')));
    assert.ok(!sources.some(s=>s.selector.type==='FEATURE_COLLECTION' && s.resourceId==='U'));
    if(aggregate) assert.ok(sources.filter(s=>s.resourceType==='INDICATOR').every(s=>s.spatialUnitId==='low'));
  });
}
test('catalog permutation leaves private target-time provenance unchanged',async()=>{
  privateSetup();await compute(true);
  const first=new Map(f.puts.map(p=>[p.body.privateResult.targetSpatialUnitId,p.body.privateResult.targetTimes]));
  f.puts.length=0;catalog.reverse();await compute(true);
  for(const put of f.puts)assert.deepEqual(put.body.privateResult.targetTimes,first.get(put.body.privateResult.targetSpatialUnitId));
});
for(const aggregate of [false,true]) test('private singleton without hierarchy emits only its own target, aggregation='+aggregate,async()=>{
  privateSetup(['U','low'],false);await compute(aggregate);
  assert.equal(f.puts.length,1);assert.equal(f.puts[0].body.privateResult.targetSpatialUnitId,'low');
  assert.ok(!f.calls.some(c=>/^\/spatial-units\/U\//.test(c.path)));
});
test('private aggregation resolves the unique name and preserves real lower inputs',async()=>{
  privateSetup();await compute(true,'Quarter');assert.equal(f.puts.length,2);
  assert.ok(f.puts.every(p=>p.body.privateResult.targetTimes[0].sources.filter(s=>s.resourceType==='INDICATOR').every(s=>s.spatialUnitId==='low')));
});
for(const aggregate of [false,true]) test('private multiple hierarchies unite genuine upper resources once, aggregation='+aggregate,async()=>{
  privateSetup();
  catalog.find(u=>u.spatialUnitId==='low').hierarchies.push(membership('second',2,'top'));
  catalog.push(unit('top',[membership('second',1,null,'low')],'Top'));
  catalog.find(u=>u.spatialUnitId==='high').hierarchies.push(membership('foreign',2,'U'));
  catalog.find(u=>u.spatialUnitId==='U').hierarchies=[membership('foreign',1,null,'high')];
  const binding=JSON.parse(process.env.PE_PRIVATE_RESULT_TARGETS);
  binding.push({...binding[0],spatialUnitId:'top'});process.env.PE_PRIVATE_RESULT_TARGETS=JSON.stringify(binding);
  await compute(aggregate);
  assert.deepEqual(new Set(f.puts.map(p=>p.body.privateResult.targetSpatialUnitId)),new Set(['low','high','top']));
  assert.equal(f.puts.length,3);assert.ok(!f.calls.some(c=>/^\/spatial-units\/U\//.test(c.path)));
  if(aggregate)assert.ok(f.puts.every(p=>p.body.privateResult.targetTimes[0].sources.filter(s=>s.resourceType==='INDICATOR').every(s=>s.spatialUnitId==='low')));
});
test('private ambiguous name closes before reads of dependent features or PUTs',async()=>{
  privateSetup();catalog.find(u=>u.spatialUnitId==='U').spatialUnitLevel='Quarter';
  await assert.rejects(()=>compute(true,'Quarter'));assert.equal(f.puts.length,0);assert.equal(f.producerRequests(),0);
  assert.ok(!f.calls.some(c=>/^\/spatial-units\/.+\//.test(c.path)));
});
for(const problem of ['missing target binding','missing upper metadata','upper feature unreadable','cycle']) test('private hierarchy closes every PUT: '+problem,async()=>{
  privateSetup();
  if(problem==='missing target binding')process.env.PE_PRIVATE_RESULT_TARGETS=JSON.stringify(JSON.parse(process.env.PE_PRIVATE_RESULT_TARGETS).filter(t=>t.spatialUnitId==='low'));
  if(problem==='missing upper metadata')catalog=catalog.filter(u=>u.spatialUnitId!=='high');
  if(problem==='upper feature unreadable')f.denied.add('/spatial-units/high/2026/1/1');
  if(problem==='cycle')catalog.find(u=>u.spatialUnitId==='high').hierarchies[0].nextUpperSpatialUnitId='low';
  await assert.rejects(()=>compute(true));assert.equal(f.puts.length,0);assert.equal(f.producerRequests(),0);
});

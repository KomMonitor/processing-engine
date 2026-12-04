'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { fixture } = require('./support/runtime');
let f;
test.beforeEach(async () => { f = await fixture(); });
test.afterEach(async () => { await f.close(); });
const resultValue = dto => JSON.parse(Buffer.from(dto.result_geoJSON_base64, 'base64').toString()).features[0].properties['DATE_2026-01-01'];
async function custom(token = 'token-a', input = f.customInput) {
  const principal = await f.principal(token);
  const id = await f.engine.postCustomizableIndicatorComputation(input, principal);
  await f.queues.get('customizedComputation').run(id);
  return { id, principal, dto: await f.engine.getCustomizableIndicatorComputation(id, await f.principal(token)) };
}
test('A and B compute different values using their own actual inputs', async () => {
  assert.equal(resultValue((await custom('token-a')).dto), 20);
  assert.equal(resultValue((await custom('token-b')).dto), 40);
  assert.ok(f.calls.every(call => ['token-a', 'token-b'].includes(call.token)));
});
for (const aggregate of [false, true]) test('standard calculation preserves personal inputs, aggregation=' + aggregate, async () => {
  const input = { ...f.defaultInput, useAggregationForHigherSpatialUnits: aggregate };
  const id = await f.engine.postDefaultIndicatorComputation(input, await f.principal('token-a'));
  await f.queues.get('defaultComputation').run(id);
  assert.equal(f.puts.length, 2);
  for (const put of f.puts) {
    assert.equal(put.subject, 'A');
    assert.ok(put.body.indicatorValues.every(row => row.valueMapping.every(v => v.indicatorValue === 10)));
    assert.ok(!put.body.indicatorValues.some(row => row.spatialReferenceKey === 'secret'));
  }
  const dto = await f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh'));
  assert.ok(dto.result_urls.endsWith('/indicators/target/' + (aggregate ? 'high' : 'low')));
  f.puts.length = 0;
  const other = await f.engine.postDefaultIndicatorComputation(input, await f.principal('token-b'));
  await f.queues.get('defaultComputation').run(other);
  assert.equal(f.puts.length, 2);
  assert.ok(f.puts.every(put => put.subject === 'B' && put.body.indicatorValues.every(row => row.valueMapping.every(value => value.indicatorValue === 20))));
});
test('explicit server-bound technical principal remains a positive controlled run', async () => {
  const principal = await f.principal('technical-token');
  assert.equal(principal.executionType, 'technical');
  const input = { ...f.defaultInput, useAggregationForHigherSpatialUnits: true };
  const id = await f.engine.postDefaultIndicatorComputation(input, principal);
  await f.queues.get('defaultComputation').run(id);
  assert.equal(f.puts.find(p => p.body.applicableSpatialUnit === 'high').body.indicatorValues[0].valueMapping[0].indicatorValue, 930);
  const dto = await f.engine.getDefaultIndicatorComputation(id, await f.principal('technical-token'));
  assert.deepEqual(dto.spatialUnitIntegrationSummary.map(row => row.numberOfIntegratedIndicatorFeatures), [1, 3]);
});
test('both queues execute different concurrent script bytes without module cache mixing', async () => {
  const principal = await f.principal('token-a');
  const first = await f.engine.postDefaultIndicatorComputation(f.defaultInput, principal);
  const second = await f.engine.postCustomizableIndicatorComputation(f.customInput, await f.principal('token-b'));
  await Promise.all([f.queues.get('defaultComputation').run(first), f.queues.get('customizedComputation').run(second)]);
  const custom = await f.engine.getCustomizableIndicatorComputation(second, await f.principal('token-b'));
  assert.equal(resultValue(custom), 40);
  assert.ok(custom.logs.some(row => row.message === 'controlled-private-job-log-b'));
  assert.ok(!custom.logs.some(row => row.message === 'controlled-private-job-log-a'));
  assert.ok(f.puts.every(p => p.body.indicatorValues.every(row => row.valueMapping.every(v => v.indicatorValue === 10))));
  const a = f.queues.get('defaultComputation').jobs.get(first).data.origin;
  const b = f.queues.get('customizedComputation').jobs.get(second).data.origin;
  assert.notEqual(a.contextId, b.contextId);
  assert.notEqual(a.scripts[0].sha256, b.scripts[0].sha256);
});
test('dynamic fetcher and Axios reads use and record the same context', async () => {
  const { id, dto } = await custom('token-a', { ...f.customInput, scriptId: 'dynamic' });
  assert.equal(resultValue(dto), 16);
  const inputs = f.queues.get('customizedComputation').jobs.get(id).data.origin.inputs;
  assert.equal(inputs.filter(input => input.path === '/indicators/extra/low/2026/1/1').length, 2);
  assert.ok(f.calls.every(call => call.token === 'token-a'));
});
test('script process does not receive the technical credential environment', async () => {
  const { dto } = await custom('token-a', { ...f.customInput, scriptId: 'environment' });
  const geojson = JSON.parse(Buffer.from(dto.result_geoJSON_base64, 'base64').toString());
  assert.equal(geojson.features[0].properties.secretVisible, false);
  assert.ok(!JSON.stringify(dto).includes('controlled-parent-only'));
});
test('foreign list, status, result, logs and health are closed before file reads', async () => {
  const { id, dto } = await custom();
  assert.ok(dto.logs.some(row => row.message === 'controlled-private-job-log-a'));
  const principal = await f.principal('token-b');
  let filesRead = 0;
  const original = fs.readFileSync;
  fs.readFileSync = (...args) => { if (String(args[0]).includes('tmp/jobs')) filesRead++; return original(...args); };
  try {
    assert.deepEqual(await f.engine.getCustomizableIndicatorComputationJobOverview(principal), []);
    await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(id, principal), error => error.status === 404);
    const health = await f.engine.getCustomizableIndicatorComputationHealth(principal);
    assert.equal(health.newestJobId, null); assert.equal(health.succeededJobs, 0);
    assert.equal(filesRead, 0);
  } finally { fs.readFileSync = original; }
});
test('revoked used indicator contribution hides result with still-readable geometry', async () => {
  const { id } = await custom();
  f.denied.add('/indicators/base/low/2026/1/1');
  const principal = await f.principal('token-a-fresh');
  await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(id, principal), error => error.status === 404);
  assert.deepEqual(await f.engine.getCustomizableIndicatorComputationJobOverview(principal), []);
});
test('historical value changes and additional rights alone retain old results', async () => {
  const { id } = await custom();
  f.values.a = 123; f.grants.A.push('secret');
  const dto = await f.engine.getCustomizableIndicatorComputation(id, await f.principal('token-a-fresh'));
  assert.equal(resultValue(dto), 20);
});
test('partial feature revocation invalidates a stored aggregate', async () => {
  f.grants.A = ['a', 'b'];
  const { id } = await custom(); f.grants.A = ['a'];
  await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(id, f.principalA), error => error.status === 401);
  await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(id, getFresh), error => error.status === 404);
});
let getFresh;
test.beforeEach(async () => { getFresh = await f.principal('token-a-fresh'); });
test('queue metadata contains opaque context and provenance without bearer or parent secrets', async () => {
  const { id, dto } = await custom('token-a', { ...f.customInput, owner: 'B', executionType: 'technical', authorization: 'caller claim' });
  const job = f.queues.get('customizedComputation').jobs.get(id);
  assert.equal(job.data.origin.owner, 'A'); assert.equal(job.data.origin.executionType, 'interactive');
  const persisted = f.queues.get('customizedComputation').serialized.join('\n');
  assert.ok(!persisted.includes('token-a')); assert.ok(!persisted.includes('controlled-parent-only'));
  assert.ok(!Object.hasOwn(dto.jobData, 'origin')); assert.ok(!JSON.stringify(dto).includes('contextId'));
});
test('expired token before worker start has no fallback and a fresh retry works', async () => {
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, await f.principal('token-a'));
  f.tokens.get('token-a').exp = Math.floor(Date.now() / 1000) - 1;
  await assert.rejects(() => f.queues.get('customizedComputation').run(id), /Processing failed/);
  assert.equal(f.calls.length, 0);
  assert.equal(resultValue((await custom('token-a-fresh')).dto), 20);
});
test('a fresh process cannot reconstruct execution context from persistent queue metadata', async () => {
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, await f.principal('token-a'));
  const job = f.queues.get('customizedComputation').jobs.get(id);
  const code = `const c=require('./service/ExecutionContextService');let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>c.run(JSON.parse(s),'customizedComputation',()=>{throw Error('must not execute')}).then(()=>process.exit(1)).catch(e=>process.stdout.write(String(e.status))));`;
  const child = spawnSync(process.execPath, ['-e', code], { input: JSON.stringify(job), encoding: 'utf8', timeout: 5000,
    env: { NODE_ENV: 'test' } });
  assert.equal(child.status, 0); assert.equal(child.stdout, '404'); assert.equal(f.calls.length, 0);
});
test('unknown script bytes require explicit source binding', async () => {
  const id = await f.engine.postCustomizableIndicatorComputation({ ...f.customInput, scriptId: 'unbound' }, await f.principal('token-a'));
  await assert.rejects(() => f.queues.get('customizedComputation').run(id), /Processing failed/);
  assert.equal(f.puts.length, 0);
});
test('queue result field is never treated as a free filesystem path', async () => {
  const { id } = await custom();
  f.queues.get('customizedComputation').jobs.get(id).data.result = '/uncommissioned-file';
  assert.equal(resultValue(await f.engine.getCustomizableIndicatorComputation(id, await f.principal('token-a'))), 20);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixture } = require('./support/runtime');
const progress = require('../service/ProgressHelperService');
let f, options;
test.beforeEach(async () => { options = {}; f = await fixture(options); });
test.afterEach(async () => { await f.close(); });

test('a real pending-context deadline closes the queued job without a technical replacement', async () => {
  f.tokens.get('token-a').exp = (Date.now() + 150) / 1000;
  const principal = await f.principal('token-a');
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, principal);
  await new Promise(resolve => setTimeout(resolve, 200));
  await assert.rejects(() => f.queues.get('customizedComputation').run(id), /Processing failed/);
  assert.equal(f.calls.length, 0);
});
test('queued and running jobs remain visible to their verified owner', async () => {
  const principal = await f.principal('token-a');
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, principal);
  assert.equal((await f.engine.getCustomizableIndicatorComputation(id, principal)).status, 'waiting');
  const running = f.queues.get('customizedComputation').run(id);
  const current = await f.engine.getCustomizableIndicatorComputation(id, principal);
  assert.equal(current.status, 'active');
  assert.equal(current.result_geoJSON_base64, undefined);
  await running;
});
test('private legacy metadata and forged execution flags have no authority', async () => {
  const queue = f.queues.get('customizedComputation');
  const legacy = await queue.createJob({ ...f.customInput, owner: 'A', executionType: 'technical' }).save();
  await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(legacy.id, f.principalA), error => error.status === 401);
  const principal = await f.principal('token-a');
  await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(legacy.id, principal), error => error.status === 404);
  assert.deepEqual(await f.engine.getCustomizableIndicatorComputationJobOverview(principal), []);
});
test('only opaque execution metadata enters the queue, not the original request body', async () => {
  const input = { ...f.customInput, customProcessProperties: [{ name: 'private-computation-input', dataType: 'string', value: 'controlled-private-body' }] };
  const id = await f.engine.postCustomizableIndicatorComputation(input, await f.principal('token-a'));
  const job = f.queues.get('customizedComputation').jobs.get(id);
  assert.deepEqual(Object.keys(job.data), ['origin']);
  assert.ok(!JSON.stringify(job.data).includes('controlled-private-body'));
});
test('multi-date standard computation retains the original append and PUT chunk behavior', async () => {
  const input = { ...f.defaultInput, targetDates: ['2026-01-01', '2026-01-02'] };
  const id = await f.engine.postDefaultIndicatorComputation(input, await f.principal('token-a'));
  await f.queues.get('defaultComputation').run(id);
  assert.equal(f.puts.length, 4);
  assert.deepEqual([...new Set(f.puts.flatMap(p => p.body.indicatorValues.flatMap(v => v.valueMapping.map(x => x.timestamp))))].sort(), input.targetDates);
  assert.ok(f.puts.every(p => p.body.indicatorValues.every(v => v.valueMapping.length === 1 && v.valueMapping[0].indicatorValue === 10)));
});
test('missing original indicator date closes status, lists and health', async () => {
  const principal = await f.principal('token-a');
  const id = await f.engine.postDefaultIndicatorComputation(f.defaultInput, principal);
  await f.queues.get('defaultComputation').run(id);
  f.missingDates.add('/indicators/base/low/2026/1/1');
  await assert.rejects(() => f.engine.getDefaultIndicatorComputation(id, principal), error => error.status === 404);
  assert.deepEqual(await f.engine.getDefaultIndicatorComputationJobOverview(principal), []);
  assert.equal((await f.engine.getDefaultIndicatorComputationHealth(principal)).succeededJobs, 0);
});
test('a NoData value change with unchanged reading rights retains the historical result', async () => {
  const principal = await f.principal('token-a');
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, principal);
  await f.queues.get('customizedComputation').run(id);
  f.values.a = null;
  const result = await f.engine.getCustomizableIndicatorComputation(id, principal);
  assert.equal(JSON.parse(Buffer.from(result.result_geoJSON_base64, 'base64').toString()).features[0].properties['DATE_2026-01-01'], 20);
});
test('a symlink cannot replace an authorized job result with an unrelated file', async () => {
  const principal = await f.principal('token-a');
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, principal);
  const queue = f.queues.get('customizedComputation');
  await queue.run(id);
  const state = f.contexts.origin(queue.jobs.get(id), 'customizedComputation');
  const filename = progress.file('result.geojson', state);
  fs.unlinkSync(filename); fs.symlinkSync('/etc/hosts', filename);
  await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(id, principal), error => error.status === 404);
});
test('script Axios cannot add arbitrary network origins', async () => {
  const fetcher = require('../service/KomMonitorDataFetcherService');
  assert.throws(() => fetcher.readScriptRequest('http://uncommissioned.invalid/indicators/base', f.principalA), /Unbound script request/);
  assert.equal(f.calls.length, 0);
});

const privateHeaders = {
  join: 'X-Kommonitor-Indicator-Join-Id',
  generation: 'X-Kommonitor-Private-Result-Generation',
  revision: 'X-Kommonitor-Private-Result-Revision'
};
async function privateJob() {
  options.privateResult = true; options.derivedSource = true;
  const principal = await f.principal('token-a');
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, principal);
  const queue = f.queues.get('customizedComputation');
  await queue.run(id);
  const state = f.contexts.origin(queue.jobs.get(id), 'customizedComputation');
  const dto = await f.engine.getCustomizableIndicatorComputation(id, principal);
  assert.equal(dto.status, 'succeeded');
  assert.equal(JSON.parse(Buffer.from(dto.result_geoJSON_base64, 'base64')).features[0].properties['DATE_2026-01-01'], 20);
  assert.ok(dto.logs.some(line => JSON.stringify(line).includes('controlled-private-job-log-a')));
  return { id, principal, state, dto };
}
async function closedArtifact(id, principal) {
  await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(id, principal), error => error.status === 404);
  assert.deepEqual(await f.engine.getCustomizableIndicatorComputationJobOverview(principal), []);
  assert.equal((await f.engine.getCustomizableIndicatorComputationHealth(principal)).succeededJobs, 0);
}
for (const [field, replacement] of [['join', 'replacement-base-low'], ['generation', '4'],
  ['revision', '00000000-0000-4000-8000-000000000004']]) {
  test('old private DTO, logs and file close when original ' + field + ' is replaced', async () => {
    const { id, principal, state } = await privateJob();
    const file = progress.file('result.geojson', state);
    const originalBytes = fs.readFileSync(file);
    const originalInputs = structuredClone(state.inputs);
    options.mutateHeaders = (headers, url) => {
      if (url.startsWith('/indicators/base/low/')) headers[privateHeaders[field]] = replacement;
    };
    await closedArtifact(id, principal);
    assert.deepEqual(fs.readFileSync(file), originalBytes);
    assert.deepEqual(state.inputs, originalInputs);
  });
}
for (const field of ['sourceJoinId', 'privateResultGeneration', 'privateResultRevision']) {
  test('fresh private source cannot fill missing original ' + field, async () => {
    const { id, principal, state } = await privateJob();
    delete state.inputs.find(input => input.path.startsWith('/indicators/base/low/'))[field];
    await closedArtifact(id, principal);
  });
}
test('fresh private source cannot reconstruct entirely absent original private origin', async () => {
  options.privateResult = true; options.derivedSource = true; options.omitOriginHeaders = true;
  const principal = await f.principal('token-a');
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, principal);
  await f.queues.get('customizedComputation').run(id);
  options.omitOriginHeaders = false;
  await closedArtifact(id, principal);
});
test('unchanged private binding retains historical values and logs after value edits and additional rights', async () => {
  const { id, principal, dto } = await privateJob();
  f.values.a = null; f.grants.A.push('b');
  const current = await f.engine.getCustomizableIndicatorComputation(id, principal);
  assert.equal(current.result_geoJSON_base64, dto.result_geoJSON_base64);
  assert.deepEqual(current.logs, dto.logs);
  assert.equal((await f.engine.getCustomizableIndicatorComputationJobOverview(principal)).length, 1);
});
test('a new private run uses R2 while the R1 artifact stays closed', async () => {
  const { id, principal } = await privateJob();
  options.mutateHeaders = (headers, url) => {
    if (url.startsWith('/indicators/base/low/')) {
      headers[privateHeaders.generation] = '4';
      headers[privateHeaders.revision] = '00000000-0000-4000-8000-000000000004';
    }
  };
  f.values.a = 5;
  await closedArtifact(id, principal);
  const next = await f.engine.postCustomizableIndicatorComputation(f.customInput, principal);
  await f.queues.get('customizedComputation').run(next);
  const dto = await f.engine.getCustomizableIndicatorComputation(next, principal);
  assert.equal(JSON.parse(Buffer.from(dto.result_geoJSON_base64, 'base64')).features[0].properties['DATE_2026-01-01'], 10);
  assert.deepEqual((await f.engine.getCustomizableIndicatorComputationJobOverview(principal)).map(job => job.jobId), [next]);
});

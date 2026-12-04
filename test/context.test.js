'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixture } = require('./support/runtime');
const progress = require('../service/ProgressHelperService');
let f, options, restore;
test.beforeEach(async () => { options = {}; f = await fixture(options); });
test.afterEach(async () => { await f.close(); if (restore) { restore(); restore = undefined; } });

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

function restart() {
  const Module = require('node:module');
  const load = Module._load;
  const cached = Object.entries(require.cache).filter(([key]) => key.includes('/service/') || key.includes('\\service\\'));
  const workers = [...f.queues.values()].map(queue => [queue, queue.worker]);
  restore = () => {
    for (const key of Object.keys(require.cache)) if (key.includes('/service/') || key.includes('\\service\\')) delete require.cache[key];
    for (const [key, value] of cached) require.cache[key] = value;
    for (const [queue, worker] of workers) queue.worker = worker;
  };
  for (const queue of f.queues.values()) queue.reload();
  for (const key of Object.keys(require.cache)) if (key.includes('/service/') || key.includes('\\service\\')) delete require.cache[key];
  Module._load = function(name, ...args) {
    return name === 'bee-queue' ? class { constructor(type) { return f.queues.get(type); } } : load.call(this, name, ...args);
  };
  try { f.engine = require('../service/ScriptEngineService'); }
  finally { Module._load = load; }
  f.contexts = require('../service/ExecutionContextService');
  f.principal = token => f.contexts.authenticate('Bearer ' + token);
}

test('completed private artifacts survive restart with fresh owner and current revision checks', async () => {
  const { id, dto } = await privateJob();
  const child = require('node:child_process').spawn(process.execPath, ['-e', `
    const Module = require('node:module');
    let bytes = '';
    process.stdin.on('data', chunk => bytes += chunk);
    process.stdin.on('end', async () => {
      try {
        const queued = JSON.parse(bytes);
        const load = Module._load;
        Module._load = function(name, ...args) {
          return name === 'bee-queue' ? class { process() {} async getJob() { return queued; } } : load.call(this, name, ...args);
        };
        require('kommonitor-keycloak-helper').introspectToken = async () => ({ active: true, sub: 'A', exp: Date.now()/1000 + 60, realm_access: { roles: [process.env.KOMMONITOR_ADMIN_ROLENAME] } });
        const engine = require('./service/ScriptEngineService');
        const contexts = require('./service/ExecutionContextService');
        const principal = await contexts.authenticate('Bearer token-a-fresh');
        process.stdout.write(JSON.stringify(await engine.getCustomizableIndicatorComputation(queued.id, principal)));
      } catch (_) { process.stderr.write('Fresh process read failed'); process.exitCode = 1; }
    });
  `], { cwd: require('node:path').resolve(__dirname, '..'), stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.on('data', chunk => output += chunk);
  child.stderr.on('data', chunk => errors += chunk);
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  child.stdin.end(JSON.stringify({ id, ...f.queues.get('customizedComputation').persisted.get(id) }));
  assert.equal(await exited, 0, errors);
  assert.equal(JSON.parse(output).result_geoJSON_base64, dto.result_geoJSON_base64);
  restart();
  const principal = await f.principal('token-a-fresh');
  const restored = await f.engine.getCustomizableIndicatorComputation(id, principal);
  assert.equal(restored.result_geoJSON_base64, dto.result_geoJSON_base64);
  assert.deepEqual(restored.logs, dto.logs);
  assert.equal((await f.engine.getCustomizableIndicatorComputationJobOverview(principal)).length, 1);
  const foreign = await f.principal('token-b');
  await assert.rejects(() => f.engine.getCustomizableIndicatorComputation(id, foreign), error => error.status === 404);
  options.mutateHeaders = (headers, url) => { if (url.startsWith('/indicators/base/low/')) headers[privateHeaders.revision] = '00000000-0000-4000-8000-000000000004'; };
  await closedArtifact(id, principal);
});

test('restarted waiting personal jobs never execute or become visible without original bearer', async () => {
  const id = await f.engine.postCustomizableIndicatorComputation(f.customInput, await f.principal('token-a'));
  restart();
  await assert.rejects(() => f.queues.get('customizedComputation').run(id), /Processing failed/);
  assert.equal(f.calls.length, 0);
  await closedArtifact(id, await f.principal('token-a-fresh'));
});

for (const mutation of ['queue-owner', 'queue-inputs', 'queue-status', 'archive-id', 'archive-age', 'missing-archive']) {
  test('restart closes inconsistent or expired completion ' + mutation, async () => {
    const { id, state } = await privateJob();
    const queueJob = f.queues.get('customizedComputation').persisted.get(id);
    const archive = progress.file('archive.json', state);
    if (mutation === 'queue-owner') queueJob.data.origin.owner = 'B';
    if (mutation === 'queue-inputs') queueJob.data.origin.inputs = [];
    if (mutation === 'queue-status') queueJob.status = 'waiting';
    if (mutation === 'missing-archive') fs.unlinkSync(archive);
    if (mutation.startsWith('archive-')) {
      const record = JSON.parse(fs.readFileSync(archive));
      if (mutation === 'archive-id') record.queueId = '999999';
      else record.createdAt = Date.now() - 302400001;
      fs.writeFileSync(archive, JSON.stringify(record));
    }
    restart();
    await closedArtifact(id, await f.principal('token-a-fresh'));
  });
}

test('restart rechecks revoked source access before returning results or logs', async () => {
  const { id } = await privateJob();
  restart();
  f.grants.A = [];
  await closedArtifact(id, await f.principal('token-a-fresh'));
});

test('expired disk archives from another process are removed by normal cleanup', async () => {
  const { state } = await privateJob();
  const archive = progress.file('archive.json', state);
  const record = JSON.parse(fs.readFileSync(archive));
  record.createdAt = Date.now() - 302400001;
  fs.writeFileSync(archive, JSON.stringify(record));
  restart();
  require('../service/JobArchiveService').cleanup();
  assert.equal(fs.existsSync(archive), false);
});

test('completed default URL references also survive restart without persisting request contents or bearer', async () => {
  const principal = await f.principal('token-a');
  const id = await f.engine.postDefaultIndicatorComputation(f.defaultInput, principal);
  const queue = f.queues.get('defaultComputation');
  await queue.run(id);
  const old = await f.engine.getDefaultIndicatorComputation(id, principal);
  const state = f.contexts.origin(queue.jobs.get(id), 'defaultComputation');
  const bytes = progress.readFile('archive.json', state);
  assert.ok(!/token-a|Bearer|customProcessProperties|defaultProcessProperties/.test(bytes));
  restart();
  const current = await f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh'));
  assert.deepEqual(current.result_urls, old.result_urls);
  assert.deepEqual(current.logs, old.logs);
});

test('credential-free failure phase and category survive restart for the currently authorized owner', async () => {
  const persister = require('../service/KomMonitorIndicatorPersistanceService');
  const original = persister.putIndicatorForSpatialUnits;
  persister.putIndicatorForSpatialUnits = async () => { throw Object.assign(new Error('Bearer forbidden-error-token password=forbidden-password'), { status: 502, config: { secret: 'forbidden-config' } }); };
  let id;
  try {
    id = await f.engine.postDefaultIndicatorComputation(f.defaultInput, await f.principal('token-a'));
    await assert.rejects(() => f.queues.get('defaultComputation').run(id), /Processing failed/);
  } finally { persister.putIndicatorForSpatialUnits = original; }
  const first = await f.engine.getDefaultIndicatorComputation(id, await f.principal('token-a-fresh'));
  assert.equal(first.error, 'persistence / source-unavailable. A required data service is unavailable. Retry when it is available.');
  assert.ok(first.logs.some(log => log.message.includes('controlled-private-job-log-a')));
  assert.ok(!/forbidden-error-token|forbidden-password|forbidden-config|Bearer/.test(JSON.stringify(first)));
  const server = require('../index').listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/processing/script-engine/defaultIndicatorComputation/' + id;
    const response = await fetch(url, { headers: { Authorization: 'Bearer token-a-fresh' } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(typeof body.error, 'string');
    assert.equal(body.error, first.error);
    assert.ok(!/forbidden-error-token|forbidden-password|forbidden-config|Bearer/.test(JSON.stringify(body)));
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer token-b' } })).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); }
  restart();
  const owner = await f.principal('token-a-fresh');
  const restored = await f.engine.getDefaultIndicatorComputation(id, owner);
  assert.deepEqual(restored.error, first.error);
  assert.deepEqual(restored.logs, first.logs);
  const foreign = await f.principal('token-b');
  await assert.rejects(() => f.engine.getDefaultIndicatorComputation(id, foreign), error => error.status === 404);
  f.grants.A = [];
  await assert.rejects(() => f.engine.getDefaultIndicatorComputation(id, owner), error => error.status === 404);
});

test('pinned Bee-Queue primitives preserve terminal origin while duplicate save clears the id', async () => {
  const Job = require('bee-queue/lib/job');
  const Queue = require('bee-queue');
  const writes = [];
  const multi = {};
  for (const name of ['lrem', 'srem', 'hset', 'sadd', 'publish']) multi[name] = (...args) => { writes.push([name, ...args]); return multi; };
  multi.exec = callback => callback(null, []);
  const queue = { toKey: name => 'isolated:' + name, settings: {}, client: { multi: () => multi } };
  const job = new Job(queue, 'original-id', { origin: { owner: 'A', contextId: 'bound-context' } });
  job.data.origin.inputs = [{ path: '/bound-source' }];
  await Queue.prototype._finishJob.call(queue, null, 'completed', job);
  const stored = writes.find(row => row[0] === 'hset');
  assert.equal(stored[2], 'original-id');
  assert.deepEqual(JSON.parse(stored[3]).data.origin.inputs, [{ path: '/bound-source' }]);
  await job._save(async args => { assert.equal(args[0], 'addJob'); return null; });
  assert.equal(job.id, null);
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

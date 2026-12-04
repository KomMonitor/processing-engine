'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const helper = require('kommonitor-keycloak-helper');
const contexts = require('../service/ExecutionContextService');
const fetcher = require('../service/KomMonitorDataFetcherService');
const runner = require('../service/ScriptRunnerService');

async function withWorker(t, code, check) {
  process.env.KOMMONITOR_ADMIN_ROLENAME = 'test-role';
  t.mock.method(helper, 'introspectToken', async () => ({
    active: true, sub: 'test-user', exp: Math.floor(Date.now() / 1000) + 600,
    realm_access: { roles: ['test-role'] }
  }));
  const principal = await contexts.authenticate('Bearer test-token');
  process.env.PE_ALLOWED_SCRIPT_DIGESTS = JSON.stringify({ test: createHash('sha256').update(code).digest('hex') });
  await contexts.withUnqueuedDefaultComputation({}, principal, async () => {
    const worker = await runner.open(code, 'test', principal);
    try { await check(worker, principal); }
    finally { worker.close(); }
  });
}

test('script worker receives the configured OpenRouteService URL', async t => {
  const url = 'https://routing.example.test';
  process.env.OPEN_ROUTE_SERVICE_URL = url;
  await withWorker(t, 'exports.computeIndicator = () => process.env.OPEN_ROUTE_SERVICE_URL;', async worker => {
    assert.equal(await worker.call('computeIndicator', []), url);
  });
});

test('script worker receives a read error when the principal expires during a read', async t => {
  const code = `const dm = require('../service/KomMonitorDataFetcherService');
    exports.computeIndicator = async () => {
      try { await dm.fetchSpatialUnitsMetadata(); }
      catch (error) { return error.message; }
    };`;
  await withWorker(t, code, async (worker, principal) => {
    t.mock.method(fetcher, 'fetchSpatialUnitsMetadata', async () => {
      t.mock.method(Date, 'now', () => principal.expiresAt);
      throw Error('Read failed');
    });
    assert.equal(await worker.call('computeIndicator', []), 'Script data request failed');
  });
});

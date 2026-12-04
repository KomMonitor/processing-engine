'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./support/runtime');
let f, server, base;
const requestPrincipals = [];
test.before(async () => {
  f = await fixture();
  const original = f.contexts.middleware;
  f.contexts.middleware = (req, res, next) => original(req, res, () => { requestPrincipals.push(req.executionPrincipal); next(); });
  const app = require('../index');
  f.contexts.middleware = original;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { await new Promise(resolve => server.close(resolve)); await f.close(); });
const paths = ['/script-engine/defaultIndicatorComputation', '/script-engine/customizableIndicatorComputation',
  '/script-engine/defaultIndicatorComputation/health', '/script-engine/customizableIndicatorComputation/health',
  '/script-engine/defaultIndicatorComputation/1', '/script-engine/customizableIndicatorComputation/1'];
for (const path of paths) test('GET authentication covers ' + path, async () => {
  const response = await fetch(base + path);
  assert.equal(response.status, 401);
});
for (const prefix of ['/script-engine', '/processing/script-engine']) {
  test('CORS preflight allows authenticated POST on ' + prefix, async () => {
    const url = base + prefix + '/defaultIndicatorComputation';
    const response = await fetch(url, { method: 'OPTIONS', headers: {
      Origin: 'https://client.test', 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization'
    } });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.match(response.headers.get('access-control-allow-methods'), /\bPOST\b/);
    assert.match(response.headers.get('access-control-allow-headers'), /\bauthorization\b/i);
    assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  });
}
for (const token of ['not-active', 'expired', 'no-subject', 'no-role']) test('invalid GET identity is rejected, ' + token, async () => {
  const info = { active: true, sub: 'A', exp: Math.floor(Date.now() / 1000) + 300, realm_access: { roles: ['configured-service-role'] } };
  if (token === 'not-active') info.active = false;
  if (token === 'expired') info.exp = Math.floor(Date.now() / 1000) - 1;
  if (token === 'no-subject') delete info.sub;
  if (token === 'no-role') info.realm_access.roles = [];
  f.tokens.set(token, info);
  const response = await fetch(base + paths[0], { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(response.status, token === 'no-role' ? 403 : 401);
});
test('POST requires authentication before queue creation', async () => {
  const response = await fetch(base + paths[0], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f.defaultInput) });
  assert.equal(response.status, 401);
  assert.equal(f.queues.get('defaultComputation').jobs.size, 0);
});
test('actual API route retains authenticated caller with configured role and no admin shortcut', async () => {
  const endpoint = base + '/processing' + paths[1];
  const response = await fetch(endpoint, { method: 'POST', headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' }, body: JSON.stringify(f.customInput) });
  assert.equal(response.status, 201, await response.text());
  const id = response.headers.get('location');
  assert.ok(id);
  await f.queues.get('customizedComputation').run(id);
  const own = await fetch(endpoint + '/' + id, { headers: { Authorization: 'Bearer token-a-fresh' } });
  assert.equal(own.status, 200);
  const result = await own.json();
  assert.ok(result.result_geoJSON_base64);
  assert.ok(!JSON.stringify(result).includes('contextId'));
  const foreign = await fetch(endpoint + '/' + id, { headers: { Authorization: 'Bearer token-b' } });
  assert.equal(foreign.status, 404);
});
test('private tmp files are not statically served through either documented prefix', async () => {
  for (const path of ['/tmp/progress.json', '/processing/tmp/progress.json']) assert.equal((await fetch(base + path)).status, 404);
});
test('documented processing prefix also requires authentication', async () => {
  assert.equal((await fetch(base + '/processing' + paths[0])).status, 401);
});
test('the HTTP request credential is released after its response', async () => {
  const response = await fetch(base + '/processing' + paths[0], { headers: { Authorization: 'Bearer token-a' } });
  assert.equal(response.status, 200); await response.json();
  assert.throws(() => f.contexts.config(requestPrincipals.at(-1)), error => error.status === 401);
});

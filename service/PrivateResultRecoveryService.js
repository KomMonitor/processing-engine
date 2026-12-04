'use strict';

if (require.main === module) {
  const { Console } = require('node:console');
  const { Writable } = require('node:stream');
  // The shared calculation helpers log feature details. This standalone process
  // sends only the response through its private output pipe.
  const discard = new Writable({ write(_chunk, _encoding, done) { done(); } });
  globalThis.console = new Console({ stdout: discard, stderr: discard });
}

const contexts = require('./ExecutionContextService');
const execution = require('./ScriptExecutionHelperService');
const persistence = require('./KomMonitorIndicatorPersistanceService');

const maxRequestBytes = 1024 * 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 255;

// The operator supplies the Prepare result directly from the internal DM process.
// This function never runs in the HTTP or queue processing path.
async function prepare({ target, input, actorAuthorization } = {}) {
  if (!target || !input || !uuid.test(target.ticketId) || !uuid.test(target.pendingRevision) ||
      !Number.isSafeInteger(target.generation) || target.generation < 0 ||
      ![target.indicatorId, target.spatialUnitId, target.spatialUnitName,
        target.actorSubject, target.ownerId, input.scriptId].every(text) ||
      !Array.isArray(target.permissions) || !target.permissions.every(text) ||
      !Array.isArray(target.targetTimes) || !Array.isArray(input.targetDates) ||
      !Array.isArray(input.baseIndicatorIds) || !Array.isArray(input.georesourceIds) ||
      !Array.isArray(input.defaultProcessProperties) ||
      typeof input.useAggregationForHigherSpatialUnits !== 'boolean') {
    throw contexts.failure(400, 'Invalid private recovery preparation');
  }
  const principal = await contexts.authenticate(actorAuthorization);
  return contexts.withUnqueuedDefaultComputation(input, principal, async () => {
    const body = await execution.prepareDefaultComputationPut(target.spatialUnitId, target);
    // The producer token is short-lived. Fetch it only after the computation.
    return { body, producerAuthorization: await persistence.producerAuthorization() };
  });
}

async function readInvocation(stream) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxRequestBytes) throw contexts.failure(413, 'Private recovery request too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (_) {
    throw contexts.failure(400, 'Invalid private recovery preparation');
  }
}

module.exports = { prepare };

// Stdin and stdout are private pipes owned by the operator. Never log the input,
// prepared body, producer token, or upstream exception.
if (require.main === module) {
  readInvocation(process.stdin).then(prepare).then(
    result => process.stdout.write(JSON.stringify(result) + '\n'),
    error => {
      process.stdout.write(JSON.stringify({ status: error.status || 500 }) + '\n');
      process.exitCode = 1;
    }
  );
}

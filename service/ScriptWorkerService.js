'use strict';
// Only explicitly digest-bound scripts are accepted by the parent. This is process
// isolation and a context bridge, not a security sandbox for arbitrary uploaded code.
const Module = require('node:module');
const path = require('node:path');
const filename = path.resolve(process.argv[2]);
const originalLoad = Module._load;
const pending = new Map();
let sequence = 0;
function log(level, args) {
  const message = args.map(value => typeof value === 'string' ? value : 'Processing message').join(' ').slice(0, 2000);
  if (process.connected) process.send({ kind: 'log', level, message });
}
console.log = (...args) => log('INFO', args);
console.info = (...args) => log('INFO', args);
console.warn = (...args) => log('ERROR', args);
console.error = (...args) => log('ERROR', args);
function read(method, args, url) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    process.send({ kind: 'read', id, method, args, url });
  });
}
const client = { get: async url => ({ status: 200, data: await read('axios.get', [], url) }) };
client.create = () => client;
const methods = ['fetchScriptCodeById', 'fetchSpatialUnitById', 'fetchSpatialUnitsMetadata', 'fetchAvailableSpatialUnits',
  'fetchTargetSpatialUnitAndHigher', 'fetchGeoresourceById', 'fetchGeoresourceMetadataById', 'fetchGeoresourcesByIds',
  'fetchIndicatorById', 'fetchIndicatorMetadataById', 'fetchIndicatorsByIds'];
const fetcher = Object.fromEntries(methods.map(method => [method, (...args) => read(method, args)]));
// Legacy RNK bytes import fs without using it. Resolve the import without exposing
// any filesystem API. Even a caught attempt invalidates the parent's provenance.
const unavailableFilesystem = new Proxy(Object.freeze(Object.create(null)), {
  get() {
    if (process.connected) process.send({ kind: 'violation' });
    throw Error('Unbound script dependency');
  }
});
Module._load = function(request, parent, isMain) {
  const directScript = parent?.filename === filename;
  if (directScript && ['fs', 'node:fs'].includes(request)) return unavailableFilesystem;
  if (directScript && request === 'axios') return client;
  if (directScript && /(?:^|\/)KomMonitorDataFetcherService(?:\.js)?$/.test(request)) return fetcher;
  if (directScript && (request === 'kmhelper' || /(?:^|\/)KmHelper$/.test(request))) {
    const helper = originalLoad.call(this, path.join(__dirname, '../resources/KmHelper'), parent, isMain);
    return { ...helper, log: (...args) => log('INFO', args), logError: (...args) => log('ERROR', args) };
  }
  if (directScript && !['@turf/turf', 'jStat', 'node:buffer', 'node:util', 'node:path'].includes(request)) {
    throw Error('Unbound script dependency');
  }
  return originalLoad.call(this, request, parent, isMain);
};
let script;
try { script = require(filename); process.send({ kind: 'ready' }); }
catch (_) { process.send({ kind: 'fatal' }); }
process.on('message', async message => {
  if (message.kind === 'readResult') {
    const item = pending.get(message.id);
    if (item) { pending.delete(message.id); message.error ? item.reject(Error(message.error)) : item.resolve(message.value); }
    return;
  }
  if (message.kind !== 'call') return;
  try {
    if (!script || !['computeIndicator', 'aggregateIndicator'].includes(message.method) || typeof script[message.method] !== 'function') throw Error('Unavailable script method');
    const value = await script[message.method](...message.args);
    process.send({ kind: 'result', id: message.id, value });
  } catch (_) { process.send({ kind: 'result', id: message.id, error: 'Calculation failed' }); }
});

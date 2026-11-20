'use strict';
const axios = require('axios');
const { createHash } = require('node:crypto');
const contexts = require('./ExecutionContextService');
const encryption = require('./EncryptionHelperService');
const part = value => encodeURIComponent(String(value));
const datePath = date => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw contexts.failure(400, 'Invalid date');
  return date.split('-').map(Number).join('/');
};
function baseUrl(base) {
  const allowed = process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET;
  if (!allowed || base.replace(/\/$/, '') !== allowed.replace(/\/$/, '')) throw contexts.failure(403, 'Unbound data source');
  const parsed = new URL(base);
  if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)) throw contexts.failure(403, 'Invalid data source binding');
  return base.replace(/\/$/, '');
}
function featureIds(value, date) {
  if (!value || !Array.isArray(value.features)) throw contexts.failure(502, 'Missing source features');
  const idProperty = process.env.FEATURE_ID_PROPERTY_NAME || 'ID';
  return value.features.map(feature => {
    const id = feature?.properties?.[idProperty];
    if (id === undefined || id === null || String(id) === '') throw contexts.failure(502, 'Missing source identity');
    return { id: String(id), dateProperty: date && Object.hasOwn(feature.properties, 'DATE_' + date) ? 'DATE_' + date : null };
  });
}
function geometryQuery() {
  const name = process.env.GEOMETRY_SIMPLIFICATION_PARAMETER_NAME;
  const value = process.env.GEOMETRY_SIMPLIFICATION_PARAMETER_VALUE;
  return name && value !== undefined ? '?' + part(name) + '=' + part(value) : '';
}
async function read(base, path, principal, kind = 'resource', date, capture = true, boundQuery) {
  const query = boundQuery !== undefined ? boundQuery : kind === 'features' ? geometryQuery() : '';
  const url = baseUrl(base) + path + query;
  principal = contexts.requirePrincipal(principal);
  let response;
  try { response = encryption.decryptAPIResponseIfRequired(await axios.get(url, contexts.config(principal))); }
  catch (_) { throw contexts.failure(502, 'Data source unavailable'); }
  const value = response.data;
  if (value === undefined || value === null) throw contexts.failure(502, 'Missing source content');
  const ids = kind === 'features' ? featureIds(value, date) : [];
  if (capture) contexts.record({ base: baseUrl(base), path, query, kind, date: date || null, ids,
    digest: createHash('sha256').update(JSON.stringify(value)).digest('hex') });
  return value;
}
exports.verifyInputs = async function(inputs, principal) {
  contexts.requirePrincipal(principal);
  for (const input of [...inputs]) {
    const value = await read(input.base, input.path, principal, input.kind, input.date, false, input.query);
    if (input.kind === 'features') {
      const current = new Map(value.features.map(f => [String(f.properties[process.env.FEATURE_ID_PROPERTY_NAME || 'ID']), f]));
      for (const used of input.ids) {
        const feature = current.get(used.id);
        if (!feature || (used.dateProperty && !Object.hasOwn(feature.properties, used.dateProperty))) {
          throw contexts.failure(403, 'Used source contribution unavailable');
        }
      }
    }
  }
};
exports.fetchScriptCodeById = (base, id, context) => read(base, '/process-scripts/' + part(id) + '/scriptCode', context);
exports.fetchSpatialUnitById = (base, id, date, context) => read(base, '/spatial-units/' + part(id) + '/' + datePath(date), context, 'features', date);
exports.fetchSpatialUnitsMetadata = (base, date, context) => read(base, '/spatial-units', context);
exports.fetchGeoresourceById = (base, id, date, context) => read(base, '/georesources/' + part(id) + '/' + datePath(date), context, 'features', date);
exports.fetchGeoresourceMetadataById = (base, id, context) => read(base, '/georesources/' + part(id), context);
exports.fetchIndicatorById = (base, id, date, space, context) => read(base, '/indicators/' + part(id) + '/' + part(space) + '/' + datePath(date), context, 'features', date);
exports.fetchIndicatorMetadataById = (base, id, context) => read(base, '/indicators/' + part(id), context);
exports.fetchAvailableSpatialUnits = async function(base, date, context) {
  const metadata = await exports.fetchSpatialUnitsMetadata(base, date, context);
  const units = new Map();
  for (const unit of metadata) units.set(unit, await exports.fetchSpatialUnitById(base, unit.spatialUnitId, date, context));
  return units;
};
exports.fetchTargetSpatialUnitAndHigher = async function(base, date, name, context) {
  const metadata = await exports.fetchSpatialUnitsMetadata(base, date, context);
  const index = metadata.findIndex(unit => unit.spatialUnitLevel === name);
  if (index < 0) throw contexts.failure(403, 'Target spatial unit unavailable');
  const units = new Map();
  for (const unit of metadata.slice(0, index + 1)) units.set(unit, await exports.fetchSpatialUnitById(base, unit.spatialUnitId, date, context));
  return units;
};
exports.fetchGeoresourcesByIds = async function(base, ids, date, context) {
  const values = new Map();
  for (const id of ids) {
    const metadata = await exports.fetchGeoresourceMetadataById(base, id, context);
    const value = await exports.fetchGeoresourceById(base, id, date, context);
    values.set(metadata.datasetName, value); values.set(metadata.georesourceId, value);
  }
  return values;
};
exports.fetchIndicatorsByIds = async function(base, ids, date, space, context) {
  const values = new Map();
  for (const id of ids) {
    const metadata = await exports.fetchIndicatorMetadataById(base, id, context);
    const value = await exports.fetchIndicatorById(base, id, date, space, context);
    values.set(metadata.indicatorName, value); values.set(metadata.indicatorId, value);
  }
  return values;
};
exports.readScriptRequest = function(url, context) {
  const base = baseUrl(process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET);
  const parsed = new URL(url, base + '/');
  const target = new URL(base);
  if (parsed.origin !== target.origin || (parsed.search && parsed.search !== geometryQuery()) || parsed.hash || parsed.username || parsed.password) throw contexts.failure(403, 'Unbound script request');
  const prefix = target.pathname.replace(/\/$/, '');
  if (!parsed.pathname.startsWith(prefix + '/')) throw contexts.failure(403, 'Unbound script request');
  const path = parsed.pathname.slice(prefix.length);
  const match = path.match(/^\/(?:spatial-units\/[^/]+|georesources\/[^/]+|indicators\/[^/]+\/[^/]+)\/(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (match) return read(base, path, context, 'features', `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`);
  if (!/^\/(?:spatial-units|(?:indicators|georesources)\/[^/]+|process-scripts\/[^/]+\/scriptCode)$/.test(path)) throw contexts.failure(403, 'Unsupported script read');
  return read(base, path, context);
};

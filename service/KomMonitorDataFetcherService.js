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
function isoDate(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
      || !Number(value.slice(0, 4)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw contexts.failure(502, 'Invalid source time binding');
  }
  return value;
}
function records(value, date, includeValues = true) {
  const idProperty = process.env.FEATURE_ID_PROPERTY_NAME || 'ID';
  return value.features.map(feature => {
    const p = feature.properties;
    return { featureId: String(p[idProperty]), recordId: feature.id == null ? (p.fid == null ? null : String(p.fid)) : String(feature.id),
      validStartDate: isoDate(p.validStartDate), validEndDate: isoDate(p.validEndDate), geometryDate: isoDate(date),
      valueTimes: includeValues ? Object.keys(p).filter(key => /^DATE_\d{4}-\d{2}-\d{2}$/.test(key)).map(key => isoDate(key.slice(5))).sort() : [] };
  });
}
function originHeaders(headers = {}) {
  const generation = headers['x-kommonitor-private-result-generation'];
  const revision = headers['x-kommonitor-private-result-revision'];
  const join = headers['x-kommonitor-indicator-join-id'];
  if (join !== undefined && (typeof join !== 'string' || !join.trim() || join.length > 255 || /[\r\n]/.test(join))) {
    throw contexts.failure(502, 'Invalid source join header');
  }
  const binding = { sourceJoinId: join ?? null };
  if (generation === undefined && revision === undefined) return { ...binding, privateResultGeneration: null, privateResultRevision: null };
  if (!/^[1-9]\d*$/.test(String(generation)) || !Number.isSafeInteger(Number(generation))
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(revision))) {
    throw contexts.failure(502, 'Invalid source provenance headers');
  }
  return { ...binding, privateResultGeneration: Number(generation), privateResultRevision: revision };
}
async function read(base, path, principal, kind = 'resource', date, capture = true, boundQuery, details = false) {
  const query = boundQuery !== undefined ? boundQuery : kind === 'features' ? geometryQuery() : '';
  const url = baseUrl(base) + path + query;
  principal = contexts.requirePrincipal(principal);
  const indicator = kind === 'features' && path.match(/^\/indicators\/([^/]+)\//);
  if (capture && indicator && contexts.state()
      && !contexts.state().inputs.some(r => r.path === '/indicators/' + indicator[1])) {
    await read(base, '/indicators/' + indicator[1], principal);
  }
  let response;
  try { response = encryption.decryptAPIResponseIfRequired(await axios.get(url, contexts.config(principal))); }
  catch (_) { throw contexts.failure(502, 'Data source unavailable'); }
  const value = response.data;
  if (value === undefined || value === null) throw contexts.failure(502, 'Missing source content');
  const ids = kind === 'features' ? featureIds(value, date) : [];
  const usedRecords = kind === 'features' ? records(value, date, !!indicator) : [];
  const origin = originHeaders(response.headers);
  if (capture) contexts.record({ base: baseUrl(base), path, query, kind, date: date || null, ids, usedRecords, ...origin,
    digest: createHash('sha256').update(JSON.stringify(value)).digest('hex') }, {
      ...origin, scriptRead: contexts.isScriptRead(),
      codeSha256: /^\/process-scripts\/[^/]+\/scriptCode$/.test(path) && typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null,
      metadata: kind === 'resource' && typeof value === 'object' ? structuredClone(value) : null });
  return details ? { value, origin } : value;
}
exports.verifyInputs = async function(inputs, principal) {
  contexts.requirePrincipal(principal);
  for (const input of [...inputs]) {
    const response = await read(input.base, input.path, principal, input.kind, input.date, false, input.query, true);
    const value = response.value;
    const privateBinding = input.privateResultGeneration != null || input.privateResultRevision != null
      || response.origin.privateResultGeneration != null || response.origin.privateResultRevision != null;
    // Job artifacts retain the exact private source read, never a later replacement.
    if ((input.sourceJoinId && response.origin.sourceJoinId !== input.sourceJoinId)
        || (privateBinding && (!input.sourceJoinId || !input.privateResultRevision
          || input.privateResultGeneration !== response.origin.privateResultGeneration
          || input.privateResultRevision !== response.origin.privateResultRevision))) {
      throw contexts.failure(403, 'Used source provenance unavailable');
    }
    if (input.kind === 'features') {
      const current = new Map(value.features.map(f => [String(f.properties[process.env.FEATURE_ID_PROPERTY_NAME || 'ID']), f]));
      for (const used of input.ids) {
        const feature = current.get(used.id);
        if (!feature || (used.dateProperty && !Object.hasOwn(feature.properties, used.dateProperty))) {
          throw contexts.failure(403, 'Used source contribution unavailable');
        }
      }
      // Compare contributions, never values: additional grants and historical value edits remain valid.
      const available = new Map();
      const key = r => JSON.stringify([r.featureId, r.recordId, r.validStartDate, r.validEndDate]);
      for (const row of records(value, input.date, input.path.startsWith('/indicators/'))) {
        const group = available.get(key(row)) || [];
        group.push(new Set(row.valueTimes)); available.set(key(row), group);
      }
      for (const used of input.usedRecords || []) {
        if (!available.get(key(used))?.some(times => used.valueTimes.every(time => times.has(time)))) {
          throw contexts.failure(403, 'Used source record unavailable');
        }
      }
    }
  }
};
// Build wire provenance from recorded server reads. Unknown routes/bindings fail closed.
exports.privateManifest = function(capture) {
  const sourceMetadata = id => capture.reads.find(r => r.path === '/indicators/' + part(id))?.evidence?.metadata;
  const result = [];
  function source(type, id, space, join, read, selector = 'FEATURE_COLLECTION') {
    const parameters = {};
    if (selector === 'FEATURE_COLLECTION') {
      const query = new URLSearchParams(read.query);
      if ([...query.keys()].some(k => k !== 'simplifyGeometries') || query.getAll('simplifyGeometries').length > 1) {
        throw contexts.failure(403, 'Unbound source selector');
      }
      parameters.simplifyGeometries = query.get('simplifyGeometries') || 'original';
      if (!['original', 'weak', 'medium', 'strong'].includes(parameters.simplifyGeometries)) throw contexts.failure(403, 'Unbound source selector');
    }
    if (type === 'INDICATOR' && (!join?.sourceJoinId || !space)) throw contexts.failure(503, 'Source join binding unavailable');
    if (join?.privateResultState && read.kind === 'features'
        && (join.privateResultState !== 'ACTIVE' || !read.evidence?.privateResultRevision)) {
      throw contexts.failure(502, 'Source provenance unavailable');
    }
    return { resourceType: type, resourceId: id, sourceJoinId: type === 'INDICATOR' ? join.sourceJoinId : null,
      spatialUnitId: space || null, readMode: read.date ? 'DATED' : 'UNDATED',
      date: read.date ? Object.fromEntries(['year', 'month', 'day'].map((k, i) => [k, Number(read.date.split('-')[i])])) : null,
      selector: { type: selector, parameters }, usedRecords: read.usedRecords,
      privateResultGeneration: read.evidence?.privateResultGeneration ?? null,
      privateResultRevision: read.evidence?.privateResultRevision ?? null };
  }
  for (const read of capture.reads) {
    if (read.evidence?.scriptRead && read.evidence.metadata?.regionalReferenceValues?.length) {
      throw contexts.failure(403, 'Unbound regional metadata contribution');
    }
    const segments = read.path.split('/').slice(1).map(decodeURIComponent);
    const [kind, id, space] = segments;
    if (read.kind === 'features') {
      if (kind === 'indicators') {
        const join = sourceMetadata(id)?.applicableSpatialUnits?.find(j => j.spatialUnitId === space);
        result.push(source('INDICATOR', id, space, { ...join, sourceJoinId: read.evidence?.sourceJoinId }, read));
      } else if (kind === 'spatial-units') result.push(source('SPATIAL_UNIT', id, id, null, read));
      else if (kind === 'georesources') {
        const meta = capture.reads.find(r => r.path === '/georesources/' + part(id))?.evidence?.metadata;
        result.push(source('GEORESOURCE', id, meta?.spatialUnitId || null, null, read));
      } else throw contexts.failure(403, 'Unbound source resource');
    } else if (kind === 'process-scripts' && segments[2] === 'scriptCode') {
      if (!capture.codes.some(c => c.resourceId === id && c.sha256 === read.evidence?.codeSha256)) {
        throw contexts.failure(403, 'Unbound script source');
      }
      result.push(source('PROCESS_SCRIPT', id, null, null, read, 'RESOURCE'));
    } else if (kind === 'spatial-units' && segments.length === 1 && Array.isArray(read.evidence?.metadata)) {
      for (const unit of [...read.evidence.metadata].sort((a, b) => a.spatialUnitId < b.spatialUnitId ? -1 : a.spatialUnitId > b.spatialUnitId ? 1 : 0)) {
        result.push(source('SPATIAL_UNIT', unit.spatialUnitId, unit.spatialUnitId, null, read, 'RESOURCE'));
      }
    } else if (kind === 'georesources' && segments.length === 2) {
      result.push(source('GEORESOURCE', id, read.evidence?.metadata?.spatialUnitId || null, null, read, 'RESOURCE'));
    } else if (kind === 'indicators' && segments.length === 2) {
      // The target policy is an authorized output binding, not an input contribution.
      if (id === capture.input.targetIndicatorId && !read.evidence?.scriptRead) continue;
      const values = capture.reads.filter(r => r.kind === 'features' && r.path.startsWith('/indicators/' + part(id) + '/'));
      if (!values.length) throw contexts.failure(503, 'Source metadata binding unavailable');
      const seen = new Set();
      for (const value of values) {
        const space = decodeURIComponent(value.path.split('/')[3]);
        if (seen.has(space)) continue;
        seen.add(space);
        result.push(source('INDICATOR', id, space, { sourceJoinId: value.evidence?.sourceJoinId }, read, 'RESOURCE'));
      }
    } else throw contexts.failure(403, 'Unbound source resource');
  }
  if (result.length > 256 || result.reduce((n, s) => n + s.usedRecords.length, 0) > 100000) throw contexts.failure(413, 'Private result limits exceeded');
  return result;
};
exports.originHeaders = originHeaders;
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
// V6 names are unique only within a mandant. An exact resource ID takes priority.
function resolveSpatialUnit(metadata, selector) {
  if (!Array.isArray(metadata) || typeof selector !== 'string' || !selector) throw contexts.failure(403, 'Target spatial unit unavailable');
  const ids = new Set();
  for (const unit of metadata) {
    if (!unit || typeof unit.spatialUnitId !== 'string' || !unit.spatialUnitId || ids.has(unit.spatialUnitId)) {
      throw contexts.failure(502, 'Inconsistent spatial unit metadata');
    }
    ids.add(unit.spatialUnitId);
  }
  const exact = metadata.find(unit => unit.spatialUnitId === selector);
  if (exact) return exact;
  const named = metadata.filter(unit => unit.spatialUnitLevel === selector);
  if (named.length !== 1) throw contexts.failure(403, 'Target spatial unit unavailable or ambiguous');
  return named[0];
}
exports.resolveSpatialUnit = resolveSpatialUnit;
exports.fetchTargetSpatialUnitAndHigher = async function(base, date, selector, context) {
  const metadata = await exports.fetchSpatialUnitsMetadata(base, date, context);
  const lowest = resolveSpatialUnit(metadata, selector);
  const byId = new Map(metadata.map(unit => [unit.spatialUnitId, unit]));
  const memberships = unit => {
    const value = unit.hierarchies === undefined ? [] : unit.hierarchies;
    if (!Array.isArray(value)) throw contexts.failure(502, 'Inconsistent spatial hierarchy');
    return value;
  };
  const roots = memberships(lowest);
  const hierarchyIds = new Set();
  const selected = new Map();
  // Validate complete originating chains first. Do not traverse other memberships
  // of an upper node or fall back to the catalog prefix when a binding is missing.
  for (const root of roots) {
    if (!root || typeof root.hierarchyId !== 'string' || !root.hierarchyId || hierarchyIds.has(root.hierarchyId)) {
      throw contexts.failure(502, 'Inconsistent spatial hierarchy');
    }
    hierarchyIds.add(root.hierarchyId);
    const levels = new Set();
    const members = new Map();
    for (const unit of metadata) {
      const matches = memberships(unit).filter(m => m?.hierarchyId === root.hierarchyId);
      if (matches.length > 1) throw contexts.failure(502, 'Inconsistent spatial hierarchy');
      if (!matches.length) continue;
      const member = matches[0];
      if (!Number.isInteger(member.hierarchyLevel) || member.hierarchyLevel < -2147483648 || member.hierarchyLevel > 2147483647
          || levels.has(member.hierarchyLevel)) throw contexts.failure(502, 'Inconsistent spatial hierarchy');
      levels.add(member.hierarchyLevel); members.set(unit.spatialUnitId, member);
    }
    let current = lowest;
    let position = root;
    const visited = new Set([lowest.spatialUnitId]);
    while (position.nextUpperSpatialUnitId != null) {
      const id = position.nextUpperSpatialUnitId;
      if (typeof id !== 'string' || !id || visited.has(id)) throw contexts.failure(502, 'Inconsistent spatial hierarchy');
      const upper = byId.get(id);
      if (!upper) throw contexts.failure(403, 'Required spatial unit unavailable');
      const link = members.get(id);
      if (!link || link.hierarchyLevel >= position.hierarchyLevel || link.nextLowerSpatialUnitId !== current.spatialUnitId) {
        throw contexts.failure(502, 'Inconsistent spatial hierarchy');
      }
      visited.add(id); selected.set(id, upper); current = upper; position = link;
    }
    if ([...members].some(([id, member]) => member.hierarchyLevel < root.hierarchyLevel && !visited.has(id))) {
      throw contexts.failure(502, 'Incomplete spatial hierarchy');
    }
  }
  const units = new Map();
  // Stable upper-resource order and the original lowest-last standard result URL.
  const ordered = [...selected.values()].sort((a, b) => a.spatialUnitId < b.spatialUnitId ? -1 : a.spatialUnitId > b.spatialUnitId ? 1 : 0);
  ordered.push(lowest);
  for (const unit of ordered) units.set(unit, await exports.fetchSpatialUnitById(base, unit.spatialUnitId, date, context));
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
  // The personal DM endpoint returns all authorized validity records. Preserve
  // its undated geometry/record semantics through the same capture and recheck.
  if (/^\/georesources\/[^/]+\/allFeatures$/.test(path)) return read(base, path, context, 'features');
  const match = path.match(/^\/(?:spatial-units\/[^/]+|georesources\/[^/]+|indicators\/[^/]+\/[^/]+)\/(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (match) return read(base, path, context, 'features', `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`);
  if (!/^\/(?:spatial-units|(?:indicators|georesources)\/[^/]+|process-scripts\/[^/]+\/scriptCode)$/.test(path)) throw contexts.failure(403, 'Unsupported script read');
  return read(base, path, context);
};

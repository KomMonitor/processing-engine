'use strict';
const fetcher = require('./KomMonitorDataFetcherService');
const persister = require('./KomMonitorIndicatorPersistanceService');
const progress = require('./ProgressHelperService');
const contexts = require('./ExecutionContextService');
const runner = require('./ScriptRunnerService');
const KmHelper = require('kmhelper');
const source = () => process.env.KOMMONITOR_DATA_MANAGEMENT_URL_GET;

// Preserve the existing per-feature, per-date append behavior and KmHelper NoData semantics.
function append(existing, next, date) {
  if (!existing) return next;
  const values = new Map(next.features.map(feature => [KmHelper.getSpatialUnitFeatureIdValue(feature), KmHelper.getIndicatorValue(feature, date)]));
  existing.features = existing.features.map(feature => KmHelper.setIndicatorValue(feature, date, values.get(KmHelper.getSpatialUnitFeatureIdValue(feature))));
  return existing;
}
function remember(map, unit, result, date) {
  if (!result || result.type !== 'FeatureCollection' || !Array.isArray(result.features)) throw contexts.failure(500, 'Invalid computation result');
  const key = JSON.stringify(unit);
  map.set(key, append(map.get(key), result, date));
}
exports.executeDefaultComputation = async function(job, scriptId, indicatorId, dates, indicatorIds, geoIds, properties, aggregate, principal) {
  principal = contexts.requirePrincipal(principal);
  const code = await fetcher.fetchScriptCodeById(source(), scriptId, principal);
  progress.persistJobProgress(job.id, 'defaultComputation', 20);
  const metadata = await fetcher.fetchIndicatorMetadataById(source(), indicatorId, principal);
  progress.persistJobProgress(job.id, 'defaultComputation', 40);
  const script = await runner.open(code, scriptId, principal);
  const results = new Map();
  try {
    contexts.codeExecuted(scriptId, code);
    for (const date of dates) {
      const georesources = await fetcher.fetchGeoresourcesByIds(source(), geoIds, date, principal);
      const units = await fetcher.fetchTargetSpatialUnitAndHigher(source(), date, metadata.lowestSpatialUnitForComputation, principal);
      if (aggregate) {
        const lowest = [...units].find(([unit]) => unit.spatialUnitLevel === metadata.lowestSpatialUnitForComputation);
        if (!lowest) throw contexts.failure(403, 'Lowest spatial unit unavailable');
        const indicators = await fetcher.fetchIndicatorsByIds(source(), indicatorIds, date, lowest[0].spatialUnitId, principal);
        const value = await script.call('computeIndicator', [date, lowest[1], indicators, georesources, properties]);
        remember(results, lowest[0], value, date);
        for (const [unit, features] of units) {
          if (unit.spatialUnitId === lowest[0].spatialUnitId) continue;
          const higher = await script.call('aggregateIndicator', [date, features, structuredClone(value)]);
          remember(results, unit, higher, date);
        }
      } else {
        for (const [unit, features] of units) {
          const indicators = await fetcher.fetchIndicatorsByIds(source(), indicatorIds, date, unit.spatialUnitId, principal);
          const value = await script.call('computeIndicator', [date, features, indicators, georesources, properties]);
          remember(results, unit, value, date);
        }
      }
      progress.persistJobProgress(job.id, 'defaultComputation', 70);
    }
    await fetcher.verifyInputs(contexts.state().inputs, principal);
    progress.persistJobProgress(job.id, 'defaultComputation', 80);
    const result = await persister.putIndicatorForSpatialUnits(process.env.KOMMONITOR_DATA_MANAGEMENT_URL_CRUD,
      metadata, dates, results, principal);
    progress.persistJobProgress(job.id, 'defaultComputation', 90);
    return result;
  } finally { script.close(); }
};
exports.executeCustomizedComputation = async function(job, scriptId, date, indicatorIds, geoIds, space, properties, principal) {
  principal = contexts.requirePrincipal(principal);
  const code = await fetcher.fetchScriptCodeById(source(), scriptId, principal);
  progress.persistJobProgress(job.id, 'customizedComputation', 20);
  const indicators = await fetcher.fetchIndicatorsByIds(source(), indicatorIds, date, space, principal);
  progress.persistJobProgress(job.id, 'customizedComputation', 30);
  const georesources = await fetcher.fetchGeoresourcesByIds(source(), geoIds, date, principal);
  progress.persistJobProgress(job.id, 'customizedComputation', 40);
  const features = await fetcher.fetchSpatialUnitById(source(), space, date, principal);
  progress.persistJobProgress(job.id, 'customizedComputation', 50);
  const script = await runner.open(code, scriptId, principal);
  try {
    contexts.codeExecuted(scriptId, code);
    const result = await script.call('computeIndicator', [date, features, indicators, georesources, properties]);
    if (!result || result.type !== 'FeatureCollection' || !Array.isArray(result.features)) throw contexts.failure(500, 'Invalid computation result');
    await fetcher.verifyInputs(contexts.state().inputs, principal);
    progress.persistJobProgress(job.id, 'customizedComputation', 90);
    return result;
  } finally { script.close(); }
};

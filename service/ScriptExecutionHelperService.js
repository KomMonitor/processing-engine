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
async function withDefaultComputation(input, principal, reportProgress, consume) {
  const { scriptId, targetIndicatorId: indicatorId, targetDates: dates, baseIndicatorIds: indicatorIds,
    georesourceIds: geoIds, defaultProcessProperties: properties, useAggregationForHigherSpatialUnits: aggregate } = input;
  principal = contexts.requirePrincipal(principal);
  contexts.phase('script-loading');
  const code = await fetcher.fetchScriptCodeById(source(), scriptId, principal);
  reportProgress(20);
  contexts.phase('source-loading');
  const metadata = await fetcher.fetchIndicatorMetadataById(source(), indicatorId, principal);
  reportProgress(40);
  const script = await runner.open(code, scriptId, principal);
  const results = new Map();
  try {
    contexts.codeExecuted(scriptId, code);
    for (const date of dates) {
      contexts.phase('source-loading');
      const georesources = await fetcher.fetchGeoresourcesByIds(source(), geoIds, date, principal);
      const units = await fetcher.fetchTargetSpatialUnitAndHigher(source(), date, metadata.lowestSpatialUnitForComputation, principal);
      if (aggregate) {
        const lowestUnit = fetcher.resolveSpatialUnit([...units.keys()], metadata.lowestSpatialUnitForComputation);
        const lowest = [lowestUnit, units.get(lowestUnit)];
        const indicators = await fetcher.fetchIndicatorsByIds(source(), indicatorIds, date, lowest[0].spatialUnitId, principal);
        contexts.phase('computation');
        const value = await script.call('computeIndicator', [date, lowest[1], indicators, georesources, properties]);
        remember(results, lowest[0], value, date);
        for (const [unit, features] of units) {
          if (unit.spatialUnitId === lowest[0].spatialUnitId) continue;
          const higher = await script.call('aggregateIndicator', [date, features, structuredClone(value)]);
          remember(results, unit, higher, date);
        }
      } else {
        for (const [unit, features] of units) {
          contexts.phase('source-loading');
          const indicators = await fetcher.fetchIndicatorsByIds(source(), indicatorIds, date, unit.spatialUnitId, principal);
          contexts.phase('computation');
          const value = await script.call('computeIndicator', [date, features, indicators, georesources, properties]);
          remember(results, unit, value, date);
        }
      }
      reportProgress(70);
    }
    contexts.phase('verification');
    await fetcher.verifyInputs(contexts.state().inputs, principal);
    reportProgress(80);
    contexts.phase('persistence');
    return await consume(metadata, results, principal);
  } finally { script.close(); }
}

exports.executeDefaultComputation = async function(job, scriptId, indicatorId, dates, indicatorIds, geoIds, properties, aggregate, principal) {
  const input = { scriptId, targetIndicatorId: indicatorId, targetDates: dates, baseIndicatorIds: indicatorIds,
    georesourceIds: geoIds, defaultProcessProperties: properties, useAggregationForHigherSpatialUnits: aggregate };
  const reportProgress = value => progress.persistJobProgress(job.id, 'defaultComputation', value);
  return withDefaultComputation(input, principal, reportProgress, async (metadata, results, authenticated) => {
    const result = await persister.putIndicatorForSpatialUnits(process.env.KOMMONITOR_DATA_MANAGEMENT_URL_CRUD,
      metadata, dates, results, authenticated);
    reportProgress(90);
    return result;
  });
};

// Prepare a single in-memory body using the standard authenticated execution and target policy.
exports.prepareDefaultComputationPut = async function(spatialUnitId, recoveryTarget) {
  const { input, targets } = contexts.privateState();
  if (contexts.state().type !== 'defaultComputation'
      || !targets.some(target => target.indicatorId === input.targetIndicatorId && target.spatialUnitId === spatialUnitId)) {
    throw contexts.failure(403, 'Private target binding unavailable');
  }
  const dates = input.targetDates;
  if (!Array.isArray(dates) || !dates.length || new Set(dates).size !== dates.length) {
    throw contexts.failure(400, 'Exact target dates required');
  }
  if (dates.length > 256) throw contexts.failure(413, 'Private result limits exceeded');
  if (recoveryTarget && (
    recoveryTarget.indicatorId !== input.targetIndicatorId ||
    recoveryTarget.spatialUnitId !== spatialUnitId ||
    recoveryTarget.actorSubject !== contexts.current().sub ||
    contexts.current().executionType !== 'interactive' ||
    !Array.isArray(recoveryTarget.targetTimes) ||
    JSON.stringify([...recoveryTarget.targetTimes].sort()) !== JSON.stringify([...dates].sort())
  )) throw contexts.failure(403, 'Private recovery target binding unavailable');
  return withDefaultComputation(input, contexts.current(), () => {}, (metadata, results, principal) =>
    persister.prepareCompletePrivatePut(metadata, spatialUnitId, dates, results, principal, recoveryTarget));
};
exports.executeCustomizedComputation = async function(job, scriptId, date, indicatorIds, geoIds, space, properties, principal) {
  principal = contexts.requirePrincipal(principal);
  contexts.phase('script-loading');
  const code = await fetcher.fetchScriptCodeById(source(), scriptId, principal);
  progress.persistJobProgress(job.id, 'customizedComputation', 20);
  contexts.phase('source-loading');
  const indicators = await fetcher.fetchIndicatorsByIds(source(), indicatorIds, date, space, principal);
  progress.persistJobProgress(job.id, 'customizedComputation', 30);
  const georesources = await fetcher.fetchGeoresourcesByIds(source(), geoIds, date, principal);
  progress.persistJobProgress(job.id, 'customizedComputation', 40);
  const features = await fetcher.fetchSpatialUnitById(source(), space, date, principal);
  progress.persistJobProgress(job.id, 'customizedComputation', 50);
  const script = await runner.open(code, scriptId, principal);
  try {
    contexts.codeExecuted(scriptId, code);
    contexts.phase('computation');
    const result = await script.call('computeIndicator', [date, features, indicators, georesources, properties]);
    if (!result || result.type !== 'FeatureCollection' || !Array.isArray(result.features)) throw contexts.failure(500, 'Invalid computation result');
    contexts.phase('verification');
    await fetcher.verifyInputs(contexts.state().inputs, principal);
    progress.persistJobProgress(job.id, 'customizedComputation', 90);
    return result;
  } finally { script.close(); }
};

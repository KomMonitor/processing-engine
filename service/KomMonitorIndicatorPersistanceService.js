'use strict';

 // axios os used to execute HTTP requests in a Promise-based manner
 const axios = require("axios");

 const progressHelper = require('./ProgressHelperService');

 const targetDateHelper = require("./TargetDateHelperService");
 const contexts = require('./ExecutionContextService');
 const { createHash, randomUUID } = require('node:crypto');
 const fs = require('node:fs');
 const path = require('node:path');
 const fetcher = require('./KomMonitorDataFetcherService');
 const encryption = require('./EncryptionHelperService');

// RFC8785 uses ECMAScript numbers/string escaping and UTF-16 key ordering.
// Concatenating sorted members is essential: JSON.stringify reorders integer keys.
function canonicalize(value, stack = new Set()) {
  function string(text) {
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = text.charCodeAt(++i);
        if (!(next >= 0xdc00 && next <= 0xdfff)) throw contexts.failure(400, 'Invalid JSON unicode');
      } else if (unit >= 0xdc00 && unit <= 0xdfff) throw contexts.failure(400, 'Invalid JSON unicode');
    }
    return JSON.stringify(text);
  }
  if (typeof value === 'string') return string(value);
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || stack.has(value) || stack.size >= 128) throw contexts.failure(400, 'Invalid JSON value');
  stack.add(value);
  let result;
  if (Array.isArray(value)) {
    const elements = [];
    for (let i = 0; i < value.length; i++) elements.push(canonicalize(value[i], stack));
    result = '[' + elements.join(',') + ']';
  } else {
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) {
      throw contexts.failure(400, 'Invalid JSON object');
    }
    result = '{' + Object.keys(value).sort().map(key => string(key) + ':' + canonicalize(value[key], stack)).join(',') + '}';
  }
  stack.delete(value);
  return result;
}
function outputDigest(indicatorId, targetSpatialUnitId, body) {
  const indicatorData = { ...body }; delete indicatorData.privateResult;
  return createHash('sha256').update(canonicalize({ indicatorId, targetSpatialUnitId, indicatorData })).digest('hex');
}
async function producerAuthorization() {
  try {
    const client = process.env.PRIVATE_RESULT_PRODUCER_CLIENT_ID;
    const subject = process.env.PRIVATE_RESULT_PRODUCER_SUBJECT;
    const audience = process.env.PRIVATE_RESULT_PRODUCER_AUDIENCE;
    const secretFile = process.env.PRIVATE_RESULT_PRODUCER_SECRET_FILE;
    const transport = process.env.KEYCLOAK_AUTH_SERVER_URL;
    const auth = new URL(transport);
    const realm = process.env.KEYCLOAK_REALM;
    // Transport addresses may be internal; the authenticated issuer is a separate
    // fixed public identity. Never derive it from a caller or a token payload.
    const issuer = process.env.PRIVATE_RESULT_PRODUCER_ISSUER;
    const issuerUrl = new URL(issuer);
    if (client !== 'kommonitor-private-result-pe' || !subject || !audience || !realm
        || !secretFile || !path.isAbsolute(secretFile) || !['http:', 'https:'].includes(auth.protocol)
        || auth.username || auth.password || /[\s?#]/.test(transport)
        || realm === '.' || realm === '..' || /[\s/\\?#]/.test(realm)
        || !['http:', 'https:'].includes(issuerUrl.protocol) || issuerUrl.username || issuerUrl.password
        || /[\s?#]/.test(issuer) || issuerUrl.href !== issuer
        || !issuerUrl.pathname.endsWith('/realms/' + encodeURIComponent(realm))) throw Error();
    const stat = fs.lstatSync(secretFile);
    if (!stat.isFile() || stat.size < 1 || stat.size > 4096 || (process.platform !== 'win32' && (stat.mode & 0o077))) throw Error();
    const secret = fs.readFileSync(secretFile, 'utf8').trim();
    if (!secret) throw Error();
    const transportRealm = auth.href.replace(/\/$/, '') + '/realms/' + encodeURIComponent(realm);
    const tokenConfig = {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 5000, maxRedirects: 0,
        maxContentLength: 131072, maxBodyLength: 8192 };
    const response = await axios.post(transportRealm + '/protocol/openid-connect/token',
      new URLSearchParams({ grant_type: 'client_credentials', client_id: client, client_secret: secret }).toString(), tokenConfig);
    const token = response.data?.access_token;
    if (typeof token !== 'string' || !token || /\s/.test(token) || response.data.token_type?.toLowerCase() !== 'bearer'
        || !Number.isFinite(response.data.expires_in) || response.data.expires_in <= 0 || response.data.expires_in > 120) throw Error();
    // Use existing Keycloak introspection with bounded, nonlogging transport. The
    // pinned helper's introspection has no timeout and logs raw Axios failures.
    const info = (await axios.post(transportRealm + '/protocol/openid-connect/token/introspect',
      new URLSearchParams({ token, client_id: client, client_secret: secret }).toString(), tokenConfig)).data;
    const now = Date.now() / 1000;
    if (info?.active !== true || info.sub !== subject || info.iss !== issuer
        || (info.azp || info.client_id) !== client || (info.azp && info.client_id && info.azp !== info.client_id)
        || !Number.isFinite(info.exp) || info.exp <= now || info.exp > now + 120
        || (info.nbf !== undefined && (!Number.isFinite(info.nbf) || info.nbf > now))
        || !(Array.isArray(info.aud) ? info.aud : [info.aud]).includes(audience)
        || !Array.isArray(info.resource_access?.[audience]?.roles)
        || !info.resource_access[audience].roles.includes('private-result-producer')) throw Error();
    return 'Bearer ' + token;
  } catch (_) { throw contexts.failure(503, 'Private result producer unavailable'); }
}
function preparePrivate(metadata, unit, dates, geojson, context, recoveryTarget) {
  const passedJoin = metadata.applicableSpatialUnits?.find(j => j.spatialUnitId === unit.spatialUnitId);
  const active = contexts.state();
  const capture = active ? contexts.privateState() : null;
  const bound = capture?.targets.filter(t => t.indicatorId === metadata.indicatorId) || [];
  const privateJob = capture?.targets.some(t => t.indicatorId === capture.input.targetIndicatorId);
  const marked = passedJoin?.privateResultGeneration != null || passedJoin?.privateResultState != null;
  const policyPublic = passedJoin ? passedJoin.isPublic : metadata.isPublic;
  const hasPrivateInput = capture?.reads.some(r => r.evidence?.privateResultRevision);
  if (!privateJob && !bound.length && !marked && !hasPrivateInput && policyPublic === true) return null;
  if (!capture || capture.invalid || active.type !== 'defaultComputation' || capture.input.targetIndicatorId !== metadata.indicatorId
      || context !== contexts.current()) throw contexts.failure(403, 'Private execution binding unavailable');
  const target = bound.find(t => t.spatialUnitId === unit.spatialUnitId);
  const executed = capture.codes;
  if (!target || executed.length !== 1 || target.scriptId !== capture.input.scriptId
      || target.scriptId !== executed[0].resourceId || target.sha256 !== executed[0].sha256) {
    throw contexts.failure(503, 'Private target or code binding unavailable');
  }
  const stored = capture.reads.find(r => r.path === '/indicators/' + encodeURIComponent(metadata.indicatorId))?.evidence?.metadata;
  const spatial = capture.reads.find(r => r.path === '/spatial-units')?.evidence?.metadata;
  if (!stored || !Array.isArray(spatial) || !spatial.some(u => u.spatialUnitId === unit.spatialUnitId && u.spatialUnitLevel === unit.spatialUnitLevel)) {
    throw contexts.failure(503, 'Private target policy unavailable');
  }
  const join = stored.applicableSpatialUnits?.find(j => j.spatialUnitId === unit.spatialUnitId);
  if (recoveryTarget) {
    if (recoveryTarget.spatialUnitName !== unit.spatialUnitLevel ||
        (join && (join.privateResultGeneration !== recoveryTarget.generation ||
         !['BLOCKED', 'FAILED'].includes(join.privateResultState)))) {
      throw contexts.failure(409, 'Prepared private target changed');
    }
  } else if (join && (join.privateResultState !== 'ACTIVE' || !Number.isSafeInteger(join.privateResultGeneration) || join.privateResultGeneration < 1)) {
    throw contexts.failure(409, 'Private target is not a new or active join');
  }
  const policy = recoveryTarget ? { ...recoveryTarget, isPublic: false } : join || stored;
  if (policy.isPublic !== false || !Array.isArray(policy.permissions) || typeof policy.ownerId !== 'string' || !policy.ownerId) {
    throw contexts.failure(409, 'Private target policy unavailable');
  }
  const key = JSON.stringify([stored.indicatorId, unit.spatialUnitId]);
  if (!capture.generations.has(key)) capture.generations.set(key, join ? join.privateResultGeneration : 0);
  const body = buildPutRequestBody(dates, unit.spatialUnitLevel, geojson, stored);
  if (recoveryTarget) {
    Object.assign(body, { ownerId: policy.ownerId, permissions: policy.permissions, isPublic: false });
  }
  const sources = fetcher.privateManifest(capture);
  // The same complete input set is conservatively bound to every written time.
  const times = [...new Set(body.indicatorValues.flatMap(row => row.valueMapping.map(v => v.timestamp)))];
  if (times.length > 256 || sources.length * times.length > 256
      || sources.reduce((n, s) => n + s.usedRecords.length, 0) * times.length > 100000) throw contexts.failure(413, 'Private result limits exceeded');
  const origin = { version: 1, policy: 'PRIVATE_SOURCE_BOUND', executionId: active.id,
    executionType: capture.type === 'technical' ? 'TECHNICAL' : 'PERSONAL', actorSubject: capture.owner,
    producerId: 'kommonitor-private-result-pe', targetSpatialUnitId: unit.spatialUnitId,
    expectedGeneration: recoveryTarget?.generation ?? capture.generations.get(key),
    writeId: recoveryTarget?.ticketId ?? randomUUID(),
    outputDigest: outputDigest(stored.indicatorId, unit.spatialUnitId, body), codeBindings: structuredClone(executed),
    targetTimes: times.map(timestamp => ({ timestamp, sources: structuredClone(sources) })) };
  if (Buffer.byteLength(canonicalize(origin)) > 8388608) throw contexts.failure(413, 'Private result limits exceeded');
  body.privateResult = origin;
  return { body, capture, key, indicatorId: stored.indicatorId, spatialUnitId: unit.spatialUnitId, policy };
}
exports.canonicalize = canonicalize;
exports.outputDigest = outputDigest;
exports.producerAuthorization = producerAuthorization;

exports.prepareCompletePrivatePut = function(metadata, spatialUnitId, dates, results, principal, recoveryTarget) {
  const matches = [...results].map(([key, geojson]) => ({ unit: JSON.parse(key), geojson }))
    .filter(({ unit }) => unit.spatialUnitId === spatialUnitId);
  if (matches.length !== 1) throw contexts.failure(409, 'Unique computed target required');
  const [{ unit, geojson }] = matches;
  const prepared = preparePrivate(metadata, unit, dates, geojson, principal, recoveryTarget);
  if (!prepared) throw contexts.failure(403, 'Private execution binding unavailable');
  const { body } = prepared;
  if (!body.indicatorValues.length || body.indicatorValues.some(row => row.valueMapping.length !== dates.length)) {
    throw contexts.failure(409, 'Complete target values required');
  }
  return structuredClone(body);
};

 const KmHelper = require("../resources/KmHelper");

 const indicator_date_prefix = "DATE_";

 function getAllowedRoles(targetSpatialUnitId, targetIndicatorMetadata){
    /*
      applicableSpatialUnitsArray has entries that look like:
      {
        "allowedRoles": [
          "string"
        ],
        "spatialUnitId": "string",
        "spatialUnitName": "string",
        "userPermissions": [
          "creator"
        ]
      }
    */

  for (const applicableSpatialUnit of targetIndicatorMetadata.applicableSpatialUnits) {
    if (applicableSpatialUnit.spatialUnitId == targetSpatialUnitId || applicableSpatialUnit.spatialUnitName == targetSpatialUnitId){
      return applicableSpatialUnit.allowedRoles;
    }
  }

    // if code reaches this place then allowedRoles cannot be determined. That might be because the spatial unit does not exist yet!
    // then fallback to allowedRoles of indicator metadata object
    return targetIndicatorMetadata.allowedRoles;
 }

 function buildPutRequestBody(targetDates, targetSpatialUnitId, indicatorGeoJson, targetIndicatorMetadata){
   // the request body has follwing structure:
   // must be the respective properties of the corresponding spatial unit! not the indicator metadata values!

   // if the current spatial unit is not joined to the indicator yet, then init with settings from indicator metadata
  //  {
  //   "permissions": [
  //     "string"
  //   ],
  //   "applicableSpatialUnit": "string",
  //   "indicatorValues": [
  //     {
  //       "spatialReferenceKey": "string",
  //       "valueMapping": [
  //         {
  //           "indicatorValue": 0,
  //           "timestamp": "2025-02-11"
  //         }
  //       ]
  //     }
  //   ],
  //   "isPublic": true,
  //   "ownerId": "string"
  // }
  
  var indicatorFeatures = indicatorGeoJson.features;
  KmHelper.log("Number of input features for PUT indicator request: " + indicatorFeatures.length);

  let applicableSpatialUnitEntry;
  for (const applicableSpatialUnit of targetIndicatorMetadata.applicableSpatialUnits) {
    if (applicableSpatialUnit.spatialUnitId == targetSpatialUnitId || applicableSpatialUnit.spatialUnitName == targetSpatialUnitId){
      applicableSpatialUnitEntry = applicableSpatialUnit;
      break;
    }
  }

  // data model since mandant upgrade
  // if not yet avaible the settings for a new spatial unit will be taken from metadata object
  let permissions = applicableSpatialUnitEntry ? applicableSpatialUnitEntry.permissions : targetIndicatorMetadata.permissions;
  let isPublic = applicableSpatialUnitEntry ? applicableSpatialUnitEntry.isPublic : targetIndicatorMetadata.isPublic;  
  let ownerId = applicableSpatialUnitEntry ? applicableSpatialUnitEntry.ownerId : targetIndicatorMetadata.ownerId;

  var putRequestBody = {
    applicableSpatialUnit: targetSpatialUnitId,
    permissions: permissions,
    isPublic: isPublic,
    ownerId: ownerId
  };

  putRequestBody.indicatorValues = new Array();

  // now for each element of inputFeatures create object and append to array
  for (const indicatorFeature of indicatorFeatures) {
  
      var indicatorValueObject = {};
      indicatorValueObject.spatialReferenceKey = indicatorFeature.properties[process.env.FEATURE_ID_PROPERTY_NAME];
  
      indicatorValueObject.valueMapping = new Array();

      for (const targetDate of targetDates) {
        var targetDateWithPrefix = indicator_date_prefix + targetDate;

        if(!indicatorFeature.properties.hasOwnProperty(targetDateWithPrefix)){
          continue;
        }
  
        if(indicatorFeature.properties[targetDateWithPrefix] == undefined || Number.isNaN(indicatorFeature.properties[targetDateWithPrefix])){
          KmHelper.log("Input contains NaN or UNDEFINED values as indicator value. Will set its value to 'null' for NoData. The feature has featureName: " + indicatorFeature.properties[process.env.FEATURE_NAME_PROPERTY_NAME]);
          indicatorFeature.properties[targetDateWithPrefix] = null;
        }
      
        var valueMappingObject = {};
        valueMappingObject.indicatorValue = indicatorFeature.properties[targetDateWithPrefix];
        valueMappingObject.timestamp = targetDate;
        indicatorValueObject.valueMapping.push(valueMappingObject);
        
    }

    putRequestBody.indicatorValues.push(indicatorValueObject);
  }

  KmHelper.log("Number of produced PUT request body features: " + putRequestBody.indicatorValues.length);

  return putRequestBody;
 }

/**
 * send PUT request against KomMonitor DataManagement API to update indicator for targetDate. This persists the submitted indicator values permanently.
 *
 * baseUrlPath String starting URL path of running KomMonitor DataManagement API instance. It has to be appended with the path to update indicator
 * targetIndicatorMetadata metadata object of target indicator
 * targetDate String targetDate according to pattern YEAR-MONTH-DAY, whereas month and day may take values between 1-12 and 1-31 respectively
 * targetSpatialUnitMetadata Object target spatial unit metadata object
 * indicatorGeoJson Object GeoJson object of the indicator spatial features.
 *
 * returns URL pointing to created resource
 **/
exports.putIndicatorById = async function(baseUrlPath, targetIndicatorMetadata, targetDates, targetSpatialUnitMetadata, indicatorGeoJson, context) {

  var maxNumberOfTargetDatesPerRequest = Number(process.env.MAX_NUMBER_OF_TARGET_DATES_PER_PUT_REQUEST || 100);
  if (!Number.isInteger(maxNumberOfTargetDatesPerRequest) || maxNumberOfTargetDatesPerRequest < 1) throw contexts.failure(500, 'Invalid date chunk configuration');
  if (!Array.isArray(targetDates) || !targetDates.length) throw contexts.failure(400, 'Missing target dates');
  context = contexts.requirePrincipal(context);
  // Preflight every chunk before the first write; never truncate or fall back to Legacy.
  const chunks = chunkArray(targetDates, Math.min(maxNumberOfTargetDatesPerRequest, 256));
  const prepared = chunks.map(dates => preparePrivate(targetIndicatorMetadata, targetSpatialUnitMetadata, dates, indicatorGeoJson, context));
  let result;
  for (let i = 0; i < chunks.length; i++) result = await buildAndExecutePutRequest(baseUrlPath,
    targetIndicatorMetadata, chunks[i], targetSpatialUnitMetadata, indicatorGeoJson, context, prepared[i]);
  return result;

  
};

/**
 * Returns an array with arrays of the given size.
 *
 * @param array {Array} Array to split
 * @param chunkSize {Integer} Size of every group
 */
function chunkArray(array, chunk_size){
  var results = [];

  // make copy - otherwise other spatial units have no date left...
  var arrayCopy = JSON.parse(JSON.stringify(array));
  
  while (arrayCopy.length) {
      results.push(arrayCopy.splice(0, chunk_size));
  }
  
  return results;
}

async function buildAndExecutePutRequest(baseUrlPath, targetIndicatorMetadata, targetDates, targetSpatialUnitMetadata, indicatorGeoJson, context, prepared){
  var targetSpatialUnitId = targetSpatialUnitMetadata.spatialUnitId;
  var targetSpatialUnitName = targetSpatialUnitMetadata.spatialUnitLevel;
  var targetIndicatorId = targetIndicatorMetadata.indicatorId;
  var targetIndicatorName = targetIndicatorMetadata.indicatorName;

  KmHelper.log("Sending PUT request against KomMonitor data management API for indicatorId " + targetIndicatorId + " and targetSpatialUnitId " + targetSpatialUnitId + " and targetDates " + targetDates );

  var putRequestBody = prepared ? prepared.body : buildPutRequestBody(targetDates, targetSpatialUnitName, indicatorGeoJson, targetIndicatorMetadata);

  if (baseUrlPath !== process.env.KOMMONITOR_DATA_MANAGEMENT_URL_CRUD) throw contexts.failure(403, 'Unbound data target');
  context = contexts.requirePrincipal(context);
  if (contexts.state()) await require('./KomMonitorDataFetcherService').verifyInputs(contexts.state().inputs, context);
  var config = contexts.config(context);
  config.headers["Content-Type"] = "application/json";
  config.maxContentLength = Infinity;
  config.maxBodyLength = Infinity;
  if (prepared) {
    putRequestBody.privateResult.expectedGeneration = prepared.capture.generations.get(prepared.key);
    config.headers['X-Kommonitor-Producer-Authorization'] = await producerAuthorization();
  }

  //PUT /indicators/{indicatorId}
  return await axios.put(baseUrlPath + "/indicators/" + targetIndicatorId,
        putRequestBody,
        config)
    .then(async response => {
      // response.data should be the respective GeoJSON as String
      KmHelper.log("Received response code " + response.status);
      if (response.status === 200 || response.status === 201){
        if (prepared) {
          // The PUT status alone does not establish the generation for a subsequent chunk.
          const confirmation = encryption.decryptAPIResponseIfRequired(await axios.get(baseUrlPath + '/indicators/' + encodeURIComponent(targetIndicatorId), contexts.config(context))).data;
          const joined = confirmation?.applicableSpatialUnits?.find(j => j.spatialUnitId === targetSpatialUnitId);
          const expected = putRequestBody.privateResult.expectedGeneration + 1;
          if (joined?.privateResultState !== 'ACTIVE' || joined.privateResultGeneration !== expected
              || joined.isPublic !== false || joined.ownerId !== prepared.policy.ownerId
              || canonicalize(joined.permissions) !== canonicalize(prepared.policy.permissions)) {
            throw contexts.failure(409, 'Private result acknowledgement unavailable');
          }
          prepared.capture.generations.set(prepared.key, expected);
        }
        var resultObject = {};
        // resultObject.indicatorId = targetIndicatorId;
        // resultObject.indicatorName = targetIndicatorName;
        // resultObject.spatialUnitId = targetSpatialUnitId;
        // resultObject.spatialUnitName = targetSpatialUnitMetadata.spatialUnitLevel;
        // resultObject.targetDates = targetDates;
        resultObject = baseUrlPath + "/indicators/" + targetIndicatorId + "/" + targetSpatialUnitId;

        return resultObject;
      }

      else
        throw Error("Error when persisting indicator. Response code " + response.status + ". Status text: " + response.statusText);
    })
    .catch(error => {
      throw contexts.failure([400, 401, 403, 409, 413, 503].includes(error.response?.status) ? error.response.status : (error.status || 502), 'Indicator persistence failed');
    });
}
  

/**
 * send PUT request against KomMonitor DataManagement API to update indicators according to spatialUnitIds
 *
 * baseUrlPath String starting URL path of running KomMonitor DataManagement API instance.
 * targetIndicatorMetadata metadata object of target indicator
 * targetDate String targetDate according to pattern YEAR-MONTH-DAY, whereas month and day may take values between 1-12 and 1-31 respectively
 * indicatorSpatialUnitsMap Map map of indicator entries, where key="targetSpatialUnitMetadataObject_asString" and value="indicatorGeoJson"
 *
 * returns array of URLs pointing to created resources
 **/
exports.putIndicatorForSpatialUnits = async function(baseUrlPath, targetIndicatorMetadata, targetDates, indicatorSpatialUnitsMap, context) {
  KmHelper.log("Sending PUT requests to persist indicators within KomMonitor data management API");

  var resultUrl = "";
  // Each actual output level must have its own authorized policy/code binding.
  // Validate all levels before persisting any one of them.
  for (const [unit, geojson] of indicatorSpatialUnitsMap) {
    const size = Number(process.env.MAX_NUMBER_OF_TARGET_DATES_PER_PUT_REQUEST || 100);
    if (!Number.isInteger(size) || size < 1) throw contexts.failure(500, 'Invalid date chunk configuration');
    for (const dates of chunkArray(targetDates, Math.min(size, 256))) preparePrivate(targetIndicatorMetadata, JSON.parse(unit), dates, geojson, context);
  }

  // var iterator = indicatorSpatialUnitsMap[Symbol.iterator]();

  // for (let indicatorSpatialUnitsEntry of iterator) {
  for (const indicatorSpatialUnitsEntry of indicatorSpatialUnitsMap){
    try{
      resultUrl = await exports.putIndicatorById(baseUrlPath, targetIndicatorMetadata, targetDates, JSON.parse(indicatorSpatialUnitsEntry[0]), indicatorSpatialUnitsEntry[1], context);

      progressHelper.addSuccessfulSpatialUnitIntegration(targetDates, JSON.parse(indicatorSpatialUnitsEntry[0]), indicatorSpatialUnitsEntry[1]);
    }
    catch(error){
      progressHelper.addFailedSpatialUnitIntegration(JSON.parse(indicatorSpatialUnitsEntry[0]), "Error while integrating computed indicator data into database", error);
      throw error;
    }
  }

  return resultUrl;
}

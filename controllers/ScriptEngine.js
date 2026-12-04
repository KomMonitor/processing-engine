'use strict';
const engine = require('../service/ScriptEngineService');
const utils = require('../utils/writer');

function failure(res, error) {
  const status = [400, 401, 403, 404, 502].includes(error.status) ? error.status : 500;
  utils.writeJson(res, { error: status === 404 ? 'Job unavailable' : status === 401 ? 'Valid authentication required' : 'Request failed' }, status);
}
for (const name of ['getCustomizableIndicatorComputation', 'getDefaultIndicatorComputation']) {
  exports[name] = function(req, res, next, jobId) {
    return engine[name](jobId, req.executionPrincipal).then(value => utils.writeJson(res, value)).catch(error => failure(res, error));
  };
}
for (const name of ['getCustomizableIndicatorComputationHealth', 'getDefaultIndicatorComputationHealth',
  'getCustomizableIndicatorComputationJobOverview', 'getDefaultIndicatorComputationJobOverview']) {
  exports[name] = function(req, res) {
    return engine[name](req.executionPrincipal).then(value => utils.writeJson(res, value)).catch(error => failure(res, error));
  };
}
for (const name of ['postCustomizableIndicatorComputation', 'postDefaultIndicatorComputation']) {
  exports[name] = function(req, res, next, body) {
    return engine[name](body, req.executionPrincipal)
      .then(id => utils.writeLocationHeader(res, utils.respondWithLocationHeader(201, id)))
      .catch(error => failure(res, error));
  };
}

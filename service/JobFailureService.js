'use strict';
const phases = new Set(['authentication', 'script-loading', 'source-loading', 'computation',
  'verification', 'persistence', 'result-storage', 'queue-finalization']);
const messages = Object.freeze({
  'authentication-required': 'Start a new job with a current authenticated session.',
  'authorization-required': 'Check your access to the required sources and target before starting a new job.',
  'invalid-input': 'Check the computation parameters before starting a new job.',
  'resource-limit': 'Reduce the computation scope before starting a new job.',
  'source-unavailable': 'A required data service is unavailable. Retry when it is available.',
  'service-unavailable': 'A required service or binding is unavailable. Contact the service operator.',
  'processing-error': 'The processing step failed. Review the authorized job logs or contact the service operator.'
});
function describe(value) {
  if (!value || !phases.has(value.phase) || !Object.hasOwn(messages, value.category)) return undefined;
  return { phase: value.phase, category: value.category, message: messages[value.category] };
}
function capture(phase, status) {
  const category = ({ 400: 'invalid-input', 401: 'authentication-required', 403: 'authorization-required',
    413: 'resource-limit', 502: 'source-unavailable', 503: 'service-unavailable' })[status] || 'processing-error';
  return { phase: phases.has(phase) ? phase : 'computation', category };
}
module.exports = { describe, capture, phases };

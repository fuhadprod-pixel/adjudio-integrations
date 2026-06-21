/**
 * Adjudio — Zapier integration.
 *
 * Adds an "Analyze Transaction" action so any Zap can score a transaction
 * for fraud risk. Authenticate with your Adjudio API key, then branch on
 * the returned final_status (approved / review / blocked).
 *
 * Develop & deploy with the Zapier CLI:
 *   npm install
 *   zapier login
 *   zapier register "Adjudio"   # first time only
 *   zapier push
 */

const authentication = require('./authentication');
const analyzeTransaction = require('./creates/analyze');

// Attach the API key to every outbound request.
const includeApiKey = (request, z, bundle) => {
  if (bundle.authData && bundle.authData.api_key) {
    request.headers = request.headers || {};
    request.headers['X-API-KEY'] = bundle.authData.api_key;
    request.headers['Content-Type'] = 'application/json';
    request.headers.Accept = 'application/json';
  }
  return request;
};

module.exports = {
  version: require('./package.json').version,
  platformVersion: require('zapier-platform-core').version,

  authentication,

  beforeRequest: [includeApiKey],
  afterResponse: [],

  triggers: {},
  searches: {},
  creates: {
    [analyzeTransaction.key]: analyzeTransaction,
  },

  resources: {},
};

/**
 * API-key authentication for the Adjudio Zapier app.
 *
 * The user supplies their Adjudio API key (use a LIVE key — test keys are
 * purged hourly) and the API base URL. We validate it by calling the
 * authenticated /user endpoint.
 */

const test = async (z, bundle) => {
  const response = await z.request({
    url: `${bundle.authData.api_url}/user`,
    method: 'GET',
  });
  return response.data;
};

module.exports = {
  type: 'custom',
  fields: [
    {
      key: 'api_key',
      label: 'Adjudio API Key',
      required: true,
      type: 'password',
      helpText: 'From your Adjudio dashboard → API Keys. Use a live key (sk_live_…).',
    },
    {
      key: 'api_url',
      label: 'Adjudio API Base URL',
      required: true,
      default: 'https://api.adjudio.com/api',
      helpText: 'The API base, without a trailing slash. Defaults to the hosted Adjudio API.',
    },
  ],
  test,
  connectionLabel: '{{bundle.authData.api_url}}',
};

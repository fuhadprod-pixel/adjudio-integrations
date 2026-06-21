/**
 * "Analyze Transaction" action — POST /v1/analyze.
 *
 * Lets a Zap score any transaction for fraud risk: wire a trigger (new
 * order, new payment, etc.) into this action and branch on final_status.
 */

const perform = async (z, bundle) => {
  const i = bundle.inputData;

  const body = {
    transaction_id: i.transaction_id,
    amount: parseFloat(i.amount),
    currency: i.currency,
    device_id: i.device_id || 'zapier_unknown',
    ip: i.ip || '0.0.0.0',
    location: i.location || 'Unknown',
    timestamp: i.timestamp || new Date().toISOString(),
  };

  if (i.customer_email) body.customer_email = i.customer_email;
  if (i.customer_name) body.customer_name = i.customer_name;
  if (i.description) body.description = i.description;

  const response = await z.request({
    method: 'POST',
    url: `${bundle.authData.api_url}/v1/analyze`,
    body,
  });

  return response.data;
};

module.exports = {
  key: 'analyze_transaction',
  noun: 'Transaction',
  display: {
    label: 'Analyze Transaction',
    description: 'Score a transaction for fraud risk with Adjudio and get back a decision (approved / review / blocked).',
  },
  operation: {
    inputFields: [
      { key: 'transaction_id', label: 'Transaction ID', type: 'string', required: true },
      { key: 'amount', label: 'Amount', type: 'number', required: true },
      { key: 'currency', label: 'Currency', type: 'string', required: true, default: 'USD' },
      { key: 'device_id', label: 'Device ID', type: 'string', required: false, helpText: 'A stable per-shopper/device identifier if you have one.' },
      { key: 'ip', label: 'Customer IP', type: 'string', required: false },
      { key: 'location', label: 'Location', type: 'string', required: false, helpText: 'e.g. "Lagos, NG".' },
      { key: 'timestamp', label: 'Timestamp (ISO 8601)', type: 'datetime', required: false },
      { key: 'customer_email', label: 'Customer Email', type: 'string', required: false },
      { key: 'customer_name', label: 'Customer Name', type: 'string', required: false },
      { key: 'description', label: 'Description', type: 'string', required: false },
    ],
    perform,
    sample: {
      risk_score: 42,
      risk_level: 'medium',
      final_status: 'review',
      decision_source: 'ml',
      recommendation: 'manual review',
      amount: 125.0,
      currency: 'USD',
      amount_usd: 125.0,
    },
    outputFields: [
      { key: 'risk_score', label: 'Risk Score', type: 'integer' },
      { key: 'risk_level', label: 'Risk Level' },
      { key: 'final_status', label: 'Final Status' },
      { key: 'decision_source', label: 'Decision Source' },
      { key: 'recommendation', label: 'Recommendation' },
      { key: 'amount_usd', label: 'Amount (USD)', type: 'number' },
    ],
  },
};

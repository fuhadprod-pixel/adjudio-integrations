/**
 * Adjudio — BigCommerce Integration
 *
 * A lightweight Express server that receives BigCommerce order webhooks,
 * fetches the full order, sends it to Adjudio for fraud analysis, and
 * updates the order status / staff notes based on the verdict.
 *
 * SETUP:
 *   1. npm install
 *   2. Copy .env.example to .env and fill it in
 *   3. Deploy to any Node host (Vercel / Railway / Render)
 *   4. Create the webhook (BigCommerce has no UI for this — use the API):
 *
 *      curl -X POST \
 *        https://api.bigcommerce.com/stores/STORE_HASH/v3/hooks \
 *        -H "X-Auth-Token: $BIGCOMMERCE_ACCESS_TOKEN" \
 *        -H "Content-Type: application/json" \
 *        -d '{
 *          "scope": "store/order/created",
 *          "destination": "https://your-server.com/webhooks/orders",
 *          "is_active": true,
 *          "headers": { "x-adjudio-secret": "YOUR_WEBHOOK_SECRET" }
 *        }'
 *
 * BigCommerce does not HMAC-sign webhooks, so we authenticate them with a
 * shared secret header set at creation time (above). Keep it private.
 *
 * Use a LIVE Adjudio API key in production: test keys (sk_test_*) produce
 * ephemeral records that Adjudio purges after one hour.
 */

const express = require('express');
const axios = require('axios');
const crypto = require('crypto');

const {
  ADJUDIO_API_KEY,
  ADJUDIO_API_URL = 'https://api.adjudio.com/api/v1',
  BIGCOMMERCE_STORE_HASH,
  BIGCOMMERCE_ACCESS_TOKEN,
  BIGCOMMERCE_WEBHOOK_SECRET,
  // What to set risky orders to. BigCommerce status ids:
  // 5 = Cancelled, 12 = Manual Verification Required.
  BLOCKED_STATUS_ID = '5',
  REVIEW_STATUS_ID = '12',
  PORT = 3501,
} = process.env;

// ─── Startup validation ─────────────────────────────────────────

const required = {
  ADJUDIO_API_KEY,
  BIGCOMMERCE_STORE_HASH,
  BIGCOMMERCE_ACCESS_TOKEN,
  BIGCOMMERCE_WEBHOOK_SECRET,
};
const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(
    `[Adjudio] Missing required environment variables: ${missing.join(', ')}.\n` +
    `          Copy .env.example to .env and fill them in.`
  );
  process.exit(1);
}

const app = express();
app.use(express.json());

// ─── BigCommerce Admin API helper ───────────────────────────────

const bc = axios.create({
  baseURL: `https://api.bigcommerce.com/stores/${BIGCOMMERCE_STORE_HASH}`,
  headers: {
    'X-Auth-Token': BIGCOMMERCE_ACCESS_TOKEN,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  },
  timeout: 10000,
});

async function getOrder(orderId) {
  const { data } = await bc.get(`/v2/orders/${orderId}`);
  return data;
}

async function getOrderProducts(orderId) {
  try {
    const { data } = await bc.get(`/v2/orders/${orderId}/products`);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function updateOrder(orderId, fields) {
  try {
    await bc.put(`/v2/orders/${orderId}`, fields);
  } catch (err) {
    console.error(`Failed to update order ${orderId}:`, err.message);
  }
}

// ─── Idempotency (best-effort, in-memory) ───────────────────────

const seen = new Set();
const SEEN_MAX = 5000;
function alreadyProcessed(id) {
  if (!id) return false;
  if (seen.has(id)) return true;
  seen.add(id);
  if (seen.size > SEEN_MAX) {
    let drop = SEEN_MAX / 2;
    for (const v of seen) { seen.delete(v); if (--drop <= 0) break; }
  }
  return false;
}

// ─── Build the Adjudio payload from a BigCommerce order ──────────

function buildPayload(order, products) {
  const billing = order.billing_address || {};
  const ip = order.ip_address || '0.0.0.0';
  const location = [billing.city, billing.country_iso2].filter(Boolean).join(', ');

  const payload = {
    transaction_id: `bigcommerce_${order.id}`,
    amount: parseFloat(order.total_inc_tax),
    currency: order.currency_code,
    // No device fingerprint available from BigCommerce — derive a stable
    // id from the customer (or IP) so velocity grouping still works.
    device_id: order.customer_id
      ? `bc_cust_${order.customer_id}`
      : 'bc_ip_' + crypto.createHash('sha256').update(ip).digest('hex').slice(0, 24),
    ip,
    location: location || 'Unknown',
    timestamp: order.date_created ? new Date(order.date_created).toISOString() : new Date().toISOString(),
  };

  if (billing.email) payload.customer_email = billing.email;
  const name = [billing.first_name, billing.last_name].filter(Boolean).join(' ').trim();
  if (name) payload.customer_name = name;
  const items = products.map((p) => `${p.name} x${p.quantity}`).join(', ');
  if (items) payload.description = items.slice(0, 500);

  return payload;
}

// ─── Webhook endpoint ───────────────────────────────────────────

app.post('/webhooks/orders', async (req, res) => {
  // Authenticate via the shared secret header (fail closed).
  const provided = req.get('x-adjudio-secret') || '';
  const expected = BIGCOMMERCE_WEBHOOK_SECRET;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) return res.status(401).json({ error: 'Invalid signature' });

  // Acknowledge fast — BigCommerce retries on non-2xx / slow responses.
  res.status(200).json({ received: true });

  const orderId = req.body?.data?.id;
  if (!orderId) {
    console.error('[Adjudio] Webhook missing order id.');
    return;
  }
  if (alreadyProcessed(`${orderId}:${req.body?.hash || ''}`)) {
    console.log(`[Adjudio] Duplicate webhook for order ${orderId} ignored.`);
    return;
  }

  try {
    const [order, products] = await Promise.all([getOrder(orderId), getOrderProducts(orderId)]);

    console.log(`[Adjudio] Analyzing order #${orderId}...`);

    const { data: result } = await axios.post(
      `${ADJUDIO_API_URL}/analyze`,
      buildPayload(order, products),
      { headers: { 'X-API-KEY': ADJUDIO_API_KEY, 'Content-Type': 'application/json' }, timeout: 5000 }
    );

    const { final_status, risk_score, risk_level, decision_source } = result;
    console.log(`[Adjudio] Order #${orderId}: ${final_status} (score: ${risk_score}, level: ${risk_level})`);

    const note = `Adjudio: ${String(final_status).toUpperCase()} | Score: ${risk_score}/100 | Level: ${risk_level} | Source: ${decision_source}`;

    if (final_status === 'blocked') {
      await updateOrder(orderId, { status_id: parseInt(BLOCKED_STATUS_ID, 10), staff_notes: note });
      console.log(`[Adjudio] Order #${orderId} → Cancelled`);
    } else if (final_status === 'review') {
      await updateOrder(orderId, { status_id: parseInt(REVIEW_STATUS_ID, 10), staff_notes: note });
      console.log(`[Adjudio] Order #${orderId} → Manual Verification`);
    } else {
      await updateOrder(orderId, { staff_notes: note });
    }
  } catch (err) {
    // Fail OPEN — never block legitimate orders on an outage.
    const detail = err.response ? `HTTP ${err.response.status} ${JSON.stringify(err.response.data)}` : err.message;
    console.error(`[Adjudio] Analysis failed for order #${orderId}:`, detail);
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'adjudio-bigcommerce', connected: !!ADJUDIO_API_KEY });
});

app.listen(PORT, () => {
  console.log(`Adjudio BigCommerce integration running on port ${PORT}`);
  console.log(`Webhook endpoint: POST /webhooks/orders`);
});

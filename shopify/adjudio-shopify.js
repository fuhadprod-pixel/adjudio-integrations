/**
 * Adjudio — Shopify Integration
 *
 * A lightweight Express server that receives Shopify order webhooks,
 * sends them to Adjudio for fraud analysis, and auto-tags / cancels
 * risky orders.
 *
 * SETUP:
 *   1. npm install            (express + axios; crypto is built into Node)
 *   2. Copy .env.example to .env and fill it in
 *   3. Deploy to Vercel / Railway / Render / any Node host
 *   4. In Shopify Admin → Settings → Notifications → Webhooks:
 *      - Add webhook: "Order creation" → https://your-server.com/webhooks/orders
 *      - Use the same secret you set as SHOPIFY_WEBHOOK_SECRET
 *
 * ENV (see .env.example):
 *   ADJUDIO_API_KEY=sk_live_your_key
 *   ADJUDIO_API_URL=https://api.adjudio.com/api/v1
 *   SHOPIFY_STORE=your-store.myshopify.com
 *   SHOPIFY_ACCESS_TOKEN=shpat_xxxxx
 *   SHOPIFY_WEBHOOK_SECRET=your_webhook_secret
 *   PORT=3500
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
  SHOPIFY_STORE,
  SHOPIFY_ACCESS_TOKEN,
  SHOPIFY_WEBHOOK_SECRET,
  PORT = 3500,
} = process.env;

// ─── Startup validation ─────────────────────────────────────────
// Fail loud on missing critical secrets rather than silently running
// an insecure or non-functional server.

const required = {
  ADJUDIO_API_KEY,
  SHOPIFY_STORE,
  SHOPIFY_ACCESS_TOKEN,
  SHOPIFY_WEBHOOK_SECRET,
};
const missing = Object.entries(required)
  .filter(([, v]) => !v)
  .map(([k]) => k);

if (missing.length) {
  console.error(
    `[Adjudio] Missing required environment variables: ${missing.join(', ')}.\n` +
    `          Copy .env.example to .env and fill them in.`
  );
  process.exit(1);
}

const app = express();

// Raw body is required for Shopify HMAC verification — must be registered
// BEFORE any JSON body parser so the bytes aren't mutated.
app.use('/webhooks', express.raw({ type: 'application/json' }));
app.use(express.json());

// ─── Verify Shopify webhook signature ───────────────────────────

function verifyShopifyWebhook(req) {
  const provided = req.get('X-Shopify-Hmac-Sha256');
  if (!provided) return false;

  const computed = crypto
    .createHmac('sha256', SHOPIFY_WEBHOOK_SECRET)
    .update(req.body) // raw Buffer
    .digest('base64');

  const a = Buffer.from(computed);
  const b = Buffer.from(provided);

  // timingSafeEqual throws if the buffers differ in length, which itself
  // leaks length info — guard explicitly and treat mismatch as invalid.
  if (a.length !== b.length) return false;

  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// ─── Idempotency ────────────────────────────────────────────────
// Shopify can deliver the same webhook more than once. Best-effort
// in-memory dedupe by the delivery id; bounded so it can't grow without
// limit. For multi-instance deployments replace with a shared store
// (Redis SETNX with a TTL).

const seenWebhooks = new Set();
const SEEN_MAX = 5000;

function alreadyProcessed(id) {
  if (!id) return false;
  if (seenWebhooks.has(id)) return true;
  seenWebhooks.add(id);
  if (seenWebhooks.size > SEEN_MAX) {
    // Drop the oldest ~half to cap memory.
    let drop = SEEN_MAX / 2;
    for (const v of seenWebhooks) {
      seenWebhooks.delete(v);
      if (--drop <= 0) break;
    }
  }
  return false;
}

// ─── Shopify Admin API helper ───────────────────────────────────

const shopify = axios.create({
  baseURL: `https://${SHOPIFY_STORE}/admin/api/2024-01`,
  headers: {
    'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
    'Content-Type': 'application/json',
  },
  timeout: 10000,
});

async function tagOrder(orderId, tags) {
  try {
    const { data } = await shopify.get(`/orders/${orderId}.json`);
    const existingTags = data.order.tags || '';
    const newTags = existingTags ? `${existingTags}, ${tags}` : tags;

    await shopify.put(`/orders/${orderId}.json`, {
      order: { id: orderId, tags: newTags },
    });
  } catch (err) {
    console.error(`Failed to tag order ${orderId}:`, err.message);
  }
}

async function cancelOrder(orderId, reason) {
  try {
    await shopify.post(`/orders/${orderId}/cancel.json`, {
      reason: 'fraud',
      note: reason,
    });
  } catch (err) {
    console.error(`Failed to cancel order ${orderId}:`, err.message);
  }
}

async function recordResult(orderId, note) {
  // Persist the verdict as a metafield (REST order "notes" aren't a
  // first-class endpoint; metafields are the reliable place).
  try {
    await shopify.post(`/orders/${orderId}/metafields.json`, {
      metafield: {
        namespace: 'adjudio',
        key: 'analysis',
        value: note,
        type: 'single_line_text_field',
      },
    });
  } catch (err) {
    console.error(`Failed to record result on order ${orderId}:`, err.message);
  }
}

// ─── Build the Adjudio payload from a Shopify order ──────────────

function buildPayload(order) {
  const cd = order.client_details || {};
  const ip = cd.browser_ip || order.browser_ip || '0.0.0.0';

  // device_id should identify the BROWSER/SESSION, not the network. Prefer
  // Shopify's session hash; fall back to a hash of the user agent so the
  // value is stable per shopper rather than collapsing to the IP.
  let deviceId = cd.session_hash;
  if (!deviceId && cd.user_agent) {
    deviceId = 'ua_' + crypto.createHash('sha256').update(cd.user_agent).digest('hex').slice(0, 32);
  }
  if (!deviceId) deviceId = 'unknown';

  const billing = order.billing_address || {};
  const location = [billing.city, billing.country_code].filter(Boolean).join(', ');

  const payload = {
    transaction_id: `shopify_${order.id}`,
    amount: parseFloat(order.total_price),
    currency: order.currency,
    device_id: deviceId,
    ip,
    location: location || 'Unknown',
    timestamp: order.created_at || new Date().toISOString(),
  };

  // Optional enrichment — richer dashboard rows + customer-history ML
  // signals. All optional on Adjudio's side.
  if (order.email) payload.customer_email = order.email;

  const name = [order.customer?.first_name, order.customer?.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  if (name) payload.customer_name = name;

  const items = (order.line_items || [])
    .map((li) => `${li.title} x${li.quantity}`)
    .join(', ');
  if (items) payload.description = items.slice(0, 500);

  return payload;
}

// ─── Webhook endpoint ───────────────────────────────────────────

app.post('/webhooks/orders', async (req, res) => {
  // Authenticate the webhook. Fail CLOSED — an unverifiable request is
  // rejected (the startup check guarantees the secret is configured).
  if (!verifyShopifyWebhook(req)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  // Acknowledge immediately — Shopify expects a 200 within 5s and will
  // retry otherwise. All heavy work happens after the response.
  res.status(200).json({ received: true });

  const webhookId = req.get('X-Shopify-Webhook-Id');
  if (alreadyProcessed(webhookId)) {
    console.log(`[Adjudio] Duplicate webhook ${webhookId} ignored.`);
    return;
  }

  let order;
  try {
    order = JSON.parse(req.body.toString());
  } catch (err) {
    console.error('[Adjudio] Could not parse webhook body:', err.message);
    return;
  }

  try {
    console.log(`[Adjudio] Analyzing order #${order.order_number}...`);

    const { data: result } = await axios.post(
      `${ADJUDIO_API_URL}/analyze`,
      buildPayload(order),
      {
        headers: {
          'X-API-KEY': ADJUDIO_API_KEY,
          'Content-Type': 'application/json',
        },
        timeout: 5000,
      }
    );

    const { final_status, risk_score, risk_level, decision_source } = result;

    console.log(
      `[Adjudio] Order #${order.order_number}: ${final_status} (score: ${risk_score}, level: ${risk_level})`
    );

    await tagOrder(order.id, `adjudio:${final_status}`);
    await recordResult(
      order.id,
      `Adjudio: ${String(final_status).toUpperCase()} | Score: ${risk_score}/100 | Level: ${risk_level} | Source: ${decision_source}`
    );

    if (final_status === 'blocked') {
      await cancelOrder(order.id, `Automatically cancelled by Adjudio (risk score: ${risk_score})`);
      console.log(`[Adjudio] Order #${order.order_number} CANCELLED`);
    } else if (final_status === 'review') {
      await tagOrder(order.id, 'needs-review');
      console.log(`[Adjudio] Order #${order.order_number} tagged for REVIEW`);
    }
  } catch (err) {
    // Fail OPEN: if Adjudio is unreachable we've already 200'd the
    // webhook and we do NOT touch the order — checkout is never blocked
    // by an outage. The error is logged for investigation.
    const detail = err.response
      ? `HTTP ${err.response.status} ${JSON.stringify(err.response.data)}`
      : err.message;
    console.error(`[Adjudio] Analysis failed for order #${order?.order_number}:`, detail);
  }
});

// ─── Health check ───────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'adjudio-shopify',
    connected: !!ADJUDIO_API_KEY,
  });
});

// ─── Start ──────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Adjudio Shopify integration running on port ${PORT}`);
  console.log(`Webhook endpoint: POST /webhooks/orders`);
});

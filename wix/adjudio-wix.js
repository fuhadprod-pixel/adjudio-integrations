/**
 * Adjudio — Wix Integration
 *
 * Receives Wix eCommerce "Order Created" webhooks, sends the order to
 * Adjudio for fraud analysis, records the verdict, and (best-effort)
 * archives orders Adjudio blocks.
 *
 * Wix webhooks arrive as a signed JWT (RS256) in the request body. We
 * verify it against your app's public key, then read the order id from
 * the event and fetch the full order via the Wix eCom API.
 *
 * SETUP:
 *   1. npm install
 *   2. Copy .env.example to .env and fill it in:
 *        - WIX_PUBLIC_KEY: from your Wix app dashboard → Webhooks
 *        - WIX_API_KEY + WIX_SITE_ID: a Wix API key with eCom Orders
 *          read (and archive, if you want auto-actions) permissions
 *   3. Deploy to any Node host
 *   4. In your Wix app, add the "Order Created" webhook pointing to
 *      https://your-server.com/webhooks/orders
 *
 * Use a LIVE Adjudio API key in production (test keys are purged hourly).
 *
 * Note: Wix's order-mutation API is intentionally narrow. We can archive
 * blocked orders; "review" orders are recorded and surfaced in the
 * Adjudio dashboard for the merchant to action.
 */

const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const {
  ADJUDIO_API_KEY,
  ADJUDIO_API_URL = 'https://api.adjudio.com/api/v1',
  WIX_PUBLIC_KEY,
  WIX_API_KEY,
  WIX_SITE_ID,
  ARCHIVE_BLOCKED = 'true',
  PORT = 3502,
} = process.env;

const required = { ADJUDIO_API_KEY, WIX_PUBLIC_KEY, WIX_API_KEY, WIX_SITE_ID };
const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(
    `[Adjudio] Missing required environment variables: ${missing.join(', ')}.\n` +
    `          Copy .env.example to .env and fill them in.`
  );
  process.exit(1);
}

// Support keys pasted with literal "\n" sequences (common in .env files).
const publicKey = WIX_PUBLIC_KEY.replace(/\\n/g, '\n');

const app = express();
// Wix posts the JWT as a raw string body.
app.use('/webhooks', express.text({ type: '*/*' }));

// ─── Wix eCom API helper ────────────────────────────────────────

const wix = axios.create({
  baseURL: 'https://www.wixapis.com',
  headers: {
    Authorization: WIX_API_KEY,
    'wix-site-id': WIX_SITE_ID,
    'Content-Type': 'application/json',
  },
  timeout: 10000,
});

async function getOrder(orderId) {
  const { data } = await wix.get(`/ecom/v1/orders/${orderId}`);
  return data.order || data;
}

async function archiveOrder(orderId) {
  // Best-effort: archiving requires the API key to have the matching
  // permission. Wrapped so a permissions gap is a logged warning, not a
  // crash.
  try {
    await wix.post('/ecom/v1/bulk/orders/archive', {
      ids: [orderId],
      returnFullEntity: false,
    });
    return true;
  } catch (err) {
    console.error(`[Adjudio] Could not archive Wix order ${orderId}:`, err.message);
    return false;
  }
}

// ─── Idempotency ────────────────────────────────────────────────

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

// ─── Parse the Wix webhook JWT into a usable event ──────────────

function parseWixEvent(rawJwt) {
  // Throws if the signature/issuer is invalid — caller treats as 401.
  const decoded = jwt.verify(rawJwt, publicKey, { algorithms: ['RS256'] });

  // Wix nests JSON-encoded strings two levels deep.
  const outer = typeof decoded.data === 'string' ? JSON.parse(decoded.data) : decoded.data;
  const inner = typeof outer.data === 'string' ? JSON.parse(outer.data) : outer.data;

  // The order id and (often) the full entity live on the created event.
  const orderId = inner.entityId || inner.entityFqdn && inner.entityId;
  let entity = null;
  const createdEvent = inner.createdEvent || inner.actionEvent || {};
  const entityAsJson = createdEvent.entityAsJson || inner.entityAsJson;
  if (entityAsJson) {
    try { entity = JSON.parse(entityAsJson); } catch { /* ignore */ }
  } else if (createdEvent.entity) {
    entity = createdEvent.entity;
  }

  return { eventId: decoded.jti || outer.eventId, orderId, entity };
}

// ─── Build the Adjudio payload from a Wix order ─────────────────

function buildPayload(order) {
  const price = order.priceSummary?.total?.amount ?? order.totals?.total ?? '0';
  const currency = order.currency || order.currencyCode || 'USD';
  const billing = order.billingInfo || {};
  const contact = billing.contactDetails || {};
  const address = billing.address || {};
  const email = order.buyerInfo?.email || contact.email || '';
  const contactId = order.buyerInfo?.contactId || '';
  const ip = '0.0.0.0'; // Wix does not expose the buyer IP on the order.

  const payload = {
    transaction_id: `wix_${order.id || order._id}`,
    amount: parseFloat(price),
    currency,
    device_id: contactId
      ? `wix_contact_${contactId}`
      : 'wix_' + crypto.createHash('sha256').update(email || String(order.id)).digest('hex').slice(0, 24),
    ip,
    location: [address.city, address.country].filter(Boolean).join(', ') || 'Unknown',
    timestamp: order.createdDate || order._createdDate || new Date().toISOString(),
  };

  if (email) payload.customer_email = email;
  const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ').trim();
  if (name) payload.customer_name = name;
  const items = (order.lineItems || [])
    .map((li) => {
      const n = li.productName?.original || li.name || 'item';
      return `${n} x${li.quantity || 1}`;
    })
    .join(', ');
  if (items) payload.description = items.slice(0, 500);

  return payload;
}

// ─── Webhook endpoint ───────────────────────────────────────────

app.post('/webhooks/orders', async (req, res) => {
  let event;
  try {
    event = parseWixEvent(req.body);
  } catch (err) {
    console.error('[Adjudio] Wix webhook verification failed:', err.message);
    return res.status(401).json({ error: 'Invalid signature' });
  }

  // Acknowledge fast.
  res.status(200).json({ received: true });

  if (alreadyProcessed(event.eventId)) {
    console.log(`[Adjudio] Duplicate Wix event ${event.eventId} ignored.`);
    return;
  }
  if (!event.orderId) {
    console.error('[Adjudio] Wix event missing order id.');
    return;
  }

  try {
    // Prefer the entity embedded in the event; fall back to an API fetch.
    const order = event.entity || (await getOrder(event.orderId));

    console.log(`[Adjudio] Analyzing Wix order ${event.orderId}...`);

    const { data: result } = await axios.post(
      `${ADJUDIO_API_URL}/analyze`,
      buildPayload(order),
      { headers: { 'X-API-KEY': ADJUDIO_API_KEY, 'Content-Type': 'application/json' }, timeout: 5000 }
    );

    const { final_status, risk_score, risk_level } = result;
    console.log(`[Adjudio] Wix order ${event.orderId}: ${final_status} (score: ${risk_score}, level: ${risk_level})`);

    if (final_status === 'blocked' && ARCHIVE_BLOCKED === 'true') {
      await archiveOrder(event.orderId);
      console.log(`[Adjudio] Wix order ${event.orderId} archived (blocked).`);
    }
    // "review" is surfaced in the Adjudio dashboard; Wix has no native
    // on-hold state to set here.
  } catch (err) {
    const detail = err.response ? `HTTP ${err.response.status} ${JSON.stringify(err.response.data)}` : err.message;
    console.error(`[Adjudio] Analysis failed for Wix order ${event.orderId}:`, detail);
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'adjudio-wix', connected: !!ADJUDIO_API_KEY });
});

app.listen(PORT, () => {
  console.log(`Adjudio Wix integration running on port ${PORT}`);
  console.log(`Webhook endpoint: POST /webhooks/orders`);
});

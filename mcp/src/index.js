#!/usr/bin/env node
/**
 * Adjudio MCP server
 *
 * Exposes Adjudio's fraud-detection API as tools that AI coding agents
 * (Cursor, Claude Code, Windsurf, Replit, etc.) can call directly — so
 * the agent can score a transaction live, verify credentials, and pull
 * the exact integration contract instead of guessing at it.
 *
 * Tools:
 *   - analyze_transaction   POST /v1/analyze — score a transaction
 *   - verify_credentials    GET  /user       — confirm the API key works
 *   - get_integration_guide (static)         — the canonical contract +
 *                                               copy-paste code samples
 *
 * Transport: stdio (the standard for local editor/agent integrations).
 *
 * Config (env):
 *   ADJUDIO_API_KEY   required — sk_live_* or sk_test_*
 *   ADJUDIO_API_URL   optional — defaults to https://api.adjudio.com/api
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_KEY = process.env.ADJUDIO_API_KEY;
const API_URL = (process.env.ADJUDIO_API_URL || 'https://api.adjudio.com/api').replace(/\/$/, '');

if (!API_KEY) {
  // stderr only — stdout is reserved for the MCP protocol.
  console.error('[adjudio-mcp] ADJUDIO_API_KEY is not set. Configure it in your MCP client env.');
  process.exit(1);
}

const textResult = (obj) => ({
  content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }],
});

const errorResult = (message) => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

async function callAdjudio(path, { method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${API_URL}${path}`, {
      method,
      headers: {
        'X-API-KEY': API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timeout);
  }
}

const server = new McpServer({ name: 'adjudio', version: '1.0.0' });

// ── analyze_transaction ─────────────────────────────────────────

server.registerTool(
  'analyze_transaction',
  {
    title: 'Analyze Transaction',
    description:
      'Score a transaction for fraud risk with Adjudio. Returns risk_score (0-100), ' +
      'risk_level (low/medium/high), final_status (approved/review/blocked), and risk_factors. ' +
      'Use this to test scoring live while building an integration.',
    inputSchema: {
      transaction_id: z.string().describe('Your unique id for this transaction/order'),
      amount: z.number().describe('Transaction amount in the given currency'),
      currency: z.string().describe('ISO currency code, e.g. USD, EUR, GBP'),
      device_id: z.string().describe('Stable per-device/per-shopper identifier'),
      ip: z.string().describe('Customer IP address'),
      location: z.string().describe('Human-readable location, e.g. "Lagos, NG"'),
      timestamp: z.string().optional().describe('ISO 8601 timestamp; defaults to now'),
      customer_email: z.string().optional().describe('Optional — encrypted at rest, enriches dashboard + ML'),
      customer_name: z.string().optional().describe('Optional — row headline on the dashboard'),
      description: z.string().optional().describe('Optional — order/line-item summary'),
    },
  },
  async (args) => {
    try {
      const payload = { ...args, timestamp: args.timestamp || new Date().toISOString() };
      const { ok, status, data } = await callAdjudio('/v1/analyze', { method: 'POST', body: payload });
      if (!ok) {
        return errorResult(`Adjudio returned HTTP ${status}: ${JSON.stringify(data)}`);
      }
      return textResult(data);
    } catch (err) {
      return errorResult(`Request failed: ${err.message}`);
    }
  }
);

// ── verify_credentials ──────────────────────────────────────────

server.registerTool(
  'verify_credentials',
  {
    title: 'Verify Adjudio Credentials',
    description:
      'Check that the configured Adjudio API key is valid and API access is enabled. ' +
      'Returns the account plan, monthly limit, and current usage.',
    inputSchema: {},
  },
  async () => {
    try {
      const { ok, status, data } = await callAdjudio('/user', { method: 'GET' });
      if (!ok) {
        return errorResult(`Credential check failed (HTTP ${status}): ${JSON.stringify(data)}`);
      }
      return textResult(data);
    } catch (err) {
      return errorResult(`Request failed: ${err.message}`);
    }
  }
);

// ── get_integration_guide ───────────────────────────────────────

const INTEGRATION_GUIDE = `# Integrating Adjudio fraud detection

Endpoint: POST {API_URL}/v1/analyze
Auth: header  X-API-KEY: <your key>   (use sk_live_* in production)

SECURITY: Call Adjudio from your SERVER, never from browser/client code —
the API key must not ship to the frontend.

## Required request fields
- transaction_id (string)  your order id
- amount (number)          order total
- currency (string)        ISO code, e.g. "USD"
- device_id (string)       stable per-shopper/device id
- ip (string)              customer IP
- location (string)        e.g. "Lagos, NG"
- timestamp (string)       ISO 8601

## Optional (recommended) fields
- customer_email, customer_name, description

## Response
{ "risk_score": 42, "risk_level": "medium",
  "final_status": "approved" | "review" | "blocked",
  "decision_source": "ml" | "amount_rule" | "fallback",
  "risk_factors": ["ip_vpn_detected", ...] }

Act on final_status: approve, hold for review, or block/cancel.
If Adjudio is unavailable it returns final_status "review" — treat that as
"do not auto-fulfill" and fail open (never block checkout on an outage).

## Node (fetch) example
const res = await fetch("{API_URL}/v1/analyze", {
  method: "POST",
  headers: { "X-API-KEY": process.env.ADJUDIO_API_KEY, "Content-Type": "application/json" },
  body: JSON.stringify({
    transaction_id: order.id, amount: order.total, currency: order.currency,
    device_id: order.deviceId, ip: order.ip, location: order.location,
    timestamp: new Date().toISOString(),
  }),
});
const decision = await res.json();
if (decision.final_status === "blocked") { /* cancel order */ }

## Official SDK
npm install @adjudio/sdk
import { Adjudio } from "@adjudio/sdk";
const client = new Adjudio({ apiKey: process.env.ADJUDIO_API_KEY });
const decision = await client.analyze({ /* fields above */ });
`;

server.registerTool(
  'get_integration_guide',
  {
    title: 'Get Adjudio Integration Guide',
    description:
      'Return the canonical Adjudio /analyze contract plus copy-paste Node and SDK examples. ' +
      'Call this before writing integration code so the request/response shape is correct.',
    inputSchema: {},
  },
  async () => textResult(INTEGRATION_GUIDE.replace(/\{API_URL\}/g, API_URL))
);

// ── Start (stdio) ───────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[adjudio-mcp] server ready on stdio');

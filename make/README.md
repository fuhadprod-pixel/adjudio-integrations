# Adjudio — Make (Integromat) custom app

A minimal Make custom app that adds an **Analyze Transaction** action so any
scenario can score a transaction for fraud risk with Adjudio and branch on
the result (`approved` / `review` / `blocked`).

## Files

- `base.json` — base URL + default headers (injects your API key).
- `connection.json` — API-key connection (validated against `/user`).
- `modules/analyze-transaction.json` — the **Analyze Transaction** action.

## Install

1. In Make, go to **Custom apps → Create a new app**.
2. Open the app and paste each file into the matching section of the app
   editor:
   - **Base** ← `base.json`
   - **Connections → Create a connection (API key)** ← `connection.json`
   - **Modules → Add module (Action)** ← `modules/analyze-transaction.json`
3. Save, then create a connection using your Adjudio API key
   (Dashboard → API Keys — use a live key; test keys are purged hourly).

## Use

In a scenario, add a trigger (new order, new payment, webhook, …), then add
the **Adjudio → Analyze Transaction** action and map the order fields onto
its inputs. Use a Router/Filter on `final_status` to act on the verdict
(e.g. cancel/hold the order on `blocked` or `review`).

The hosted API base is `https://api.adjudio.com/api`; change `baseUrl` in
`base.json` if you self-host.

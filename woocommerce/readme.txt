=== Adjudio for WooCommerce ===
Contributors: adjudio
Tags: fraud, fraud detection, fraud prevention, woocommerce, security, chargeback
Requires at least: 5.8
Tested up to: 6.5
Requires PHP: 7.4
WC requires at least: 6.0
Stable tag: 1.1.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Real-time AI fraud detection for WooCommerce orders, powered by Adjudio.

== Description ==

Adjudio scores every WooCommerce order for fraud risk in real time using an
ensemble machine-learning model (XGBoost + Random Forest + Isolation Forest)
plus IP, device, and velocity intelligence. Risky orders are automatically
held or cancelled based on your settings, and every decision is recorded on
the order and in your Adjudio dashboard.

Features:

* Scores orders at checkout via the Adjudio API.
* Automatic actions: cancel or hold blocked orders, hold flagged orders.
* Per-order risk score, level, decision, and source shown in the admin.
* Optional minimum-order-total threshold to skip low-value orders.
* Fails open: if the API is unreachable, checkout is never blocked.
* High-Performance Order Storage (HPOS) compatible.

A free Adjudio account includes 1,000 transactions/month. Paid plans add
higher limits, custom rules, and webhooks.

== Installation ==

1. Upload the plugin folder to `wp-content/plugins/adjudio-woocommerce/`,
   or install the zip via Plugins → Add New → Upload Plugin.
2. Activate the plugin through the Plugins screen in WordPress.
3. Go to WooCommerce → Settings → Adjudio.
4. Enter your live API Key and API URL from your Adjudio dashboard
   (Dashboard → API Keys).
5. Choose what should happen when an order is blocked or flagged for review.

== Frequently Asked Questions ==

= Where do I get an API key? =

Create an account at your Adjudio dashboard, verify your email, then open
the API Keys page and generate a live key. Use the live key (not a test
key) in production.

= Will this block legitimate checkouts if Adjudio is down? =

No. The plugin fails open — if the API can't be reached, the order
proceeds normally and a note is added for your records.

= Is order data sent anywhere? =

Order total, currency, billing city/country, IP, a device identifier, and
(optionally) customer email/name and a line-item summary are sent to the
Adjudio API for scoring. See Adjudio's privacy policy for details.

== Changelog ==

= 1.1.0 =
* Add HPOS compatibility declaration.
* Send optional customer email, name, and line-item description for richer
  dashboard context and ML signals.
* Stabilize the device identifier across the session.
* Add minimum-order-total threshold and idempotency guard.
* Guard against activation without WooCommerce; fail open on API errors.

= 1.0.0 =
* Initial release.

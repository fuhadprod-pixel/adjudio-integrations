<?php
/**
 * Plugin Name: Adjudio for WooCommerce
 * Description: Real-time AI fraud detection for WooCommerce orders powered by Adjudio.
 * Version: 1.1.0
 * Author: Adjudio
 * Text Domain: adjudio-woocommerce
 * Requires PHP: 7.4
 * Requires at least: 5.8
 * WC requires at least: 6.0
 *
 * HOW TO INSTALL:
 *   1. Upload this file to wp-content/plugins/adjudio-woocommerce/
 *   2. Activate in WordPress Admin → Plugins
 *   3. Go to WooCommerce → Settings → Adjudio tab
 *   4. Enter your API Key and API URL from your Adjudio dashboard
 *   5. Set your preferred action for blocked/review transactions
 *
 * Use a LIVE API key (not sk_test_*) in production: test keys produce
 * ephemeral records that Adjudio purges after one hour.
 */

if (!defined('ABSPATH')) exit;

define('ADJUDIO_WC_VERSION', '1.1.0');

/**
 * Declare High-Performance Order Storage (HPOS) compatibility. Without
 * this WooCommerce shows an "incompatible plugin" warning on modern
 * stores even though we only use the CRUD API (which is HPOS-safe).
 */
add_action('before_woocommerce_init', function () {
    if (class_exists(\Automattic\WooCommerce\Utilities\FeaturesUtil::class)) {
        \Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility('custom_order_tables', __FILE__, true);
    }
});

/**
 * Set a stable device identifier cookie as early as possible (page load)
 * rather than at checkout time, so the value is consistent across the
 * customer's session instead of being minted fresh on their first order.
 *
 * This is a lightweight stand-in for a real JS device fingerprint; a
 * future storefront script can overwrite `adjudio_device_id` with a
 * stronger signal and this plugin will pick it up automatically.
 */
add_action('send_headers', function () {
    if (!isset($_COOKIE['adjudio_device_id']) && !headers_sent()) {
        $id = function_exists('wp_generate_uuid4') ? wp_generate_uuid4() : md5(uniqid('', true));
        $path = defined('COOKIEPATH') && COOKIEPATH ? COOKIEPATH : '/';
        $domain = defined('COOKIE_DOMAIN') ? COOKIE_DOMAIN : '';
        setcookie('adjudio_device_id', $id, time() + (86400 * 365), $path, $domain, is_ssl(), false);
        $_COOKIE['adjudio_device_id'] = $id;
    }
});

/**
 * Boot the plugin only when WooCommerce is present. Activating without
 * WooCommerce should warn, not fatal.
 */
add_action('plugins_loaded', function () {
    if (!class_exists('WooCommerce')) {
        add_action('admin_notices', function () {
            echo '<div class="notice notice-error"><p>'
                . esc_html__('Adjudio for WooCommerce requires WooCommerce to be installed and active.', 'adjudio-woocommerce')
                . '</p></div>';
        });
        return;
    }
    Adjudio_WooCommerce::instance();
});

class Adjudio_WooCommerce {

    private static $instance = null;

    public static function instance() {
        if (self::$instance === null) {
            self::$instance = new self();
        }
        return self::$instance;
    }

    private function __construct() {
        add_filter('woocommerce_settings_tabs_array', [$this, 'add_settings_tab'], 50);
        add_action('woocommerce_settings_tabs_adjudio', [$this, 'settings_page']);
        add_action('woocommerce_update_options_adjudio', [$this, 'update_settings']);
        add_action('woocommerce_checkout_order_processed', [$this, 'analyze_order'], 10, 3);
        add_action('add_meta_boxes', [$this, 'add_order_meta_box']);
    }

    // ─── Settings Tab ───────────────────────────────────────────────

    public function add_settings_tab($tabs) {
        $tabs['adjudio'] = 'Adjudio';
        return $tabs;
    }

    public function settings_page() {
        woocommerce_admin_fields($this->get_settings());
    }

    public function update_settings() {
        woocommerce_update_options($this->get_settings());
    }

    private function get_settings() {
        return [
            'section_title' => [
                'name' => 'Adjudio — AI Fraud Detection',
                'type' => 'title',
                'desc' => 'Connect your WooCommerce store to Adjudio for real-time fraud analysis on every order.',
            ],
            'enabled' => [
                'name'    => 'Enable Adjudio',
                'type'    => 'checkbox',
                'desc'    => 'Analyze orders at checkout',
                'id'      => 'adjudio_enabled',
                'default' => 'yes',
            ],
            'api_key' => [
                'name'     => 'API Key',
                'type'     => 'password',
                'desc'     => 'Your live API key from the Adjudio dashboard → API Keys page.',
                'id'       => 'adjudio_api_key',
                'desc_tip' => true,
            ],
            'api_url' => [
                'name'     => 'API URL',
                'type'     => 'text',
                'desc'     => 'Your Adjudio API base (e.g. <code>https://api.adjudio.com/api/v1</code>).',
                'id'       => 'adjudio_api_url',
                'default'  => 'https://api.adjudio.com/api/v1',
                'desc_tip' => true,
            ],
            'min_amount' => [
                'name'              => 'Minimum order total to analyze',
                'type'              => 'number',
                'desc'             => 'Skip analysis for orders below this amount (in store currency). Set 0 to analyze every order.',
                'id'               => 'adjudio_min_amount',
                'default'          => '0',
                'desc_tip'         => true,
                'custom_attributes' => ['min' => '0', 'step' => '0.01'],
            ],
            'blocked_action' => [
                'name'    => 'When Blocked',
                'type'    => 'select',
                'desc'    => 'What to do when Adjudio blocks a transaction.',
                'id'      => 'adjudio_blocked_action',
                'options' => [
                    'cancel' => 'Cancel order immediately',
                    'hold'   => 'Place order on hold for manual review',
                ],
                'default' => 'cancel',
            ],
            'review_action' => [
                'name'    => 'When Review',
                'type'    => 'select',
                'desc'    => 'What to do when Adjudio flags a transaction for review.',
                'id'      => 'adjudio_review_action',
                'options' => [
                    'hold'    => 'Place order on hold',
                    'process' => 'Process normally (review in Adjudio dashboard)',
                ],
                'default' => 'hold',
            ],
            'section_end' => [
                'type' => 'sectionend',
            ],
        ];
    }

    // ─── Order Analysis ─────────────────────────────────────────────

    public function analyze_order($order_id, $posted_data, $order) {
        if (get_option('adjudio_enabled', 'yes') !== 'yes') return;

        // Idempotency: never double-score the same order (some gateways
        // can re-trigger checkout processing).
        if ($order->get_meta('_adjudio_final_status')) return;

        $api_key = get_option('adjudio_api_key');
        $api_url = rtrim(get_option('adjudio_api_url', 'https://api.adjudio.com/api/v1'), '/');

        if (empty($api_key) || empty($api_url)) return;

        // Optional spend floor — cheap orders are rarely worth a call.
        $min_amount = (float) get_option('adjudio_min_amount', 0);
        if ($min_amount > 0 && (float) $order->get_total() < $min_amount) return;

        $payload = [
            'transaction_id' => (string) $order_id,
            'amount'         => (float) $order->get_total(),
            'currency'       => $order->get_currency(),
            'device_id'      => $this->get_device_id(),
            'ip'             => $order->get_customer_ip_address(),
            'location'       => trim($order->get_billing_city() . ', ' . $order->get_billing_country(), ', '),
            'timestamp'      => gmdate('Y-m-d\TH:i:s\Z'),
        ];

        // Optional enrichment — turns dashboard rows from "123" into
        // "Sarah Chen — Wireless headphones x1" and feeds the customer
        // history signals the ML model uses. All optional server-side.
        $email = $order->get_billing_email();
        if (!empty($email)) {
            $payload['customer_email'] = $email;
        }
        $name = trim($order->get_formatted_billing_full_name());
        if (!empty($name)) {
            $payload['customer_name'] = $name;
        }
        $description = $this->build_description($order);
        if (!empty($description)) {
            $payload['description'] = $description;
        }

        $response = wp_remote_post($api_url . '/analyze', [
            'timeout' => 5,
            'headers' => [
                'Content-Type' => 'application/json',
                'X-API-KEY'    => $api_key,
            ],
            'body' => wp_json_encode($payload),
        ]);

        // Fail OPEN: a transport error or unreachable API must never block
        // a legitimate checkout. Mirror Adjudio's own "review on ML down"
        // posture — log a note and let the order proceed normally.
        if (is_wp_error($response)) {
            $order->add_order_note('Adjudio: Could not reach API — ' . $response->get_error_message());
            return;
        }

        $code = (int) wp_remote_retrieve_response_code($response);
        $body = json_decode(wp_remote_retrieve_body($response), true);

        if ($code >= 400 || empty($body) || !isset($body['final_status'])) {
            $note = 'Adjudio: API error (HTTP ' . $code . ').';
            if (!empty($body['message'])) {
                $note .= ' ' . sanitize_text_field($body['message']);
            }
            $order->add_order_note($note);
            return;
        }

        // Store full result as order meta.
        $order->update_meta_data('_adjudio_risk_score', $body['risk_score'] ?? 0);
        $order->update_meta_data('_adjudio_risk_level', $body['risk_level'] ?? 'unknown');
        $order->update_meta_data('_adjudio_final_status', $body['final_status']);
        $order->update_meta_data('_adjudio_decision_source', $body['decision_source'] ?? '');
        $order->update_meta_data('_adjudio_response', wp_json_encode($body));
        $order->save();

        $status = $body['final_status'];
        $score  = $body['risk_score'] ?? 0;
        $level  = $body['risk_level'] ?? 'unknown';

        $order->add_order_note(sprintf(
            'Adjudio: %s (Score: %s, Level: %s, Source: %s)',
            strtoupper($status),
            $score,
            $level,
            $body['decision_source'] ?? 'unknown'
        ));

        if ($status === 'blocked') {
            $action = get_option('adjudio_blocked_action', 'cancel');
            if ($action === 'cancel') {
                $order->update_status('cancelled', 'Adjudio: Transaction blocked — suspected fraud.');
            } else {
                $order->update_status('on-hold', 'Adjudio: Transaction blocked — held for review.');
            }
        } elseif ($status === 'review') {
            $action = get_option('adjudio_review_action', 'hold');
            if ($action === 'hold') {
                $order->update_status('on-hold', 'Adjudio: Flagged for manual review.');
            }
        }
    }

    /**
     * Compact, human-readable line-item summary, capped at the API's
     * 500-char description limit.
     */
    private function build_description($order) {
        $items = [];
        foreach ($order->get_items() as $item) {
            $items[] = $item->get_name() . ' x' . $item->get_quantity();
        }
        if (empty($items)) return '';
        return mb_substr(implode(', ', $items), 0, 500);
    }

    private function get_device_id() {
        if (isset($_COOKIE['adjudio_device_id'])) {
            return sanitize_text_field(wp_unslash($_COOKIE['adjudio_device_id']));
        }
        // Cookie missing (e.g. headless checkout) — derive a stable-ish
        // fallback from request context so velocity signals still group.
        $seed = ($_SERVER['REMOTE_ADDR'] ?? '') . '|' . ($_SERVER['HTTP_USER_AGENT'] ?? '');
        return 'srv_' . md5($seed);
    }

    // ─── Order Meta Box (Admin) ─────────────────────────────────────

    public function add_order_meta_box() {
        // HPOS order screen.
        add_meta_box(
            'adjudio_order_analysis',
            'Adjudio Risk Analysis',
            [$this, 'render_order_meta_box'],
            'woocommerce_page_wc-orders',
            'side',
            'high'
        );
        // Legacy CPT order screen.
        add_meta_box(
            'adjudio_order_analysis',
            'Adjudio Risk Analysis',
            [$this, 'render_order_meta_box'],
            'shop_order',
            'side',
            'high'
        );
    }

    public function render_order_meta_box($post_or_order) {
        $order = ($post_or_order instanceof \WC_Order)
            ? $post_or_order
            : wc_get_order($post_or_order->ID);

        if (!$order) return;

        $status = $order->get_meta('_adjudio_final_status');
        if (!$status) {
            echo '<p style="color:#999;">No Adjudio analysis for this order.</p>';
            return;
        }

        $score  = $order->get_meta('_adjudio_risk_score');
        $level  = $order->get_meta('_adjudio_risk_level');
        $source = $order->get_meta('_adjudio_decision_source');

        $status_colors = [
            'approved' => '#16a34a',
            'review'   => '#d97706',
            'blocked'  => '#dc2626',
        ];
        $color = $status_colors[$status] ?? '#6b7280';

        echo '<div style="padding:8px 0;">';
        echo '<p><strong>Decision:</strong> <span style="color:' . esc_attr($color) . ';font-weight:bold;text-transform:uppercase;">' . esc_html($status) . '</span></p>';
        echo '<p><strong>Risk Score:</strong> ' . esc_html($score) . '/100</p>';
        echo '<p><strong>Risk Level:</strong> ' . esc_html(ucfirst($level)) . '</p>';
        echo '<p><strong>Source:</strong> ' . esc_html($source) . '</p>';
        echo '</div>';
    }
}

<?php
/**
 * Removes plugin options when the plugin is deleted (not just deactivated).
 * Order meta (_adjudio_*) is intentionally left intact so historical
 * fraud decisions remain on past orders for the merchant's records.
 */

if (!defined('WP_UNINSTALL_PLUGIN')) exit;

$options = [
    'adjudio_enabled',
    'adjudio_api_key',
    'adjudio_api_url',
    'adjudio_min_amount',
    'adjudio_blocked_action',
    'adjudio_review_action',
];

foreach ($options as $option) {
    delete_option($option);
}

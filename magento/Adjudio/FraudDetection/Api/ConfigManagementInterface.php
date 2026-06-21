<?php
/**
 * Service contract for the Adjudio config-push endpoint.
 *
 * Called by Adjudio (authenticated with the integration access token) the
 * moment the merchant activates the integration, so the webhook URL + secret
 * are written into the store automatically — no manual copy/paste.
 */

declare(strict_types=1);

namespace Adjudio\FraudDetection\Api;

interface ConfigManagementInterface
{
    /**
     * Store the Adjudio webhook URL + shared secret and enable the module.
     *
     * @param string $webhookUrl
     * @param string $webhookSecret
     * @return bool
     */
    public function setConfig(string $webhookUrl, string $webhookSecret): bool;
}

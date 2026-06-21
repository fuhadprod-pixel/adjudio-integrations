<?php
/**
 * Emit a placed order to the Adjudio-hosted webhook.
 *
 * Hosted model: this module holds NO Adjudio API key and runs NO scoring
 * or verdict logic. On `sales_order_place_after` it simply POSTs the order
 * id to your Adjudio webhook URL, signed with the per-store shared secret.
 * Adjudio then fetches the order over Magento's REST API, scores it, and
 * holds / cancels / comments server-side.
 *
 * Fails OPEN: any error is logged and checkout proceeds normally — fraud
 * analysis must never break a sale.
 */

declare(strict_types=1);

namespace Adjudio\FraudDetection\Observer;

use Magento\Framework\App\Config\ScopeConfigInterface;
use Magento\Framework\Encryption\EncryptorInterface;
use Magento\Framework\Event\Observer;
use Magento\Framework\Event\ObserverInterface;
use Magento\Framework\HTTP\Client\Curl;
use Magento\Framework\Serialize\Serializer\Json;
use Psr\Log\LoggerInterface;

class EmitOrderWebhook implements ObserverInterface
{
    private const XML_ENABLED = 'adjudio/general/enabled';
    private const XML_WEBHOOK_URL = 'adjudio/general/webhook_url';
    private const XML_WEBHOOK_SECRET = 'adjudio/general/webhook_secret';

    public function __construct(
        private readonly ScopeConfigInterface $scopeConfig,
        private readonly Curl $curl,
        private readonly EncryptorInterface $encryptor,
        private readonly Json $json,
        private readonly LoggerInterface $logger
    ) {
    }

    public function execute(Observer $observer): void
    {
        try {
            if (!$this->scopeConfig->isSetFlag(self::XML_ENABLED)) {
                return;
            }

            /** @var \Magento\Sales\Model\Order $order */
            $order = $observer->getEvent()->getOrder();
            if (!$order) {
                return;
            }

            $url = trim((string) $this->scopeConfig->getValue(self::XML_WEBHOOK_URL));
            $secret = $this->encryptor->decrypt((string) $this->scopeConfig->getValue(self::XML_WEBHOOK_SECRET));
            if ($url === '' || $secret === '') {
                return;
            }

            $payload = [
                'order_id'     => (string) $order->getId(),
                'increment_id' => (string) $order->getIncrementId(),
            ];

            $this->curl->setTimeout(5);
            $this->curl->addHeader('Content-Type', 'application/json');
            $this->curl->addHeader('x-adjudio-secret', $secret);
            $this->curl->post($url, $this->json->serialize($payload));
            // Response is intentionally ignored — Adjudio acts on the order
            // asynchronously via REST; the emitter never blocks checkout.
        } catch (\Throwable $e) {
            $this->logger->error('[Adjudio] emit failed: ' . $e->getMessage());
        }
    }
}

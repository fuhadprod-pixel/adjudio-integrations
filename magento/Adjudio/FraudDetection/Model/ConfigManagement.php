<?php
/**
 * Writes the Adjudio webhook URL + secret into store config when Adjudio
 * calls POST /rest/V1/adjudio/config on connect. The secret is encrypted at
 * rest (same as the admin "obscure" field), so the emitter can decrypt it.
 */

declare(strict_types=1);

namespace Adjudio\FraudDetection\Model;

use Adjudio\FraudDetection\Api\ConfigManagementInterface;
use Magento\Framework\App\Cache\TypeListInterface;
use Magento\Framework\App\Config\Storage\WriterInterface;
use Magento\Framework\Encryption\EncryptorInterface;

class ConfigManagement implements ConfigManagementInterface
{
    private const XML_ENABLED = 'adjudio/general/enabled';
    private const XML_WEBHOOK_URL = 'adjudio/general/webhook_url';
    private const XML_WEBHOOK_SECRET = 'adjudio/general/webhook_secret';

    public function __construct(
        private readonly WriterInterface $configWriter,
        private readonly EncryptorInterface $encryptor,
        private readonly TypeListInterface $cacheTypeList
    ) {
    }

    public function setConfig(string $webhookUrl, string $webhookSecret): bool
    {
        $this->configWriter->save(self::XML_WEBHOOK_URL, $webhookUrl);
        $this->configWriter->save(self::XML_WEBHOOK_SECRET, $this->encryptor->encrypt($webhookSecret));
        $this->configWriter->save(self::XML_ENABLED, '1');

        // Make the new config visible without a manual cache flush.
        $this->cacheTypeList->cleanType('config');

        return true;
    }
}

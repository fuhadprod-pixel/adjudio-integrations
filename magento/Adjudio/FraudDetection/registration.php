<?php
/**
 * Adjudio Fraud Detection — module registration.
 */

declare(strict_types=1);

use Magento\Framework\Component\ComponentRegistrar;

ComponentRegistrar::register(
    ComponentRegistrar::MODULE,
    'Adjudio_FraudDetection',
    __DIR__
);

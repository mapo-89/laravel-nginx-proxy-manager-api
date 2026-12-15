<?php

namespace Mapo89\LaravelNginxProxyManagerApi\Api\Utils;

use RuntimeException;

final class ApiRequestException extends RuntimeException
{
    public function __construct(public readonly int $status, public readonly ?string $retryAfter = null)
    {
        parent::__construct('Nginx Proxy Manager request failed (HTTP '.$status.').', $status);
    }
}

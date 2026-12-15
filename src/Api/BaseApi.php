<?php

namespace Mapo89\LaravelNginxProxyManagerApi\Api;

use Mapo89\LaravelNginxProxyManagerApi\Api\Utils\ApiClient;

abstract class BaseApi
{
    protected ApiClient $client;

    public function __construct(ApiClient $client)
    {
        $this->client = $client;
    }

    /** @return array<array-key, mixed> */
    protected function arrayResponse(mixed $response): array
    {
        if (! is_array($response)) {
            throw new \RuntimeException('Nginx Proxy Manager returned an unexpected response. Expected a JSON object or array.');
        }

        return $response;
    }
}

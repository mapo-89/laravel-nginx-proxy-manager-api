<?php

namespace Mapo89\LaravelNginxProxyManagerApi\Api;

class Health extends BaseApi
{
    /**
     * @return array<array-key, mixed>
     */
    public function check(): array
    {
        return $this->arrayResponse($this->client->get('/'));
    }
}

<?php

namespace Mapo89\LaravelNginxProxyManagerApi\Api;

use Illuminate\Support\Facades\Validator;
use Illuminate\Validation\ValidationException;
use Mapo89\LaravelNginxProxyManagerApi\Api\Utils\ApiClient;
use Mapo89\LaravelNginxProxyManagerApi\Constants\ProxyType;
use Mapo89\LaravelNginxProxyManagerApi\Models\ProxyHost;

class Hosts extends BaseApi
{
    public function __construct(ApiClient $client, protected string $proxyType = ProxyType::PROXY)
    {
        parent::__construct($client);

        if (! in_array($proxyType, [ProxyType::PROXY, ProxyType::REDIRECTION, ProxyType::DEAD], true)) {
            throw new \InvalidArgumentException("Unknown proxy type: {$proxyType}");
        }
    }

    /** @return array<array-key, mixed> */
    public function all(): array
    {
        return $this->arrayResponse($this->client->get("nginx/{$this->proxyType}-hosts"));
    }

    /** @return array<array-key, mixed> */
    public function find(int $id): array
    {
        return $this->arrayResponse($this->client->get("nginx/{$this->proxyType}-hosts/{$id}"));
    }

    /**
     * @param  array<string, mixed>  $data
     * @return array<array-key, mixed>
     */
    public function update(int $id, array $data): array
    {
        $this->validateHostData($data, $this->proxyType, partial: true);
        $endpoint = "nginx/{$this->proxyType}-hosts/{$id}";
        $data = $this->serializeHostData($data);

        if (! array_key_exists('enabled', $data)) {
            return $this->arrayResponse($this->client->put($endpoint, $data));
        }

        $enabled = $data['enabled'];
        unset($data['enabled']);
        $host = $this->arrayResponse($this->client->getFresh($endpoint));
        $current = $host['enabled'] ?? null;

        if (! in_array($current, [true, false, 1, 0], true)) {
            throw new \RuntimeException('Nginx Proxy Manager did not return the current host state.');
        }

        // The proxy update endpoint renders the access list on every supported NPM version.
        if ($enabled && ! $current && $this->proxyType === ProxyType::PROXY) {
            return $this->arrayResponse($this->client->put($endpoint, ['enabled' => true] + $data));
        }

        // Disable first so later field updates cannot reconfigure the running host.
        if (! $enabled && $current) {
            $this->client->post($endpoint.'/disable');
        }

        if ($data !== []) {
            $host = $this->arrayResponse($this->client->put($endpoint, $data));
        }

        // Apply field changes before bringing a disabled host online.
        if ($enabled && ! $current) {
            $this->client->post($endpoint.'/enable');
        }

        return (bool) $current === $enabled
            ? $host
            : $this->arrayResponse($this->client->getFresh($endpoint));
    }

    public function delete(int $id): mixed
    {
        return $this->client->delete("nginx/{$this->proxyType}-hosts/{$id}");
    }

    /**
     * @param  array<string, mixed>  $data
     * @param  array<string, mixed>|string  $firstArg
     * @return array<array-key, mixed>
     */
    public function create(array|string $firstArg, array $data = []): array
    {
        $type = is_string($firstArg) ? $firstArg : $this->proxyType;
        $data = is_array($firstArg) ? $firstArg : $data;

        if ($type !== ProxyType::PROXY) {
            throw new \InvalidArgumentException("Host creation is not supported for type: {$type}");
        }

        $this->validateHostData($data, $type);

        $host = new ProxyHost($data);

        return $this->arrayResponse($this->client->post('nginx/proxy-hosts', $this->serializeHostData($host->toArray())));
    }

    /** @param  array<string, mixed>  $data */
    protected function validateHostData(array $data, string $type, bool $partial = false): void
    {
        if ($partial && $data === []) {
            throw ValidationException::withMessages(['data' => 'At least one host field is required.']);
        }

        $rules = [
            'domain_names' => $partial ? 'sometimes|required|array|list|min:1|max:100' : 'required|array|list|min:1|max:100',
            'domain_names.*' => 'required|string|distinct:strict',
            'certificate_id' => 'sometimes|required|integer|min:0',
            'ssl_forced' => 'sometimes|required|boolean',
            'hsts_enabled' => 'sometimes|required|boolean',
            'hsts_subdomains' => 'sometimes|required|boolean',
            'http2_support' => 'sometimes|required|boolean',
            'advanced_config' => 'sometimes|string',
            'enabled' => 'sometimes|required|boolean',
            'meta' => 'sometimes|array',
        ];

        $rules += match ($type) {
            ProxyType::REDIRECTION => [
                'forward_scheme' => 'sometimes|required|string|in:auto,http,https',
                'forward_domain_name' => 'sometimes|required|string',
                'forward_http_code' => 'sometimes|required|integer|min:300|max:308',
                'preserve_path' => 'sometimes|required|boolean',
                'block_exploits' => 'sometimes|required|boolean',
            ],
            ProxyType::PROXY => [
                'forward_scheme' => 'sometimes|required|string|in:http,https',
                'forward_host' => 'sometimes|required|string|max:255',
                'forward_port' => 'sometimes|required|integer|min:1|max:65535',
                'trust_forwarded_proto' => 'sometimes|required|boolean',
                'block_exploits' => 'sometimes|required|boolean',
                'caching_enabled' => 'sometimes|required|boolean',
                'allow_websocket_upgrade' => 'sometimes|required|boolean',
                'access_list_id' => 'sometimes|required|integer|min:0',
                'locations' => 'sometimes|array|list',
                'locations.*' => 'required|array:id,path,forward_scheme,forward_host,forward_port,forward_path,advanced_config,access_list_id',
                'locations.*.id' => 'sometimes|nullable|integer',
                'locations.*.path' => 'required|string',
                'locations.*.forward_scheme' => 'required|string|in:http,https',
                'locations.*.forward_host' => 'required|string|max:255',
                'locations.*.forward_port' => 'required|integer|min:1|max:65535',
                'locations.*.forward_path' => 'sometimes|string',
                'locations.*.advanced_config' => 'sometimes|string',
                'locations.*.access_list_id' => 'sometimes|required|integer|min:0',
            ],
            default => [],
        };

        $topLevelRules = array_filter(array_keys($rules), static fn (string $key): bool => ! str_contains($key, '.'));
        $unknown = array_diff(array_keys($data), $topLevelRules);
        if ($unknown !== []) {
            throw ValidationException::withMessages(array_fill_keys($unknown, 'This field is not supported for this host type.'));
        }

        foreach (['meta', 'locations'] as $field) {
            if (array_key_exists($field, $data) && ! is_array($data[$field])) {
                throw ValidationException::withMessages([$field => 'This field must be an array.']);
            }
        }

        Validator::make($data, $rules)->validate();
    }

    /**
     * @param  array<string, mixed>  $data
     * @return array<string, mixed>
     */
    protected function serializeHostData(array $data): array
    {
        foreach (['ssl_forced', 'hsts_enabled', 'hsts_subdomains', 'http2_support', 'enabled', 'trust_forwarded_proto',
            'block_exploits', 'caching_enabled', 'allow_websocket_upgrade', 'preserve_path'] as $field) {
            if (array_key_exists($field, $data)) {
                $data[$field] = (bool) $data[$field];
            }
        }

        foreach (['forward_port', 'certificate_id', 'access_list_id', 'forward_http_code'] as $field) {
            if (array_key_exists($field, $data)) {
                $data[$field] = (int) $data[$field];
            }
        }

        if (array_key_exists('meta', $data)) {
            $data['meta'] = (object) $data['meta'];
        }

        if (isset($data['locations'])) {
            foreach ($data['locations'] as &$location) {
                if (($location['id'] ?? null) === '') {
                    $location['id'] = null;
                }

                foreach (['id', 'forward_port', 'access_list_id'] as $field) {
                    if (isset($location[$field])) {
                        $location[$field] = (int) $location[$field];
                    }
                }
            }
        }

        return $data;
    }
}

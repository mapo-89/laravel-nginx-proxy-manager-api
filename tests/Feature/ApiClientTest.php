<?php

use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Config;
use Illuminate\Support\Facades\Http;
use Mapo89\LaravelNginxProxyManagerApi\Api\Utils\ApiClient;
use Mapo89\LaravelNginxProxyManagerApi\Api\Utils\ApiRequestException;
use Mapo89\LaravelNginxProxyManagerApi\Api\Utils\TwoFactorRequiredException;
use Mapo89\LaravelNginxProxyManagerApi\NginxProxyManagerApi;

beforeEach(function () {
    Config::set('nginx-proxy-manager-api.base_url', 'http://localhost');
    Config::set('nginx-proxy-manager-api.email', 'test@example.com');
    Config::set('nginx-proxy-manager-api.password', 'secret');
});

it('adds api to base url automatically', function () {

    fakeNpmApi();

    $api = NginxProxyManagerApi::make();
    $api->health()->check();

    Http::assertSent(fn ($request) => str_contains($request->url(), '/api/')
    );
});

it('throws exception for invalid http method', function () {

    $client = new ApiClient;
    $client->execute('invalid');

})->throws(InvalidArgumentException::class);

it('retrieves api token', function () {

    fakeNpmApi();

    $client = new ApiClient;
    expect($client->getToken())->toBe('test-token');
});

it('caches the token', function () {
    fakeNpmApi();
    $client = new ApiClient;
    $client->getToken();
    $client->getToken();
    Http::assertSentCount(1);
});

it('isolates cached tokens for different passwords', function () {
    Http::preventStrayRequests();
    Http::fake(['*tokens' => Http::sequence()->push(['token' => 'first'])->push(['token' => 'second'])]);

    $first = new ApiClient(['password' => 'first-password']);
    $second = new ApiClient(['password' => 'second-password']);

    expect($first->getToken())->toBe('first')
        ->and($second->getToken())->toBe('second')
        ->and($first->getToken())->toBe('first')
        ->and($second->getToken())->toBe('second');

    Http::assertSentCount(2);
});

it('does not use a cached token to authenticate an invalid password', function () {
    Http::preventStrayRequests();
    Http::fake(['*tokens' => Http::sequence()->push(['token' => 'valid'])->push([], 401)]);

    expect((new ApiClient(['password' => 'valid-password']))->getToken())->toBe('valid');
    expect(fn () => (new ApiClient(['password' => 'invalid-password']))->getToken())
        ->toThrow(RuntimeException::class);

    Http::assertSentCount(2);
});

it('invalidates only the rejected credentials token on unauthorized responses', function () {
    Http::preventStrayRequests();
    Http::fake([
        '*tokens' => Http::sequence()->push(['token' => 'first'])->push(['token' => 'second'])->push(['token' => 'renewed-second']),
        '*proxy-hosts' => Http::sequence()->push([], 401)->push([]),
    ]);

    $first = new ApiClient(['password' => 'first-password']);
    $second = new ApiClient(['password' => 'second-password']);
    $first->getToken();
    $second->getToken();
    $second->get('nginx/proxy-hosts');

    expect($first->getToken())->toBe('first')
        ->and($second->getToken())->toBe('renewed-second');

    Http::assertSentCount(5);
});

it('caches GET responses when enabled', function () {
    Config::set('nginx-proxy-manager-api.cache_responses', true);
    Config::set('nginx-proxy-manager-api.response_cache_ttl', 60);

    fakeNpmApi([
        '*' => Http::response(['data' => 'ok'], 200),
    ]);

    $client = new ApiClient;
    $first = $client->get('nginx/test');
    $second = $client->get('nginx/test');

    expect($first)->toEqual(['data' => 'ok']);
    expect($second)->toEqual(['data' => 'ok']);
    Http::assertSentCount(2);
});

it('rejects unsuccessful API responses without exposing their bodies', function () {
    Http::fake(['*tokens' => Http::response(['token' => 'token']), '*' => Http::response(['secret' => 'private-response'], 500)]);
    try {
        (new ApiClient)->get('nginx/proxy-hosts');
        $this->fail('Expected a failed API request.');
    } catch (RuntimeException $exception) {
        expect($exception->getMessage())->not->toContain('private-response')->toContain('500');
    }
});

it('refreshes an expired token once', function () {
    Http::fake(['*tokens' => Http::sequence()->push(['token' => 'old'])->push(['token' => 'new']), '*proxy-hosts' => Http::sequence()->push([], 401)->push([])]);
    (new ApiClient)->get('nginx/proxy-hosts');
    Http::assertSentCount(4);
    Http::assertSent(fn ($request) => $request->hasHeader('Authorization', 'Bearer new'));
});

it('normalizes resource endpoints and passes explicit timeouts', function () {
    Http::fake(function ($request, $options) {
        expect($options['timeout'])->toBe(12)->and($options['connect_timeout'])->toBe(2)->and($options['allow_redirects'])->toBeFalse();

        return Http::response(str_ends_with($request->url(), '/tokens') ? ['token' => 'token'] : []);
    });
    (new ApiClient(['url' => 'http://localhost/api/', 'email' => 'test@example.com', 'password' => 'secret', 'timeout' => 12, 'connect_timeout' => 2]))->get('/nginx/proxy-hosts');
    Http::assertSent(fn ($request) => $request->url() === 'http://localhost/api/nginx/proxy-hosts');
});

it('supports finding updating and deleting hosts', function () {
    Http::fake(['*tokens' => Http::response(['token' => 'token']), '*' => Http::response([])]);
    $hosts = NginxProxyManagerApi::make()->hosts('proxy');
    $hosts->find(7);
    $hosts->update(7, ['domain_names' => ['example.test']]);
    $hosts->delete(7);
    foreach (['GET', 'PUT', 'DELETE'] as $method) {
        Http::assertSent(fn ($request) => $request->method() === $method && $request->url() === 'http://localhost/api/nginx/proxy-hosts/7');
    }
});

it('recognizes two-factor challenges without caching them as API tokens', function () {
    Http::preventStrayRequests();
    Http::fake(['*tokens' => Http::response(['requires_2fa' => true, 'challenge_token' => 'private-challenge'])]);
    try {
        (new ApiClient)->getToken();
        $this->fail('Expected two-factor authentication to be required.');
    } catch (TwoFactorRequiredException $exception) {
        expect($exception->getMessage())->not->toContain('private-challenge');
    }
});

it('exchanges a two-factor challenge and code for a usable token', function () {
    Http::preventStrayRequests();
    Http::fake([
        '*tokens' => Http::response(['requires_2fa' => true, 'challenge_token' => 'private-challenge']),
        '*tokens/2fa' => Http::response(['token' => 'session-token', 'expires' => '2027-01-01T00:00:00Z']),
    ]);
    expect((new ApiClient)->authenticate('012345'))->toBe(['token' => 'session-token', 'expires' => '2027-01-01T00:00:00Z', 'two_factor' => true]);
    Http::assertSent(fn ($request) => str_ends_with($request->url(), '/tokens/2fa') && $request['challenge_token'] === 'private-challenge' && $request['code'] === '012345');
    Http::assertSentCount(2);
});

it('uses an explicit bearer without logging in again or retrying a rejected write', function () {
    Http::preventStrayRequests();
    Http::fake(['*proxy-hosts' => Http::response([], 401)]);
    expect(fn () => (new ApiClient(['url' => 'https://npm.test', 'token' => 'session-token']))->post('nginx/proxy-hosts', []))->toThrow(RuntimeException::class);
    Http::assertSentCount(1);
    Http::assertSent(fn ($request) => $request->hasHeader('Authorization', 'Bearer session-token'));
});

it('renews a session through the authenticated refresh endpoint', function () {
    Http::preventStrayRequests();
    Http::fake(['*tokens' => Http::response(['token' => 'new-session', 'expires' => '2027-01-01T00:00:00Z'])]);
    expect((new ApiClient)->refreshToken('old-session'))->toBe(['token' => 'new-session', 'expires' => '2027-01-01T00:00:00Z']);
    Http::assertSent(fn ($request) => $request->method() === 'GET' && $request->hasHeader('Authorization', 'Bearer old-session'));
    Http::assertSentCount(1);
});

it('renews a session with only its token and instance URL', function () {
    Config::set('nginx-proxy-manager-api.email', null);
    Config::set('nginx-proxy-manager-api.password', null);
    Http::preventStrayRequests();
    Http::fake(['https://npm.test/api/tokens' => Http::response(['token' => 'renewed-session', 'expires' => '2027-01-01T00:00:00Z'])]);

    $client = new ApiClient(['url' => 'https://npm.test']);

    expect($client->refreshToken('existing-session')['token'])->toBe('renewed-session');
    Http::assertSentCount(1);
    Http::assertSent(fn ($request) => $request->method() === 'GET'
        && $request->url() === 'https://npm.test/api/tokens'
        && $request->hasHeader('Authorization', 'Bearer existing-session'));
});

it('rejects an empty refresh token before making requests', function (string $token) {
    Http::preventStrayRequests();

    expect(fn () => (new ApiClient)->refreshToken($token))->toThrow(InvalidArgumentException::class);

    Http::assertNothingSent();
})->with(['', '   ']);

it('still requires credentials for login and an instance URL for renewal', function () {
    Config::set('nginx-proxy-manager-api.email', null);
    Config::set('nginx-proxy-manager-api.password', null);
    Http::preventStrayRequests();

    expect(fn () => (new ApiClient(['url' => 'https://npm.test']))->getToken())
        ->toThrow(InvalidArgumentException::class);
    expect(fn () => (new ApiClient(['url' => null]))->refreshToken('existing-session'))
        ->toThrow(InvalidArgumentException::class);

    Http::assertNothingSent();
});

it('requires password credentials specifically for authenticate', function () {
    Config::set('nginx-proxy-manager-api.email', null);
    Config::set('nginx-proxy-manager-api.password', null);
    Http::fake();
    $client = new ApiClient(['url' => 'https://npm.example.test', 'token' => 'fixture']);

    expect(fn () => $client->authenticate())->toThrow(InvalidArgumentException::class);
    expect($client->getToken())->toBe('fixture');
    Http::assertNothingSent();
});

it('exposes an HTTP status and retry information without the response body', function (?string $retryAfter) {
    Http::fake(['*' => Http::response(['private' => 'sensitive'], 429, $retryAfter === null ? [] : ['Retry-After' => $retryAfter])]);
    $client = new ApiClient(['url' => 'https://npm.example.test', 'token' => 'fixture']);

    try {
        $client->get();
        $this->fail('Expected an API request exception.');
    } catch (ApiRequestException $exception) {
        expect($exception->status)->toBe(429)
            ->and($exception->getCode())->toBe(429)
            ->and($exception->retryAfter)->toBe($retryAfter)
            ->and($exception->getMessage())->not->toContain('sensitive');
    }
})->with(['2', '0', null]);

it('falls through directly to HTTP after a response cache miss', function () {
    Cache::shouldReceive('get')->once()->andReturnNull();
    Cache::shouldReceive('put')->once();
    Http::fake(['*' => Http::response(['status' => 'OK'])]);

    $client = new ApiClient(['url' => 'https://npm.example.test', 'token' => 'fixture', 'cache_responses' => true]);

    expect($client->get())->toBe(['status' => 'OK']);
    Http::assertSentCount(1);
});

it('isolates cached responses by bearer identity and raw representation', function () {
    Http::fake(['*' => Http::sequence()->push(['account' => 'first'])->push(['account' => 'second'])->push('raw')]);
    $config = ['url' => 'https://npm.example.test', 'cache_responses' => true];
    $first = new ApiClient([...$config, 'token' => 'first']);
    $second = new ApiClient([...$config, 'token' => 'second']);

    expect($first->get())->toBe(['account' => 'first'])
        ->and($second->get())->toBe(['account' => 'second'])
        ->and($first->get())->toBe(['account' => 'first'])
        ->and($first->get(asArray: false))->toBe('raw');
    Http::assertSentCount(3);
});

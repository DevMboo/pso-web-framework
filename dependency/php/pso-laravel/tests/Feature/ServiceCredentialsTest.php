<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use Orchestra\Testbench\TestCase;
use Pso\Laravel\ServiceClient;
use Pso\Laravel\UpstreamException;
use Pso\Security\ServiceTokenException;
use Pso\Security\ServiceTokens;
use Pso\Settings\ConfigurationException;
use Pso\Settings\OAuthClientSettings;
use Pso\Settings\PsoSettings;
use Pso\Tests\Support\IntrospectionServer;
use Psr\Log\AbstractLogger;

/**
 * Service credentials (client credentials and RFC 8693 token exchange) against a REAL local HTTP identity provider and upstream (php -S on
 * loopback, plain http outside production): no mock of the HTTP layer.
 */
final class ServiceCredentialsTest extends TestCase
{
    private const SECRET = 's3cr:et &x';
    private const CLIENT = 'svc client';

    private static IntrospectionServer $server;

    public static function setUpBeforeClass(): void
    {
        self::$server = new IntrospectionServer('oauth-router.php');
    }

    public static function tearDownAfterClass(): void
    {
        self::$server->stop();
    }

    protected function setUp(): void
    {
        parent::setUp();
        self::$server->clear();
        @unlink(self::$server->dir . '/issued');
        @unlink(self::$server->dir . '/expires');
        self::$server->mode('ok');
    }

    /** @param array<string, string> $over */
    private static function settings(array $over = []): PsoSettings
    {
        $port = (string) self::$server->port;
        return PsoSettings::fromEnvironment(array_filter($over + [
            'PSO_SERVICE_NAME' => 'orders',
            'PSO_UPSTREAM_USERS_SERVICE' => "127.0.0.1:{$port}", 'PSO_UPSTREAM_USERS_SERVICE_TLS' => 'false', 'PSO_UPSTREAM_USERS_SERVICE_PREFIX' => '/users',
            'PSO_UPSTREAM_USERS_SERVICE_AUTH' => 'client-credentials', 'PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE' => 'users.read users.write',
            'PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE' => 'users-service',
            'PSO_UPSTREAM_LEDGER' => "127.0.0.1:{$port}", 'PSO_UPSTREAM_LEDGER_TLS' => 'false', 'PSO_UPSTREAM_LEDGER_PREFIX' => '/ledger',
            'PSO_UPSTREAM_LEDGER_AUTH' => 'token-exchange', 'PSO_UPSTREAM_LEDGER_AUTH_AUDIENCE' => 'ledger', 'PSO_UPSTREAM_LEDGER_AUTH_RESOURCE' => 'https://ledger.example/api',
            'PSO_UPSTREAM_LEDGER_AUTH_SCOPE' => 'ledger:read',
            'PSO_UPSTREAM_PLAIN' => "127.0.0.1:{$port}", 'PSO_UPSTREAM_PLAIN_TLS' => 'false', 'PSO_UPSTREAM_PLAIN_PREFIX' => '/plain',
            'PSO_OAUTH_TOKEN_URI' => self::$server->url('token'), 'PSO_OAUTH_CLIENT_ID' => self::CLIENT, 'PSO_OAUTH_CLIENT_SECRET' => self::SECRET,
            'PSO_OAUTH_TIMEOUT_MS' => '500',
        ], fn ($v) => $v !== null));
    }

    private static function logger(): AbstractLogger
    {
        return new class extends AbstractLogger {
            /** @var list<array{0: mixed, 1: string, 2: array<string, mixed>}> */
            public array $records = [];

            public function log($level, \Stringable|string $message, array $context = []): void
            {
                $this->records[] = [$level, (string) $message, $context];
            }
        };
    }

    /** @return array{0: ServiceClient, 1: AbstractLogger} */
    private static function client(array $over = [], ?ServiceTokens $tokens = null): array
    {
        $s = self::settings($over);
        $log = self::logger();
        return [new ServiceClient($s, $tokens ?? new ServiceTokens($s->oauth), $log), $log];
    }

    /** @return list<array<string, mixed>> */
    private static function requests(string $path): array
    {
        return array_values(array_filter(self::$server->requests(), fn ($r) => $r['path'] === $path || ($path !== '/token' && str_starts_with($r['path'], $path))));
    }

    private static function jwt(array $claims): string
    {
        $b = fn (string $s) => rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
        return $b('{"alg":"ES256","typ":"JWT"}') . '.' . $b(json_encode($claims)) . '.' . $b('signature');
    }

    public function testClientCredentialsTokenIsObtainedCachedAndAttached(): void
    {
        [$client] = self::client();
        $a = $client->get('users-service', '/u/1');
        $b = $client->get('users-service', '/u/2');
        self::assertSame('Bearer svc-1', $a['authorization']);
        self::assertSame('Bearer svc-1', $b['authorization']);
        $tokenRequests = self::requests('/token');
        self::assertCount(1, $tokenRequests, 'the second call is served from the cache');
        self::assertCount(2, self::requests('/users'));

        $t = $tokenRequests[0];
        self::assertSame('POST', $t['method']);
        self::assertSame('application/x-www-form-urlencoded', $t['contentType']);
        self::assertSame('application/json', $t['accept']);
        // RFC 6749 2.3.1: Basic over the form-urlencoded client id and secret (space as +)
        self::assertStringStartsWith('Basic ', $t['authorization']);
        self::assertSame('svc+client:s3cr%3Aet+%26x', base64_decode(substr($t['authorization'], 6)));
        [$id, $secret] = array_map('urldecode', explode(':', base64_decode(substr($t['authorization'], 6)), 2));
        self::assertSame([self::CLIENT, self::SECRET], [$id, $secret]);
        self::assertStringContainsString('scope=users.read+users.write', $t['body']);
        parse_str($t['body'], $form);
        self::assertSame(['grant_type' => 'client_credentials', 'scope' => 'users.read users.write', 'audience' => 'users-service'], $form);
    }

    public function testClientSecretPostSendsTheCredentialsInTheBody(): void
    {
        [$client] = self::client(['PSO_OAUTH_AUTH_METHOD' => 'client_secret_post']);
        self::assertSame('Bearer svc-1', $client->get('users-service', '/u/1')['authorization']);
        $t = self::requests('/token')[0];
        self::assertNull($t['authorization']);
        parse_str($t['body'], $form);
        self::assertSame(self::CLIENT, $form['client_id']);
        self::assertSame(self::SECRET, $form['client_secret']);
        self::assertSame('client_credentials', $form['grant_type']);
    }

    public function testATokenIsRefreshedBeforeItExpiresAndAShortLivedOneIsNotCached(): void
    {
        $now = 1_000.0;
        $tokens = new ServiceTokens(self::settings(['PSO_OAUTH_REFRESH_SKEW_SECONDS' => '30'])->oauth, function () use (&$now) { return $now; });
        file_put_contents(self::$server->dir . '/expires', '100');
        self::assertSame('svc-1', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS));
        $now += 69; // 100 - 30 skew = 70 s of service
        self::assertSame('svc-1', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS));
        $now += 2;
        self::assertSame('svc-2', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS), 'renewed before it expires');
        self::assertCount(2, self::requests('/token'));

        // a lifetime within the skew: used for the call, never cached
        file_put_contents(self::$server->dir . '/expires', '20');
        self::assertSame('svc-3', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS, 'other'));
        self::assertSame('svc-4', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS, 'other'));

        // no expires_in: 60 s assumed
        file_put_contents(self::$server->dir . '/expires', 'absent');
        self::assertSame('svc-5', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS, 'third'));
        $now += 29;
        self::assertSame('svc-5', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS, 'third'));
        $now += 2;
        self::assertSame('svc-6', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS, 'third'));
    }

    public function testTheCacheIsBoundedAndKeyedByHashes(): void
    {
        $tokens = new ServiceTokens(self::settings(['PSO_OAUTH_CACHE_MAX_ENTRIES' => '2'])->oauth);
        foreach (['a', 'b', 'c'] as $scope) {
            $tokens->token(ServiceTokens::CLIENT_CREDENTIALS, $scope);
        }
        self::assertSame(2, $tokens->size());
        self::assertSame('svc-2', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS, 'b'), 'the newest entries stay');
        self::assertSame('svc-4', $tokens->token(ServiceTokens::CLIENT_CREDENTIALS, 'a'), 'the oldest was evicted');
        self::assertStringNotContainsString(self::SECRET, print_r($tokens, true));
        $subject = self::jwt(['sub' => 'u', 'exp' => time() + 3600]);
        $tokens->token(ServiceTokens::TOKEN_EXCHANGE, null, 'x', null, $subject);
        self::assertStringNotContainsString($subject, var_export((array) $tokens, true), 'a subject token is never a cache key');
    }

    public function testTokenExchangeRequestShapeAndTheExchangedTokenIsSentNotTheCallers(): void
    {
        [$client] = self::client();
        $subject = self::jwt(['sub' => 'user-1', 'exp' => time() + 3600]);
        $res = $client->send('ledger', 'GET', '/entries', [], $subject)->json();
        self::assertSame('Bearer svc-1', $res['authorization']);
        self::assertStringNotContainsString($subject, (string) $res['authorization']);
        $t = self::requests('/token')[0];
        parse_str($t['body'], $form);
        self::assertSame([
            'grant_type' => 'urn:ietf:params:oauth:grant-type:token-exchange', 'subject_token' => $subject,
            'subject_token_type' => 'urn:ietf:params:oauth:token-type:access_token', 'audience' => 'ledger', 'resource' => 'https://ledger.example/api', 'scope' => 'ledger:read',
        ], $form);
        self::assertSame(self::CLIENT . ':' . self::SECRET, implode(':', array_map('urldecode', explode(':', base64_decode(substr($t['authorization'], 6)), 2))));

        // the same caller: cached; another caller: another exchange
        self::assertSame('Bearer svc-1', $client->send('ledger', 'GET', '/entries', [], $subject)->json()['authorization']);
        self::assertSame('Bearer svc-2', $client->send('ledger', 'GET', '/entries', [], self::jwt(['sub' => 'user-2', 'exp' => time() + 3600]))->json()['authorization']);
        self::assertCount(2, self::requests('/token'));
        foreach (self::requests('/ledger') as $r) {
            self::assertStringStartsWith('Bearer svc-', $r['authorization']);
        }
    }

    public function testAnExchangedTokenIsCappedAtTheSubjectTokensExpiry(): void
    {
        $now = (float) time();
        $tokens = new ServiceTokens(self::settings()->oauth, function () use (&$now) { return $now; });
        $subject = self::jwt(['sub' => 'u', 'exp' => (int) $now + 40]); // 40 s left, skew 30: 10 s of service despite expires_in 3600
        self::assertSame('svc-1', $tokens->token(ServiceTokens::TOKEN_EXCHANGE, null, 'ledger', null, $subject));
        $now += 9;
        self::assertSame('svc-1', $tokens->token(ServiceTokens::TOKEN_EXCHANGE, null, 'ledger', null, $subject));
        $now += 2;
        self::assertSame('svc-2', $tokens->token(ServiceTokens::TOKEN_EXCHANGE, null, 'ledger', null, $subject));
    }

    public function testEndpointFailureFailsTheCallBeforeAnythingIsSentAndIsNotCached(): void
    {
        [$client, $log] = self::client();
        self::$server->mode('error');
        try {
            $client->get('users-service', '/u/1');
            self::fail('expected upstream_unavailable');
        } catch (UpstreamException $e) {
            self::assertSame('upstream_unavailable', $e->kind);
        }
        self::assertCount(1, self::requests('/token'));
        self::assertSame([], self::requests('/users'), 'nothing was sent to the upstream');
        self::assertCount(1, $log->records);
        [$level, , $context] = $log->records[0];
        self::assertSame('warning', $level);
        self::assertSame(['upstream' => 'users-service', 'auth' => 'client-credentials', 'failure' => 'status_500', 'oauthError' => 'server_error'], $context);
        $logged = json_encode($log->records);
        foreach ([self::SECRET, 'do-not-log-this-description', 'Basic'] as $never) {
            self::assertStringNotContainsString($never, $logged);
        }

        // the failure is not cached: the next call tries again
        self::$server->mode('ok');
        self::assertSame('Bearer svc-1', $client->get('users-service', '/u/1')['authorization']);
    }

    public function testAnUnreachableTokenEndpointIsUpstreamUnavailable(): void
    {
        $probe = stream_socket_server('tcp://127.0.0.1:0');
        $closed = (int) substr((string) strrchr((string) stream_socket_get_name($probe, false), ':'), 1);
        fclose($probe);
        [$client, $log] = self::client(['PSO_OAUTH_TOKEN_URI' => "http://127.0.0.1:{$closed}/token"]);
        try {
            $client->send('ledger', 'GET', '/entries', [], self::jwt(['sub' => 'u']));
            self::fail('expected upstream_unavailable');
        } catch (UpstreamException $e) {
            self::assertSame('upstream_unavailable', $e->kind);
        }
        self::assertSame('network', $log->records[0][2]['failure']);
        self::assertSame([], self::requests('/ledger'));
    }

    /** @return iterable<string, array{0: string, 1: string}> */
    public static function failures(): iterable
    {
        yield 'N_A token type' => ['n_a', 'token_type'];
        yield 'redirect' => ['redirect', 'redirect'];
        yield 'not JSON' => ['not-json', 'invalid_response'];
        yield 'no access_token' => ['no-token', 'invalid_response'];
        yield 'negative expires_in' => ['bad-expires', 'invalid_response'];
        yield 'over 64 KiB' => ['big', 'too_large'];
        yield 'timeout' => ['slow', 'timeout'];
        yield '401' => ['invalid-client', 'status_401'];
    }

    #[\PHPUnit\Framework\Attributes\DataProvider('failures')]
    public function testFailureCodes(string $mode, string $failure): void
    {
        self::$server->mode($mode);
        $tokens = new ServiceTokens(self::settings()->oauth);
        try {
            $tokens->token(ServiceTokens::CLIENT_CREDENTIALS);
            self::fail("expected {$failure}");
        } catch (ServiceTokenException $e) {
            self::assertSame($failure, $e->failure);
            self::assertStringNotContainsString('do-not-log-this-description', $e->getMessage());
        }
        self::assertSame(0, $tokens->size());
    }

    public function testBearerIsAcceptedCaseInsensitively(): void
    {
        self::$server->mode('lowercase-bearer');
        self::assertSame('svc-1', (new ServiceTokens(self::settings()->oauth))->token(ServiceTokens::CLIENT_CREDENTIALS));
    }

    public function testCallerTokenPolicyIsEnforcedBeforeAnythingIsSent(): void
    {
        [$client] = self::client();
        $caller = self::jwt(['sub' => 'user-1']);
        foreach ([
            fn () => $client->send('users-service', 'GET', '/u/1', [], $caller), // client-credentials: the caller's token is never forwarded
            fn () => $client->to('users-service', $caller),
            fn () => $client->send('ledger', 'GET', '/entries'), // token exchange needs the caller's token
            fn () => $client->send('users-service', 'GET', '/u/1', ['headers' => ['Authorization' => "Bearer {$caller}"]]),
        ] as $i => $call) {
            try {
                $call();
                self::fail("call {$i}: expected upstream_policy");
            } catch (UpstreamException $e) {
                self::assertSame('upstream_policy', $e->kind, "call {$i}");
            }
        }
        self::assertSame([], self::$server->requests(), 'neither the token endpoint nor the upstream was called');
    }

    public function testAnUpstreamWithoutAuthBehavesAsBefore(): void
    {
        [$client] = self::client();
        $caller = self::jwt(['sub' => 'user-1']);
        self::assertSame("Bearer {$caller}", $client->send('plain', 'GET', '/x', [], $caller)->json()['authorization']);
        self::assertNull($client->get('plain', '/y')['authorization']);
        self::assertSame([], self::requests('/token'));
        self::assertSame('none', self::settings()->upstreams['plain']['auth']);
    }

    public function testTheAuthSuffixVariablesAreNotUpstreams(): void
    {
        self::assertSame(['users-service', 'ledger', 'plain'], array_keys(self::settings()->upstreams));
        $u = self::settings()->upstreams['ledger'];
        self::assertSame(['token-exchange', 'ledger:read', 'ledger', 'https://ledger.example/api'], [$u['auth'], $u['authScope'], $u['authAudience'], $u['authResource']]);
    }

    /** @param array<string, ?string> $over */
    private static function problems(array $over): array
    {
        try {
            self::settings($over);
        } catch (ConfigurationException $e) {
            foreach ($e->problems as $p) {
                self::assertStringNotContainsString(self::SECRET, $p);
            }
            return $e->problems;
        }
        return [];
    }

    private static function assertRefused(array $over, string $fragment): void
    {
        $problems = self::problems($over);
        self::assertNotSame([], array_filter($problems, fn ($p) => str_contains($p, $fragment)), "expected a problem with \"{$fragment}\", got: " . json_encode($problems));
    }

    public function testRefusedConfiguration(): void
    {
        $port = self::$server->port;
        // http to loopback is refused in production (the production rules of the other settings are reported too)
        self::assertRefused(['PSO_ENV' => 'production'], 'PSO_OAUTH_TOKEN_URI: http to loopback is a development-only exception and is disabled in production');
        self::assertRefused(['PSO_OAUTH_TOKEN_URI' => 'http://idp.example/token'], 'PSO_OAUTH_TOKEN_URI: the token endpoint must use https');
        self::assertRefused(['PSO_OAUTH_TOKEN_URI' => "http://svc:pw@127.0.0.1:{$port}/token"], 'credentials in the URL are not allowed (use the client id and the client secret)');
        self::assertRefused(['PSO_OAUTH_TOKEN_URI' => 'https://idp.example/token#x'], 'PSO_OAUTH_TOKEN_URI: must not have a fragment');
        self::assertRefused(['PSO_OAUTH_TOKEN_URI' => 'token'], 'PSO_OAUTH_TOKEN_URI: must be an absolute URL');
        self::assertRefused(['PSO_OAUTH_TOKEN_URI' => 'https://169.254.169.254/token'], 'blocked address');
        self::assertRefused(['PSO_OAUTH_TOKEN_URI' => 'https://10.0.0.5:8443/token', 'PSO_OAUTH_PRIVATE_HOSTS' => '10.0.0.5:443'], 'blocked address');
        self::assertSame([], self::problems(['PSO_OAUTH_TOKEN_URI' => 'https://10.0.0.5:8443/token', 'PSO_OAUTH_PRIVATE_HOSTS' => '10.0.0.5:8443']));
        self::assertRefused(['PSO_OAUTH_PRIVATE_HOSTS' => '10.0.0.5'], 'PSO_OAUTH_PRIVATE_HOSTS: "10.0.0.5" is not host:port');
        self::assertRefused(['PSO_OAUTH_CLIENT_SECRET' => null], 'PSO_OAUTH_CLIENT_SECRET or PSO_OAUTH_CLIENT_SECRET_FILE is required');
        self::assertRefused(['PSO_OAUTH_CLIENT_SECRET_FILE' => '/nonexistent/secret'], 'set only one of PSO_OAUTH_CLIENT_SECRET and PSO_OAUTH_CLIENT_SECRET_FILE');
        self::assertRefused(['PSO_OAUTH_CLIENT_SECRET' => null, 'PSO_OAUTH_CLIENT_SECRET_FILE' => '/nonexistent/secret'], 'PSO_OAUTH_CLIENT_SECRET_FILE: the file does not exist');
        self::assertRefused(['PSO_OAUTH_CLIENT_ID' => null], 'PSO_OAUTH_CLIENT_ID is required');
        self::assertRefused(['PSO_OAUTH_CLIENT_ID' => str_repeat('a', 257)], 'PSO_OAUTH_CLIENT_ID must be 1 to 256 characters');
        self::assertRefused(['PSO_OAUTH_AUTH_METHOD' => 'private_key_jwt'], 'PSO_OAUTH_AUTH_METHOD must be client_secret_basic or client_secret_post');
        self::assertRefused(['PSO_OAUTH_TIMEOUT_MS' => '99'], 'PSO_OAUTH_TIMEOUT_MS must be an integer between 100 and 30000');
        self::assertRefused(['PSO_OAUTH_TIMEOUT_MS' => '1000.5'], 'PSO_OAUTH_TIMEOUT_MS must be an integer');
        self::assertRefused(['PSO_OAUTH_REFRESH_SKEW_SECONDS' => '301'], 'PSO_OAUTH_REFRESH_SKEW_SECONDS must be an integer between 0 and 300');
        self::assertRefused(['PSO_OAUTH_CACHE_MAX_ENTRIES' => '0'], 'PSO_OAUTH_CACHE_MAX_ENTRIES must be an integer between 1 and 100000');
        self::assertRefused(['PSO_OAUTH_CA_FILE' => '/nonexistent/ca.pem'], 'PSO_OAUTH_CA_FILE: the file does not exist');
        self::assertRefused(['PSO_UPSTREAM_USERS_SERVICE_AUTH' => 'mtls'], 'PSO_UPSTREAM_USERS_SERVICE_AUTH must be none, client-credentials or token-exchange');
        self::assertRefused(['PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE' => 'a "quoted"'], 'PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE must be space-separated scope tokens');
        self::assertRefused(['PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE' => 'a  b'], 'PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE must be space-separated scope tokens');
        self::assertRefused(['PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE' => "a\x01b"], 'PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE must be 1 to 256 characters');
        self::assertRefused(['PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE' => str_repeat('a', 257)], 'PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE must be 1 to 256 characters');
        self::assertRefused(['PSO_UPSTREAM_LEDGER_AUTH_RESOURCE' => '/relative'], 'PSO_UPSTREAM_LEDGER_AUTH_RESOURCE must be an absolute URI');
        self::assertRefused(['PSO_UPSTREAM_LEDGER_AUTH_RESOURCE' => 'https://ledger.example/api#frag'], 'PSO_UPSTREAM_LEDGER_AUTH_RESOURCE must not have a fragment');
        self::assertRefused(['PSO_UPSTREAM_PLAIN_AUTH_SCOPE' => 'x'], 'PSO_UPSTREAM_PLAIN_AUTH_SCOPE has no effect without PSO_UPSTREAM_PLAIN_AUTH');
        self::assertRefused(['PSO_UPSTREAM_PLAIN_AUTH' => 'none', 'PSO_UPSTREAM_PLAIN_AUTH_AUDIENCE' => 'x'], 'PSO_UPSTREAM_PLAIN_AUTH_AUDIENCE has no effect without PSO_UPSTREAM_PLAIN_AUTH');
        self::assertRefused(['PSO_OAUTH_TOKEN_URI' => null], 'PSO_UPSTREAM_USERS_SERVICE_AUTH: the upstream uses service credentials but PSO_OAUTH_TOKEN_URI is not configured');
        // a service token never travels in clear text between hosts
        self::assertRefused(['PSO_UPSTREAM_USERS_SERVICE' => 'users.internal:8080'], 'PSO_UPSTREAM_USERS_SERVICE_AUTH: a service token is never sent in clear text to another host');
        self::assertSame([], self::problems(['PSO_UPSTREAM_USERS_SERVICE' => 'localhost:8080']));
    }

    public function testTheSecretFileAndOptOut(): void
    {
        $file = self::$server->dir . '/client-secret';
        file_put_contents($file, "  from-the-file \n");
        $s = self::settings(['PSO_OAUTH_CLIENT_SECRET' => null, 'PSO_OAUTH_CLIENT_SECRET_FILE' => $file]);
        self::assertSame('from-the-file', $s->oauth->clientSecret());
        $debug = print_r($s->oauth, true);
        self::assertStringNotContainsString('from-the-file', $debug);
        self::assertStringContainsString('(set)', $debug);
        self::assertStringContainsString('127.0.0.1:' . self::$server->port . '/token', $debug);
        file_put_contents($file, " \n");
        self::assertNotSame([], array_filter(self::problems(['PSO_OAUTH_CLIENT_SECRET' => null, 'PSO_OAUTH_CLIENT_SECRET_FILE' => $file]), fn ($p) => str_contains($p, 'the file is empty')));
        file_put_contents($file, str_repeat('x', 4097));
        self::assertNotSame([], array_filter(self::problems(['PSO_OAUTH_CLIENT_SECRET' => null, 'PSO_OAUTH_CLIENT_SECRET_FILE' => $file]), fn ($p) => str_contains($p, 'larger than 4 KiB')));
        @unlink($file);

        $ca = self::$server->dir . '/ca.pem';
        file_put_contents($ca, "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n");
        self::assertNotSame([], array_filter(self::problems(['PSO_OAUTH_CA_FILE' => $ca]), fn ($p) => str_contains($p, 'holds a private key')));
        @unlink($ca);

        // opt-in: without _AUTH and without PSO_OAUTH_TOKEN_URI nothing of PSO_OAUTH_* is read
        $plain = PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'orders', 'PSO_UPSTREAM_PLAIN' => '127.0.0.1:1', 'PSO_UPSTREAM_PLAIN_TLS' => 'false', 'PSO_OAUTH_AUTH_METHOD' => 'whatever']);
        self::assertNull($plain->oauth);
        self::assertInstanceOf(OAuthClientSettings::class, self::settings()->oauth);
    }
}

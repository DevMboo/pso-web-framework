<?php

declare(strict_types=1);

namespace Pso\Settings;

use Pso\Dispatch\Trust;

/**
 * The PSO service configuration from the environment the PSO infrastructure provides: the same variables for every runtime (PSO_SERVICE_NAME,
 * PSO_ENV, PORT, PSO_SERVICE_PREFIX, PSO_TLS_*, PSO_JWT_*, PSO_DB_*, PSO_DISPATCH_*, PSO_UPSTREAM_*, PSO_RATE_LIMIT_*, PSO_LOG_*,
 * PSO_SECRET_FILES). Secrets never come from a configuration file; every problem is reported together.
 */
final class PsoSettings
{
    public const ASYMMETRIC = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'];

    /**
     * @param array<string, mixed> $dispatch
     * @param array<string, array{name: string, host: string, port: int, tls: bool, caFile: ?string, certFile: ?string, keyFile: ?string, prefix: string}> $upstreams
     * @param array{enabled: bool, limit: int, windowSeconds: int, burst: int, trustedProxies: list<string>} $rateLimit
     * @param array{host: string, port: int, name: string, user: string, password: string, sslmode: string} $database
     * @param list<string> $corsOrigins
     */
    public function __construct(
        public readonly string $service,
        public readonly string $environment,
        public readonly string $prefix,
        public readonly JwtSettings $jwt,
        public readonly array $database,
        public readonly array $dispatch,
        public readonly array $upstreams,
        public readonly array $rateLimit,
        public readonly string $correlationHeader,
        public readonly int $maxBodyBytes,
        public readonly array $corsOrigins,
        public readonly string $logLevel,
        public readonly string $logFormat,
    ) {
    }

    public function production(): bool
    {
        return $this->environment === 'production';
    }

    /** @return list<string> */
    private static function list(?string $v): array
    {
        return array_values(array_filter(array_map('trim', explode(',', (string) $v)), fn ($x) => $x !== ''));
    }

    private static function bool(?string $v, bool $default): bool
    {
        return $v === null || $v === '' ? $default : in_array(strtolower(trim($v)), ['1', 'true', 'yes', 'on'], true);
    }

    /** @param list<string> $problems */
    public static function normalizePrefix(string $raw, array &$problems, string $variable = 'PSO_SERVICE_PREFIX'): string
    {
        $p = (string) preg_replace('#/+#', '/', trim($raw));
        if ($p === '' || $p === '/') {
            return '';
        }
        if ($p[0] !== '/') {
            $p = '/' . $p;
        }
        $p = rtrim($p, '/');
        if (preg_match('#^(/[a-z0-9][a-z0-9._~-]*)+$#D', $p) !== 1 || array_intersect(explode('/', $p), ['.', '..'])) {
            $problems[] = "{$variable}: invalid prefix \"{$raw}\" (lower-case letters, digits and . _ ~ - separated by /)";
            return '';
        }
        return $p;
    }

    public static function jwksProblem(string $raw): ?string
    {
        $u = parse_url($raw);
        if ($u === false || !isset($u['scheme'], $u['host'])) {
            return 'must be an absolute URL';
        }
        if (isset($u['user']) || isset($u['pass'])) {
            return 'credentials in the URL are not allowed';
        }
        $loopback = in_array($u['host'], ['localhost', '127.0.0.1', '[::1]', '::1'], true);
        return $u['scheme'] === 'https' || ($u['scheme'] === 'http' && $loopback) ? null : 'must use https (plain http is accepted only for loopback in development)';
    }

    /** @param array<string, string>|null $env */
    public static function fromEnvironment(?array $env = null, ?string $defaultService = null): self
    {
        $e = $env ?? array_map('strval', array_filter(getenv(), 'is_string'));
        // PSO_SECRET_FILES=DB_PASSWORD,REDIS_URL: the file /run/secrets/<NAME> becomes the variable <NAME> (the Node runtime's contract)
        foreach (self::list($e['PSO_SECRET_FILES'] ?? null) as $name) {
            if (preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/D', $name) !== 1) {
                throw new ConfigurationException(["PSO_SECRET_FILES: \"{$name}\" is not a secret name (letters, digits and _)"]);
            }
            $v = @file_get_contents("/run/secrets/{$name}");
            if ($v === false) {
                throw new ConfigurationException(["PSO_SECRET_FILES: /run/secrets/{$name} cannot be read"]);
            }
            if (($e[$name] ?? '') === '') {
                $e[$name] = trim($v);
            }
        }
        $get = fn (string $k, string $d = ''): string => isset($e[$k]) && $e[$k] !== '' ? (string) $e[$k] : $d;
        $p = [];
        $service = $get('PSO_SERVICE_NAME', $defaultService ?? '');
        if (preg_match('/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/D', $service) !== 1) {
            $p[] = 'PSO_SERVICE_NAME must be the kebab-case service name';
        }
        $environment = $get('PSO_ENV', 'development');
        $production = $environment === 'production';
        $prefix = self::normalizePrefix($get('PSO_SERVICE_PREFIX'), $p);

        $algs = self::list($get('PSO_JWT_ALGORITHMS')) ?: ['ES256', 'RS256'];
        $jwt = new JwtSettings($get('PSO_JWT_ISSUER'), $get('PSO_JWT_AUDIENCE'), $get('PSO_JWT_JWKS_URI'), $algs, $get('PSO_JWT_JWKS_CA_FILE') ?: null,
            array_map('strtolower', self::list($get('PSO_JWT_JWKS_PRIVATE_HOSTS'))), $get('PSO_JWT_ROLES_CLAIM', 'roles'), (int) $get('PSO_JWT_CLOCK_SKEW_SECONDS', '30'));
        if ($jwt->configured()) {
            foreach (['PSO_JWT_ISSUER' => $jwt->issuer, 'PSO_JWT_AUDIENCE' => $jwt->audience, 'PSO_JWT_JWKS_URI' => $jwt->jwksUri] as $k => $v) {
                if ($v === '') {
                    $p[] = "{$k} is required when JWT validation is configured";
                }
            }
            foreach ($jwt->algorithms as $a) {
                if (!in_array($a, self::ASYMMETRIC, true)) {
                    $p[] = "PSO_JWT_ALGORITHMS: \"{$a}\" is not allowed (asymmetric only)";
                }
            }
            if ($jwt->jwksUri !== '' && ($why = self::jwksProblem($jwt->jwksUri)) !== null) {
                $p[] = "PSO_JWT_JWKS_URI: {$why}";
            }
            foreach ($jwt->privateHosts as $h) {
                if (preg_match('/^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):\d{1,5}$/D', $h) !== 1) {
                    $p[] = "PSO_JWT_JWKS_PRIVATE_HOSTS: \"{$h}\" is not host:port (the port is required; no wildcards, schemes or paths)";
                }
            }
            if ($jwt->clockSkewSeconds < 0 || $jwt->clockSkewSeconds > 300) {
                $p[] = 'PSO_JWT_CLOCK_SKEW_SECONDS must be between 0 and 300';
            }
        } elseif ($production) {
            $p[] = 'PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production';
        }

        $mode = strtolower($get('PSO_DISPATCH_TRUST_MODE', 'off'));
        if (!in_array($mode, ['off', 'permissive', 'required'], true)) {
            $p[] = 'PSO_DISPATCH_TRUST_MODE must be one of off, permissive, required';
            $mode = 'off';
        }
        $trust = Trust::load($e, $service !== '' ? $service : 'service', $mode, $p);
        $enabled = self::bool($get('PSO_DISPATCH_ENABLED'), false);
        $provider = strtolower($get('PSO_DISPATCH_PROVIDER', $enabled ? '' : 'memory'));
        $redisUrl = $get('PSO_DISPATCH_REDIS_URL', $get('REDIS_URL'));
        $dispatch = [
            'enabled' => $enabled, 'provider' => $provider, 'redisUrl' => $redisUrl, 'rabbitmqUrl' => $get('PSO_DISPATCH_RABBITMQ_URL', $get('RABBITMQ_URL')),
            'kafkaBrokers' => self::list($get('PSO_DISPATCH_KAFKA_BROKERS', $get('KAFKA_BROKERS'))), 'exchangePrefix' => 'pso.',
            'maxAttempts' => (int) $get('PSO_DISPATCH_RETRY_MAX_ATTEMPTS', '3'), 'initialDelayMs' => (int) $get('PSO_DISPATCH_RETRY_INITIAL_DELAY_MS', '1000'), 'maxDelayMs' => 30_000, 'multiplier' => 2.0,
            'deadLetter' => true, 'maxMessageBytes' => 1_048_576, 'idempotencyStore' => strtolower($get('PSO_DISPATCH_IDEMPOTENCY_STORE', $provider === 'redis' ? 'redis' : 'memory')),
            'idempotencyRedisUrl' => $get('PSO_DISPATCH_IDEMPOTENCY_REDIS_URL', $redisUrl), 'idempotencyTtlMs' => 86_400_000, 'idempotencyLeaseMs' => 30_000,
            'outboxEnabled' => self::bool($get('PSO_DISPATCH_OUTBOX_ENABLED'), false), 'outboxBatchSize' => 50, 'outboxMaxAttempts' => 20, 'outboxPollMs' => 1000, 'trust' => $trust,
        ];
        if ($enabled) {
            // the rule of the Node and Spring runtimes: in production an unauthenticated Dispatch is refused unless it is declared
            if ($production && $mode === 'off' && $get('PSO_DISPATCH_ALLOW_UNAUTHENTICATED') !== 'true') {
                $p[] = 'production requires publisher authentication: set PSO_DISPATCH_TRUST_MODE to "required" (or "permissive" while migrating) with PSO_DISPATCH_SIGNING_KEY on publishers and PSO_DISPATCH_TRUST_KEY_<SERVICE> on consumers. To keep a legacy installation running unauthenticated, set PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true (insecure)';
            }
            if (!in_array($provider, ['redis', 'rabbitmq', 'kafka', 'memory'], true)) {
                $p[] = 'PSO_DISPATCH_PROVIDER must be one of redis, rabbitmq, kafka, memory when PSO_DISPATCH_ENABLED=true';
            }
            if ($provider === 'memory' && $production) {
                $p[] = 'PSO_DISPATCH_PROVIDER=memory is a test transport: it is refused in production';
            }
            foreach (['redis' => ['redisUrl', 'PSO_DISPATCH_REDIS_URL (or REDIS_URL)'], 'rabbitmq' => ['rabbitmqUrl', 'PSO_DISPATCH_RABBITMQ_URL (or RABBITMQ_URL)'], 'kafka' => ['kafkaBrokers', 'PSO_DISPATCH_KAFKA_BROKERS (or KAFKA_BROKERS)']] as $prov => [$key, $var]) {
                if ($provider === $prov && !$dispatch[$key]) {
                    $p[] = "{$var} is required for the {$prov} provider";
                }
            }
            if ($dispatch['idempotencyStore'] === 'memory' && $production) {
                $p[] = 'PSO_DISPATCH_IDEMPOTENCY_STORE=memory forgets processed events on restart: use redis in production';
            }
        }

        $upstreams = [];
        foreach ($e as $k => $v) {
            if (preg_match('/^PSO_UPSTREAM_([A-Z0-9_]+)$/D', (string) $k, $m) !== 1 || $v === '' || preg_match('/_(TLS|PREFIX|TLS_CA_FILE|TLS_CERT_FILE|TLS_KEY_FILE)$/D', $m[1]) === 1) {
                continue;
            }
            if (preg_match('/^([A-Za-z0-9.-]+):(\d{1,5})$/D', trim((string) $v), $hp) !== 1) {
                $p[] = "{$k} must be host:port";
                continue;
            }
            $tls = self::bool($get("PSO_UPSTREAM_{$m[1]}_TLS"), true);
            if (!$tls && $production) {
                $p[] = "PSO_UPSTREAM_{$m[1]}_TLS=false is refused in production (service traffic is always TLS)";
            }
            $name = str_replace('_', '-', strtolower($m[1]));
            $upstreams[$name] = ['name' => $name, 'host' => $hp[1], 'port' => (int) $hp[2], 'tls' => $tls, 'caFile' => $get("PSO_UPSTREAM_{$m[1]}_TLS_CA_FILE") ?: null,
                'certFile' => $get("PSO_UPSTREAM_{$m[1]}_TLS_CERT_FILE") ?: null, 'keyFile' => $get("PSO_UPSTREAM_{$m[1]}_TLS_KEY_FILE") ?: null,
                'prefix' => self::normalizePrefix($get("PSO_UPSTREAM_{$m[1]}_PREFIX"), $p, "PSO_UPSTREAM_{$m[1]}_PREFIX")];
        }
        $cors = self::list($get('PSO_CORS_ALLOWED_ORIGINS'));
        if (in_array('*', $cors, true)) {
            $p[] = 'PSO_CORS_ALLOWED_ORIGINS: a wildcard is not accepted; list the origins';
        }
        $logFormat = strtolower($get('PSO_LOG_FORMAT', 'json'));
        if (!in_array($logFormat, ['json', 'text'], true)) {
            $p[] = 'PSO_LOG_FORMAT must be json or text';
        }
        if ($p) {
            throw new ConfigurationException($p);
        }
        return new self($service, $environment, $prefix, $jwt,
            ['host' => $get('PSO_DB_HOST', 'localhost'), 'port' => (int) $get('PSO_DB_PORT', '5432'), 'name' => $get('PSO_DB_NAME', str_replace('-', '_', $service)), 'user' => $get('PSO_DB_USER'),
                'password' => $get('PSO_DB_PASSWORD', $get('DB_PASSWORD')), 'sslmode' => $get('PSO_DB_SSLMODE', 'prefer')],
            $dispatch, $upstreams,
            ['enabled' => self::bool($get('PSO_RATE_LIMIT_ENABLED'), true), 'limit' => (int) $get('PSO_RATE_LIMIT_LIMIT', '600'), 'windowSeconds' => (int) $get('PSO_RATE_LIMIT_WINDOW_SECONDS', '60'),
                'burst' => (int) $get('PSO_RATE_LIMIT_BURST', '100'), 'trustedProxies' => self::list($get('PSO_RATE_LIMIT_TRUSTED_PROXIES'))],
            $get('PSO_CORRELATION_HEADER', 'X-Correlation-ID'), (int) $get('PSO_HTTP_MAX_BODY_BYTES', '1048576'), $cors, strtolower($get('PSO_LOG_LEVEL', 'info')), $logFormat);
    }
}

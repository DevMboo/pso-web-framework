<?php

declare(strict_types=1);

namespace Pso\Laravel\Console;

use Illuminate\Console\Command;
use Pso\Settings\PsoSettings;

/**
 * php artisan pso:serve — the production server of a Laravel service: FrankenPHP (Caddy + PHP) configured from the PSO environment (the port,
 * inbound TLS and mutual TLS from the PSO certificate files, no Server header, the admin API off). It replaces itself with the server process,
 * so SIGTERM reaches FrankenPHP directly and requests in flight finish. Never `artisan serve` in production.
 */
final class ServeCommand extends Command
{
    protected $signature = 'pso:serve {--config= : where to write the Caddyfile (default: a temporary file)} {--print : print the configuration and exit}';
    protected $description = 'Run the production server (FrankenPHP) with the PSO TLS configuration';

    public function handle(PsoSettings $settings): int
    {
        $port = (int) (getenv('PORT') ?: 8080);
        $public = base_path('public');
        $tls = '';
        $cert = getenv('PSO_TLS_CERT_FILE') ?: '';
        $key = getenv('PSO_TLS_KEY_FILE') ?: '';
        if ($cert !== '' && $key !== '') {
            $ca = getenv('PSO_TLS_CLIENT_CA_FILE') ?: '';
            $mode = in_array(strtolower((string) getenv('PSO_TLS_CLIENT_AUTH')), ['require', 'required', 'need'], true) ? 'require_and_verify' : 'verify_if_given';
            $client = $ca !== '' ? "\n        client_auth {\n            mode {$mode}\n            trust_pool file {$ca}\n        }" : '';
            $tls = "\n    tls {$cert} {$key} {\n        protocols tls1.2 tls1.3{$client}\n    }";
        }
        $config = <<<CADDY
        {
            frankenphp
            admin off
            auto_https off
            persist_config off
            log {
                output stderr
                format json
                level WARN
            }
        }

        :{$port} {{$tls}
            root * {$public}
            encode zstd gzip
            header -Server
            php_server
        }

        CADDY;
        if ($this->option('print')) {
            $this->line($config);
            return self::SUCCESS;
        }
        $file = $this->option('config') ?: sys_get_temp_dir() . '/pso-Caddyfile';
        file_put_contents($file, $config);
        $bin = trim((string) shell_exec('command -v frankenphp')) ?: '/usr/local/bin/frankenphp';
        if (!function_exists('pcntl_exec')) {
            $this->error('pso:serve needs ext-pcntl (the PSO image installs it)');
            return self::FAILURE;
        }
        pcntl_exec($bin, ['run', '--config', $file, '--adapter', 'caddyfile']);
        $this->error("could not start {$bin}");
        return self::FAILURE;
    }
}

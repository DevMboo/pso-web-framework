<?php

declare(strict_types=1);

namespace Pso\Tests\Support;

/** A real HTTP introspection endpoint for the tests: php -S on 127.0.0.1 with introspection-router.php (several workers, so a slow answer does not block). */
final class IntrospectionServer
{
    /** @var resource */
    private $process;
    public readonly string $dir;
    public readonly int $port;

    /** @param string $router the router script in this directory (oauth-router.php: token endpoint and upstream) */
    public function __construct(string $router = 'introspection-router.php')
    {
        $this->dir = sys_get_temp_dir() . '/pso-introspection-' . bin2hex(random_bytes(6));
        mkdir($this->dir);
        $probe = stream_socket_server('tcp://127.0.0.1:0');
        $this->port = (int) substr((string) strrchr((string) stream_socket_get_name($probe, false), ':'), 1);
        fclose($probe);
        $env = array_map('strval', array_filter(getenv(), 'is_string')) + [];
        $env['PSO_TEST_SERVER_DIR'] = $this->dir;
        $env['PHP_CLI_SERVER_WORKERS'] = '4';
        $leader = is_executable("/usr/bin/setsid") ? ["/usr/bin/setsid"] : []; // its own process group: stop() ends the workers too
        $this->process = proc_open([...$leader, PHP_BINARY, '-S', "127.0.0.1:{$this->port}", __DIR__ . '/' . $router], [0 => ['file', '/dev/null', 'r'],
            1 => ['file', "{$this->dir}/server.out", 'a'], 2 => ['file', "{$this->dir}/server.out", 'a']], $pipes, $this->dir, $env);
        for ($i = 0; $i < 100; $i++) {
            $s = @stream_socket_client("tcp://127.0.0.1:{$this->port}", $errno, $error, 0.2);
            if ($s !== false) {
                fclose($s);
                return;
            }
            usleep(50_000);
        }
        throw new \RuntimeException('the test introspection server did not start');
    }

    public function url(string $path): string
    {
        return "http://127.0.0.1:{$this->port}/" . ltrim($path, '/');
    }

    public function mode(string $mode): void
    {
        file_put_contents("{$this->dir}/mode", $mode);
    }

    /** @return list<array<string, mixed>> */
    public function requests(): array
    {
        $raw = @file_get_contents("{$this->dir}/requests.log");
        return $raw === false ? [] : array_map(fn ($l) => json_decode($l, true), array_values(array_filter(explode("\n", $raw))));
    }

    public function clear(): void
    {
        @unlink("{$this->dir}/requests.log");
    }

    public function stop(): void
    {
        $status = proc_get_status($this->process);
        if ($status['running']) {
            // the built-in server forks its workers into its process group (setsid made it the leader)
            if (function_exists('posix_kill')) {
                @posix_kill(-$status['pid'], SIGTERM);
            }
            proc_terminate($this->process);
        }
        proc_close($this->process);
        foreach (glob("{$this->dir}/*") ?: [] as $f) {
            @unlink($f);
        }
        @rmdir($this->dir);
    }
}

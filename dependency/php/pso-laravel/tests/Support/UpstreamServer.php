<?php

declare(strict_types=1);

namespace Pso\Tests\Support;

/** A real HTTP upstream for the ServiceClient tests: php -S on 127.0.0.1 with upstream-router.php, which records every request in a file. */
final class UpstreamServer
{
    /** @var resource */
    private $process;
    public readonly string $dir;
    public readonly int $port;

    public function __construct()
    {
        $this->dir = sys_get_temp_dir() . '/pso-upstream-' . bin2hex(random_bytes(6));
        mkdir($this->dir);
        $this->port = self::freePort();
        $env = array_map('strval', array_filter(getenv(), 'is_string'));
        $env['PSO_TEST_SERVER_DIR'] = $this->dir;
        $env['PHP_CLI_SERVER_WORKERS'] = '2';
        $leader = is_executable('/usr/bin/setsid') ? ['/usr/bin/setsid'] : []; // its own process group: stop() ends the workers too
        $this->process = proc_open([...$leader, PHP_BINARY, '-S', "127.0.0.1:{$this->port}", __DIR__ . '/upstream-router.php'], [0 => ['file', '/dev/null', 'r'],
            1 => ['file', "{$this->dir}/server.out", 'a'], 2 => ['file', "{$this->dir}/server.out", 'a']], $pipes, $this->dir, $env);
        for ($i = 0; $i < 100; $i++) {
            $s = @stream_socket_client("tcp://127.0.0.1:{$this->port}", $errno, $error, 0.2);
            if ($s !== false) {
                fclose($s);
                return;
            }
            usleep(50_000);
        }
        throw new \RuntimeException('the test upstream server did not start');
    }

    /** A port nothing listens on (the kernel just handed it out and it was closed again). */
    public static function freePort(): int
    {
        $probe = stream_socket_server('tcp://127.0.0.1:0');
        $port = (int) substr((string) strrchr((string) stream_socket_get_name($probe, false), ':'), 1);
        fclose($probe);
        return $port;
    }

    /** The status /flip answers from now on. */
    public function status(int $status): void
    {
        file_put_contents("{$this->dir}/status", (string) $status);
    }

    /** @return list<array{path: string, method: string, idempotencyKey: ?string}> */
    public function requests(): array
    {
        $raw = @file_get_contents("{$this->dir}/requests.log");
        return $raw === false ? [] : array_map(fn ($l) => json_decode($l, true), array_values(array_filter(explode("\n", $raw))));
    }

    public function count(): int
    {
        return count($this->requests());
    }

    public function clear(): void
    {
        @unlink("{$this->dir}/requests.log");
        @unlink("{$this->dir}/status");
    }

    public function stop(): void
    {
        $status = proc_get_status($this->process);
        if ($status['running']) {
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

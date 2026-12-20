<?php

declare(strict_types=1);

namespace Pso\Tests\Support;

/** A local OTLP/HTTP collector for the tests: php -S on 127.0.0.1 with otlp-router.php, which records every POST (path and body). */
final class OtlpReceiver
{
    /** @var resource */
    private $process;
    public readonly string $dir;
    public readonly int $port;

    public function __construct()
    {
        $this->dir = sys_get_temp_dir() . '/pso-otlp-' . bin2hex(random_bytes(6));
        mkdir($this->dir);
        $this->port = UpstreamServer::freePort();
        $env = array_map('strval', array_filter(getenv(), 'is_string'));
        $env['PSO_TEST_SERVER_DIR'] = $this->dir;
        $leader = is_executable('/usr/bin/setsid') ? ['/usr/bin/setsid'] : [];
        $this->process = proc_open([...$leader, PHP_BINARY, '-S', "127.0.0.1:{$this->port}", __DIR__ . '/otlp-router.php'], [0 => ['file', '/dev/null', 'r'],
            1 => ['file', "{$this->dir}/server.out", 'a'], 2 => ['file', "{$this->dir}/server.out", 'a']], $pipes, $this->dir, $env);
        for ($i = 0; $i < 100; $i++) {
            $s = @stream_socket_client("tcp://127.0.0.1:{$this->port}", $errno, $error, 0.2);
            if ($s !== false) {
                fclose($s);
                return;
            }
            usleep(50_000);
        }
        throw new \RuntimeException('the test OTLP receiver did not start');
    }

    public function endpoint(): string
    {
        return "http://127.0.0.1:{$this->port}";
    }

    /** @return list<array{path: string, method: string, contentType: ?string, apiKey: ?string, body: string}> */
    public function requests(?string $path = null): array
    {
        $raw = @file_get_contents("{$this->dir}/requests.log");
        $all = $raw === false ? [] : array_map(function ($l) {
            $r = json_decode($l, true);
            $r['body'] = base64_decode($r['body']);
            return $r;
        }, array_values(array_filter(explode("\n", $raw))));
        return array_values(array_filter($all, fn ($r) => $path === null || $r['path'] === $path));
    }

    /** The log records of every POST /v1/logs (OTLP/JSON bodies). @return list<array<string, mixed>> */
    public function logRecords(): array
    {
        $out = [];
        foreach ($this->requests('/v1/logs') as $r) {
            foreach (json_decode($r['body'], true)['resourceLogs'] ?? [] as $rl) {
                foreach ($rl['scopeLogs'] ?? [] as $sl) {
                    foreach ($sl['logRecords'] ?? [] as $lr) {
                        $lr['resource'] = $rl['resource'] ?? [];
                        $out[] = $lr;
                    }
                }
            }
        }
        return $out;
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

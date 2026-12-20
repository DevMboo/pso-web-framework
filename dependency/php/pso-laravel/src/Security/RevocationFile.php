<?php

declare(strict_types=1);

namespace Pso\Security;

use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;

/**
 * The revocation list of PSO_JWT_REVOCATION_FILE, kept current: at most every PSO_JWT_REVOCATION_RELOAD_SECONDS the file's modification time
 * and size are compared and, on a change, the file is re-read. A replacement that is invalid or unreadable is ignored with a warning: the last
 * good list keeps applying (never fail open, never clear the list). The file must be valid when this object is created.
 *
 * PHP note: the state lives in this object. Under PHP-FPM every request process reads the file once; in a long-running worker (Octane, the
 * queue worker, pso:serve) the reload interval applies within the process.
 */
final class RevocationFile
{
    private RevocationList $list;
    private float $checkedAt;
    private string $signature;
    /** @var callable(): float */
    private $clock;

    /**
     * @param (callable(): float)|null $clock seconds (tests); default microtime(true)
     * @throws \InvalidArgumentException when the file is missing or invalid
     */
    public function __construct(private readonly string $path, private readonly int $reloadSeconds = 5, ?callable $clock = null, private readonly LoggerInterface $logger = new NullLogger())
    {
        $this->clock = $clock ?? static fn (): float => microtime(true);
        $this->signature = $this->stat();
        $this->list = RevocationList::parseFile($path);
        $this->checkedAt = ($this->clock)();
    }

    private function stat(): string
    {
        clearstatcache(true, $this->path);
        $mtime = @filemtime($this->path);
        $size = @filesize($this->path);
        return $mtime === false || $size === false ? 'missing' : "{$mtime}:{$size}";
    }

    public function current(): RevocationList
    {
        $now = ($this->clock)();
        if ($now - $this->checkedAt < $this->reloadSeconds) {
            return $this->list;
        }
        $this->checkedAt = $now;
        $signature = $this->stat();
        if ($signature === $this->signature) {
            return $this->list;
        }
        $this->signature = $signature; // a broken replacement is reported once, then retried when the file changes again
        try {
            $this->list = RevocationList::parseFile($this->path);
            $this->logger->info('PSO revocation list reloaded', ['pso.revocation.entries' => $this->list->size()]);
        } catch (\InvalidArgumentException $e) {
            $this->logger->warning('PSO revocation file ignored: the last valid list keeps applying', ['pso.revocation.error' => $e->getMessage()]);
        }
        return $this->list;
    }
}

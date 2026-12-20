<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Pso\Json\Canonical;
use stdClass;

/** The declared events of one service, by name (the highest declared version is the one published). */
final class EventRegistry
{
    /** @var array<string, EventDecl> */
    private array $byName = [];

    public function add(EventDecl $d): void
    {
        $prev = $this->byName[$d->name] ?? null;
        if ($prev !== null && $prev->version >= $d->version) {
            if ($prev->version === $d->version) {
                throw new DispatchException('PSO_DISPATCH_EVENT_DUPLICATE', "event \"{$d->name}\" is declared more than once");
            }
            return;
        }
        $this->byName[$d->name] = $d;
    }

    public function get(string $name): ?EventDecl
    {
        return $this->byName[$name] ?? null;
    }

    /** @return list<EventDecl> */
    public function all(): array
    {
        $all = array_values($this->byName);
        usort($all, fn (EventDecl $a, EventDecl $b) => strcmp($a->name, $b->name));
        return $all;
    }

    public static function fromDirectory(string $dir): self
    {
        $reg = new self();
        if (!is_dir($dir)) {
            return $reg;
        }
        $problems = [];
        $decls = [];
        $files = glob(rtrim($dir, '/\\') . '/*.events.json') ?: [];
        sort($files);
        foreach ($files as $f) {
            $name = basename($f);
            try {
                $doc = Canonical::parse((string) file_get_contents($f));
            } catch (\InvalidArgumentException) {
                $problems[] = "{$name}: cannot be read (invalid JSON)";
                continue;
            }
            $items = $doc instanceof stdClass && isset($doc->events) && is_array($doc->events) ? $doc->events : null;
            if ($items === null) {
                $problems[] = "{$name}: expected {\"events\": [...]}";
                continue;
            }
            $bad = self::problems($items, "{$name}: ");
            array_push($problems, ...$bad);
            if ($bad) {
                continue;
            }
            foreach ($items as $e) {
                $decls[] = new EventDecl($e->name, (int) $e->version, $e->channel, $e->schema ?? null, $e->compatibility ?? 'full', array_map('intval', $e->accepts ?? []), ($e->publish ?? true) !== false, $e->key ?? null, $e->from ?? null);
            }
        }
        if ($problems) {
            throw new DispatchException('PSO_DISPATCH_DECLARATION', "invalid event declarations:\n - " . implode("\n - ", $problems));
        }
        foreach ($decls as $d) {
            $reg->add($d);
        }
        return $reg;
    }

    /**
     * @param list<mixed> $items
     * @return list<string>
     */
    public static function problems(array $items, string $where = ''): array
    {
        $p = [];
        $seen = [];
        $channels = [];
        foreach ($items as $e) {
            if (!$e instanceof stdClass) {
                $p[] = "{$where}an event must be an object";
                continue;
            }
            $name = is_string($e->name ?? null) ? $e->name : null;
            $at = "{$where}event \"{$name}\"";
            if ($name === null || !Envelope::isEventName($name)) {
                $p[] = "{$at}: invalid name (dotted lower-case, e.g. users.created)";
            }
            $versionOk = isset($e->version) && Envelope::isInteger($e->version) && $e->version >= 1;
            if (!$versionOk) {
                $p[] = "{$at}: version must be an integer >= 1";
            }
            $channel = is_string($e->channel ?? null) ? $e->channel : null;
            if ($channel === null || !Envelope::isChannelName($channel)) {
                $p[] = "{$at}: invalid channel";
            }
            $k = $name . '@' . Canonical::serialize($e->version ?? null);
            if (isset($seen[$k])) {
                $p[] = "{$at}: declared twice with version " . Canonical::serialize($e->version ?? null);
            }
            $seen[$k] = true;
            if (property_exists($e, 'compatibility') && !in_array($e->compatibility, ['backward', 'forward', 'full', 'none'], true)) {
                $p[] = "{$at}: unknown compatibility policy";
            }
            if (property_exists($e, 'accepts') && (!is_array($e->accepts) || array_filter($e->accepts, fn ($v) => !Envelope::isInteger($v) || $v < 1 || ($versionOk && $v >= $e->version)))) {
                $p[] = "{$at}: accepts must list older versions";
            }
            if (property_exists($e, 'schema')) {
                foreach (Schema::schemaProblems($e->schema) as $x) {
                    $p[] = "{$at}: {$x}";
                }
            }
            if (property_exists($e, 'from') && (!is_string($e->from) || !Trust::isServiceName($e->from))) {
                $p[] = "{$at}: from must name a service (lower-case, e.g. orders-service)";
            }
            if (property_exists($e, 'from') && ($e->publish ?? true) !== false) {
                $p[] = "{$at}: from names the publisher of an event this service only consumes: it needs publish: false";
            }
            if ($name !== null && $channel !== null) {
                if (isset($channels[$name]) && $channels[$name] !== $channel) {
                    $p[] = "event \"{$name}\" is declared on two channels (\"{$channels[$name]}\" and \"{$channel}\")";
                }
                $channels[$name] = $channel;
            }
        }
        return $p;
    }
}

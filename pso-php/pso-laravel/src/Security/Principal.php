<?php

declare(strict_types=1);

namespace Pso\Security;

/** The authenticated caller: only what the validated token says. Frontend checks are a convenience; this is the authoritative boundary. */
final class Principal
{
    /**
     * @param list<string> $audiences
     * @param list<string> $scopes
     * @param list<string> $roles
     * @param array<string, mixed> $claims
     */
    public function __construct(
        public readonly string $subject,
        public readonly string $issuer,
        public readonly array $audiences,
        public readonly array $scopes,
        public readonly array $roles,
        public readonly float $expiresAt,
        public readonly array $claims,
    ) {
    }

    public function hasScope(string $s): bool
    {
        return in_array($s, $this->scopes, true);
    }

    public function hasRole(string $r): bool
    {
        return in_array($r, $this->roles, true);
    }

    /**
     * All $scopes AND, when roles are listed, at least one of them; an empty requirement allows any authenticated caller.
     *
     * @param list<string> $scopes
     * @param list<string> $roles
     */
    public function allows(array $scopes, array $roles = []): bool
    {
        foreach ($scopes as $s) {
            if (!$this->hasScope($s)) {
                return false;
            }
        }
        if (!$roles) {
            return true;
        }
        foreach ($roles as $r) {
            if ($this->hasRole($r)) {
                return true;
            }
        }
        return false;
    }
}

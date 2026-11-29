"""Rate limiting with the token-bucket rules of the TypeScript orchestrator and the Spring starter (the PSO rate-limit rules shared by every runtime).

A policy allows ``limit`` requests per ``window_seconds`` with bursts of ``burst``. The client identity is the peer address, or, when
the peer is a trusted proxy, the rightmost address of ``X-Forwarded-For`` that is not itself a trusted proxy (a value the client
prepended is never used). Buckets are in process memory with a bounded number of keys (least recently used evicted).
"""

from __future__ import annotations

import ipaddress
import math
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Callable, Iterable


@dataclass(frozen=True)
class RatePolicy:
    limit: int
    window_seconds: int
    burst: int

    @property
    def refill_per_ms(self) -> float:
        return self.limit / (self.window_seconds * 1000.0)


@dataclass(frozen=True)
class Decision:
    allowed: bool
    limit: int
    remaining: int = 0
    retry_after: int = 0


class TokenBuckets:
    def __init__(self, max_keys: int = 10_000, clock: Callable[[], float] | None = None) -> None:
        self._max = max_keys
        self._clock = clock or (lambda: time.time() * 1000.0)
        self._b: OrderedDict[str, list[float]] = OrderedDict()
        self._lock = threading.Lock()
        self.allowed = 0
        self.denied = 0

    def check(self, key: str, p: RatePolicy) -> Decision:
        with self._lock:
            now = self._clock()
            b = self._b.pop(key, None)
            if b is None:
                while len(self._b) >= self._max:
                    self._b.popitem(last=False)
                b = [float(p.burst), now]
            b[0] = min(float(p.burst), b[0] + (now - b[1]) * p.refill_per_ms)
            b[1] = now
            self._b[key] = b
            if b[0] >= 1:
                b[0] -= 1
                self.allowed += 1
                return Decision(True, p.limit, int(math.floor(b[0])))
            self.denied += 1
            return Decision(False, p.limit, 0, int(math.ceil((1 - b[0]) / p.refill_per_ms / 1000.0)))


def _norm(addr: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        ip = ipaddress.ip_address(addr.strip().strip("[]"))
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        return ip.ipv4_mapped
    return ip


def client_address(peer: str, forwarded_for: Iterable[str], trusted_proxies: Iterable[str]) -> str:
    nets = []
    for t in trusted_proxies:
        try:
            nets.append(ipaddress.ip_network(t.strip(), strict=False))
        except ValueError:
            continue
    p = _norm(peer)
    peer_s = str(p) if p else peer

    def trusted(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
        return any(ip.version == n.version and ip in n for n in nets)

    if not nets or p is None or not trusted(p):
        return peer_s
    chain = [x for line in forwarded_for for x in line.split(",")]
    for raw in reversed(chain):
        ip = _norm(raw)
        if ip is None:
            return peer_s  # garbage never selects an identity
        if not trusted(ip):
            return str(ip)
    return peer_s

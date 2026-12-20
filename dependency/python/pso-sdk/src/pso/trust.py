"""Publisher authentication for Dispatch, identical in every runtime.

``x-pso-signature: v1=<base64url(HMAC-SHA256(key, channel + "\\n" + exact envelope bytes))>`` (no padding). A consumer looks the key
up by the source the envelope CLAIMS, so a service that only holds its own key cannot sign for another one. It does not prevent the
replay of a captured message (the idempotency store covers its retention window); broker ACLs remain the first line of defence.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
from dataclasses import dataclass, field
from typing import Literal, Mapping, TYPE_CHECKING

if TYPE_CHECKING:
    from .events import EventDecl

SIGNATURE_HEADER = "x-pso-signature"
MIN_KEY_LENGTH = 32
TrustMode = Literal["off", "permissive", "required"]
TRUST_MODES: tuple[TrustMode, ...] = ("off", "permissive", "required")
Verdict = Literal["verified", "unsigned", "unknown-source", "invalid"]
_SERVICE = re.compile(r"^[a-z][a-z0-9]*(-[a-z0-9]+)*$")


@dataclass(frozen=True)
class DispatchTrust:
    mode: TrustMode = "off"
    signing_key: str | None = None
    keys: Mapping[str, tuple[str, ...]] = field(default_factory=dict)


NO_TRUST = DispatchTrust()


def _mac(key: str, channel: str, body: bytes) -> bytes:
    return hmac.new(key.encode("utf-8"), channel.encode("utf-8") + b"\n" + body, hashlib.sha256).digest()


def sign_message(key: str, channel: str, body: bytes) -> str:
    return "v1=" + base64.urlsafe_b64encode(_mac(key, channel, body)).rstrip(b"=").decode("ascii")


def verify_message(trust: DispatchTrust, channel: str, body: bytes, header: str | None, claimed_source: str) -> Verdict:
    if not header:
        return "unsigned"
    keys = trust.keys.get(claimed_source)
    if not keys:
        return "unknown-source"
    if not header.startswith("v1=") or len(header) > 200:
        return "invalid"
    raw = header[3:]
    try:
        got = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
    except (ValueError, TypeError):
        return "invalid"
    if len(got) != 32:
        return "invalid"
    return "verified" if any(hmac.compare_digest(_mac(k, channel, body), got) for k in keys) else "invalid"


def env_name_of(service: str) -> str:
    """``users-service`` -> ``USERS_SERVICE`` (the PSO_UPSTREAM_<NAME> convention)."""
    return re.sub(r"[^A-Z0-9]+", "_", service.upper())


def load_trust_keys(env: Mapping[str, str], own_source: str, mode: TrustMode, problems: list[str]) -> DispatchTrust:
    """PSO_DISPATCH_SIGNING_KEY (own key, 32+ characters) and PSO_DISPATCH_TRUST_KEY_<SERVICE> (comma separated while rotating)."""
    keys: dict[str, list[str]] = {}

    def add(source: str, values: list[str], variable: str) -> None:
        if any(len(k) < MIN_KEY_LENGTH for k in values):
            problems.append(f"{variable} must be at least {MIN_KEY_LENGTH} characters (use a random value, for example 32 bytes in base64)")
            return
        keys.setdefault(source, []).extend(values)

    signing = (env.get("PSO_DISPATCH_SIGNING_KEY") or "").strip() or None
    if signing:
        add(own_source, [signing], "PSO_DISPATCH_SIGNING_KEY")
    for name, value in env.items():
        if not name.startswith("PSO_DISPATCH_TRUST_KEY_") or not value:
            continue
        source = name[len("PSO_DISPATCH_TRUST_KEY_"):].lower().replace("_", "-")
        if not _SERVICE.fullmatch(source):
            problems.append(f"{name} does not name a service (PSO_DISPATCH_TRUST_KEY_<SERVICE>)")
            continue
        add(source, [x.strip() for x in value.split(",") if x.strip()], name)
    return DispatchTrust(mode=mode, signing_key=signing if signing and len(signing) >= MIN_KEY_LENGTH else None, keys={k: tuple(v) for k, v in keys.items()})


def is_service_name(s: str) -> bool:
    return len(s) <= 100 and re.fullmatch(r"[a-z][a-z0-9]*(-[a-z0-9]+)*", s) is not None


def producer_allowed(self_source: str, decl: "EventDecl", claimed_source: str) -> bool:
    """May the service named by an envelope publish this event type? A signature proves WHO sent a message, not that the sender owns
    the event: the declaration names its publisher (``from``): only that service; the envelope names this service itself: only an event
    it publishes; otherwise any service whose signature verifies. Identical in every runtime (support/fixtures/contracts/dispatch/producers.json)."""
    if decl.from_ is not None:
        return claimed_source == decl.from_
    return claimed_source != self_source or decl.publish

"""Event declarations: the ``dispatch/*.events.json`` files every non-Node runtime uses (the Spring starter reads the same format).

A declaration is what permits publishing an event; a consumer may only handle a declared event. The CLI locks the contracts of a
workspace (``pso dispatch:lock``) so a version can never change incompatibly under the services that already consume it.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

from .envelope import is_channel_name, is_event_name
from .errors import DispatchError
from .schema import schema_problems
from .trust import is_service_name

COMPATIBILITY = ("backward", "forward", "full", "none")


@dataclass(frozen=True)
class EventDecl:
    name: str
    version: int
    channel: str
    schema: dict[str, Any] | None = None
    compatibility: str = "full"
    accepts: tuple[int, ...] = ()
    publish: bool = True
    key: str | None = None
    #: the service that publishes an event this service only consumes: with publisher authentication on, the only accepted source
    from_: str | None = None
    file: str | None = field(default=None, compare=False)

    def key_of(self, payload: Any) -> str | None:
        """The partition / ordering key: the dotted payload path ``key`` names (``order.id``)."""
        if not self.key:
            return None
        v: Any = payload
        for part in self.key.split("."):
            v = v.get(part) if isinstance(v, dict) else None
        if v is None or v == "":
            return None
        return v if isinstance(v, str) else json.dumps(v)


def declaration_problems(items: Iterable[dict[str, Any]], where: str = "") -> list[str]:
    p: list[str] = []
    seen: set[str] = set()
    channels: dict[str, str] = {}
    for e in items:
        at = f'{where}event "{e.get("name")}"'
        name, version, channel = e.get("name"), e.get("version"), e.get("channel")
        if not isinstance(name, str) or not is_event_name(name):
            p.append(f"{at}: invalid name (dotted lower-case, e.g. users.created)")
        if not isinstance(version, int) or isinstance(version, bool) or version < 1:
            p.append(f"{at}: version must be an integer >= 1")
        if not isinstance(channel, str) or not is_channel_name(channel):
            p.append(f"{at}: invalid channel")
        k = f"{name}@{version}"
        if k in seen:
            p.append(f"{at}: declared twice with version {version}")
        seen.add(k)
        if "compatibility" in e and e["compatibility"] not in COMPATIBILITY:
            p.append(f"{at}: unknown compatibility policy")
        acc = e.get("accepts")
        if acc is not None and (not isinstance(acc, list) or any(not isinstance(v, int) or v < 1 or (isinstance(version, int) and v >= version) for v in acc)):
            p.append(f"{at}: accepts must list older versions")
        if "schema" in e:
            p.extend(f"{at}: {x}" for x in schema_problems(e["schema"]))
        if "from" in e and (not isinstance(e["from"], str) or not is_service_name(e["from"])):
            p.append(f"{at}: from must name a service (lower-case, e.g. orders-service)")
        if "from" in e and e.get("publish", True) is not False:
            p.append(f"{at}: from names the publisher of an event this service only consumes: it needs publish: false")
        if isinstance(name, str) and isinstance(channel, str):
            prev = channels.get(name)
            if prev and prev != channel:
                p.append(f'event "{name}" is declared on two channels ("{prev}" and "{channel}")')
            channels[name] = channel
    return p


class EventRegistry:
    """The declared events of one service, by name (the highest declared version is the one published)."""

    def __init__(self) -> None:
        self._by_name: dict[str, EventDecl] = {}

    def add(self, d: EventDecl) -> None:
        prev = self._by_name.get(d.name)
        if prev and prev.version >= d.version:
            if prev.version == d.version:
                raise DispatchError("PSO_DISPATCH_EVENT_DUPLICATE", f'event "{d.name}" is declared more than once')
            return
        self._by_name[d.name] = d

    def get(self, name: str) -> EventDecl | None:
        return self._by_name.get(name)

    def all(self) -> list[EventDecl]:
        return sorted(self._by_name.values(), key=lambda e: e.name)

    def channels(self) -> list[str]:
        return sorted({e.channel for e in self._by_name.values()})

    @staticmethod
    def from_directory(directory: str | Path) -> "EventRegistry":
        """Loads every ``*.events.json`` of ``directory`` (missing directory = no events). Every problem is reported together."""
        reg = EventRegistry()
        d = Path(directory)
        if not d.is_dir():
            return reg
        problems: list[str] = []
        decls: list[EventDecl] = []
        for f in sorted(d.glob("*.events.json")):
            try:
                doc = json.loads(f.read_text(encoding="utf-8-sig"))
            except (OSError, ValueError) as ex:
                problems.append(f"{f.name}: cannot be read ({type(ex).__name__})")
                continue
            items = doc.get("events") if isinstance(doc, dict) else None
            if not isinstance(items, list):
                problems.append(f'{f.name}: expected {{"events": [...]}}')
                continue
            bad = declaration_problems(items, f"{f.name}: ")
            problems.extend(bad)
            if bad:
                continue
            for e in items:
                decls.append(EventDecl(name=e["name"], version=e["version"], channel=e["channel"], schema=e.get("schema"), compatibility=e.get("compatibility", "full"),
                                       accepts=tuple(e.get("accepts", [])), publish=e.get("publish", True) is not False, key=e.get("key"), from_=e.get("from"), file=f.name))
        if problems:
            raise DispatchError("PSO_DISPATCH_DECLARATION", "invalid event declarations:\n - " + "\n - ".join(problems))
        for x in decls:
            reg.add(x)
        return reg

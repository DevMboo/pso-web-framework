"""``python -m pso_fastapi.outbox``: the operator command of the transactional outbox of a FastAPI service.

    python -m pso_fastapi.outbox failed [--limit 100]          list the rows the relay gave up on (never their payload)
    python -m pso_fastapi.outbox replay --id <event id> ...     make those failed rows pending again
    python -m pso_fastapi.outbox replay --all                   make every failed row pending again

It runs in the service's container (same image, same PSO_DB_* environment), talks to the database only and opens no network endpoint.
A replayed row is published by the running service's relay, with its original event id (at least once: consumers deduplicate on it).
Exit status: 0 done, 1 some requested ids were not failed (left untouched), 2 usage or configuration error.
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from typing import Sequence, TextIO

from pso.errors import ConfigurationError
from pso.observability import configure_logging
from pso.settings import load_settings

from .database import SqlAlchemyOutboxStore, create_engine


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m pso_fastapi.outbox", description="Inspect and replay failed rows of the PSO transactional outbox")
    sub = p.add_subparsers(dest="command", required=True)
    f = sub.add_parser("failed", help="list the rows the relay gave up on")
    f.add_argument("--limit", type=int, default=100)
    r = sub.add_parser("replay", help="make failed rows pending again; the relay publishes them")
    g = r.add_mutually_exclusive_group(required=True)
    g.add_argument("--all", action="store_true", help="every failed row")
    g.add_argument("--id", action="append", dest="ids", metavar="EVENT_ID", help="one failed row (repeatable)")
    return p


async def run(argv: Sequence[str], store: SqlAlchemyOutboxStore, out: TextIO = sys.stdout) -> int:
    args = _parser().parse_args(list(argv))
    if args.command == "failed":
        rows = await store.failed(args.limit)
        for row in rows:
            out.write(f"{row.id}\t{row.channel}\tattempts={row.attempts}\terror={row.last_error or '-'}\tfailed_at={row.failed_at.isoformat() if row.failed_at else '-'}\n")
        out.write(f"{len(rows)} failed outbox event(s)\n")
        return 0
    result = await store.replay_failed(None if args.all else args.ids)
    out.write(f"replayed {len(result.replayed)} failed outbox event(s){': ' + ', '.join(result.replayed) if result.replayed else ''}\n")
    if result.skipped:
        out.write(f"not replayed (not failed: unknown, pending or already published): {', '.join(result.skipped)}\n")
        return 1
    return 0


async def _main(argv: Sequence[str]) -> int:
    from sqlalchemy.ext.asyncio import async_sessionmaker

    settings = load_settings()
    configure_logging(settings.service, settings.log_level, settings.log_format)  # the audit line of a replay, in the service's log format
    engine = create_engine(settings)
    try:
        return await run(argv, SqlAlchemyOutboxStore(async_sessionmaker(engine, expire_on_commit=False)))
    finally:
        await engine.dispose()


def main(argv: Sequence[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else list(argv)
    _parser().parse_args(argv)  # usage errors (and --help) before the configuration is read
    try:
        return asyncio.run(_main(argv))
    except ConfigurationError as ex:
        sys.stderr.write(f"{ex.code}: {'; '.join(ex.problems)}\n")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

"""``python manage.py pso_outbox``: the operator command of the transactional outbox of a Django service.

    python manage.py pso_outbox failed [--limit 100]          list the rows the relay gave up on (never their payload)
    python manage.py pso_outbox replay --id <event id> ...     make those failed rows pending again
    python manage.py pso_outbox replay --all                   make every failed row pending again

It talks to the database only and opens no network endpoint. A replayed row is published by ``pso_worker`` with its original event id
(at least once: consumers deduplicate on it). A requested id that is not failed (unknown, pending or already published) is left untouched
and the command fails, naming it.
"""

from __future__ import annotations

from typing import Any

from django.core.management.base import BaseCommand, CommandError

from pso_django.dispatch import outbox


class Command(BaseCommand):
    help = "Inspect and replay failed rows of the PSO transactional outbox"

    def add_arguments(self, parser: Any) -> None:
        sub = parser.add_subparsers(dest="action", required=True)
        f = sub.add_parser("failed", help="list the rows the relay gave up on")
        f.add_argument("--limit", type=int, default=100)
        r = sub.add_parser("replay", help="make failed rows pending again; pso_worker publishes them")
        g = r.add_mutually_exclusive_group(required=True)
        g.add_argument("--all", action="store_true", help="every failed row")
        g.add_argument("--id", action="append", dest="ids", metavar="EVENT_ID", help="one failed row (repeatable)")

    def handle(self, *args: Any, **options: Any) -> None:
        if options["action"] == "failed":
            rows = outbox.failed(options["limit"])
            for row in rows:
                self.stdout.write(f"{row.id}\t{row.channel}\tattempts={row.attempts}\terror={row.last_error or '-'}\t"
                                  f"failed_at={row.failed_at.isoformat() if row.failed_at else '-'}")
            self.stdout.write(f"{len(rows)} failed outbox event(s)")
            return
        result = outbox.replay_failed(None if options["all"] else options["ids"])
        self.stdout.write(f"replayed {len(result.replayed)} failed outbox event(s){': ' + ', '.join(result.replayed) if result.replayed else ''}")
        if result.skipped:
            raise CommandError(f"not replayed (not failed: unknown, pending or already published): {', '.join(result.skipped)}")

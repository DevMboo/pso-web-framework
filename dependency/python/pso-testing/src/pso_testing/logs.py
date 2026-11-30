"""Captured log records of the PSO runtime and the application (the standard logging module), with assertions."""

from __future__ import annotations

import logging
from typing import Any

from .assertions import PsoAssertionError


class LogCapture(logging.Handler):
    """``with LogCapture() as logs: ...`` collects every record of the root logger (and its children) while the block runs."""

    def __init__(self, level: int = logging.DEBUG) -> None:
        super().__init__(level)
        self.records: list[logging.LogRecord] = []
        self._previous = logging.getLogger().level

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)

    def __enter__(self) -> "LogCapture":
        root = logging.getLogger()
        root.addHandler(self)
        root.setLevel(min(self.level, root.level or logging.DEBUG))
        return self

    def __exit__(self, *_: Any) -> None:
        root = logging.getLogger()
        root.removeHandler(self)
        root.setLevel(self._previous)

    def assert_logged(self, level: str, message: str, **fields: Any) -> logging.LogRecord:
        for r in self.records:
            pso = getattr(r, "pso", {}) or {}
            if r.levelname.lower() == level.lower() and message in r.getMessage() and all(pso.get(k) == v or getattr(r, k, None) == v for k, v in fields.items()):
                return r
        raise PsoAssertionError(f'expected a "{level}" log record containing {message!r}', expected={"level": level, "message": message, **fields},
                                actual=[f"{r.levelname} {r.getMessage()}" for r in self.records[-10:]])

    def assert_not_logged(self, text: str) -> None:
        for r in self.records:
            if text in r.getMessage() or text in str(getattr(r, "pso", "")):
                raise PsoAssertionError("a log record contains a value that must never be logged", expected="no occurrence", actual=f"{r.levelname} {r.getMessage()}"[:300])

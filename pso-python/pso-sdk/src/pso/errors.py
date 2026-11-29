"""Stable errors with a code. Messages never contain payloads, tokens or credentials."""

from __future__ import annotations


class PsoError(Exception):
    code: str

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class DispatchError(PsoError):
    """A Dispatch failure (same codes as the TypeScript and Java runtimes: PSO_DISPATCH_*)."""


class ConfigurationError(PsoError):
    """The PSO configuration of the service is invalid; raised at start-up, never per request."""

    def __init__(self, problems: list[str], code: str = "PSO_CONFIG_INVALID") -> None:
        super().__init__(code, "invalid PSO configuration:\n - " + "\n - ".join(problems))
        self.problems = problems

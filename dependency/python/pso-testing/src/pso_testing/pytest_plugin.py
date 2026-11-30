"""The PSO pytest plugin (loaded automatically through the ``pytest11`` entry point when pso-testing is installed).

* registers the PSO test categories as markers: ``integration``, ``contract``, ``e2e`` (a test without one is a unit test);
  `pso test` selects them with ``-m``;
* adds the structured expected/actual comparison of plain ``assert a == b`` failures (the ``PSO-DIFF:`` line), next to pytest's own text;
* provides the ``pso_issuer`` fixture (a test identity provider, see :class:`pso_testing.TestIssuer`).
"""

from __future__ import annotations

from typing import Any

import pytest

from .diff import diff_values, encode, show
from .security import TestIssuer

CATEGORIES = {
    "integration": "PSO integration test: real persistence, brokers, authentication or service communication (pso test --type integration)",
    "contract": "PSO contract test: schemas, API contracts, Dispatch envelopes, compatibility (pso test --type contract)",
    "e2e": "PSO end-to-end test: a complete workflow across applications (pso test --type e2e)",
}


def pytest_configure(config: pytest.Config) -> None:
    for name, help_text in CATEGORIES.items():
        config.addinivalue_line("markers", f"{name}: {help_text}")


def pytest_assertrepr_compare(config: pytest.Config, op: str, left: Any, right: Any) -> list[str] | None:
    """Keeps pytest's explanation and appends the PSO structured comparison (the convention is ``assert actual == expected``)."""
    if op != "==":
        return None
    diffs = diff_values(right, left)
    if not diffs:
        return None
    return [f"{show(left, 80)} == {show(right, 80)}", *(f"  {d['path']}: expected {d.get('expected', '(absent)')}, actual {d.get('actual', '(absent)')}" for d in diffs[:8]),
            encode({"expected": show(right, 2000), "actual": show(left, 2000), "differences": diffs})]


@pytest.fixture()
def pso_issuer() -> TestIssuer:
    """A test identity provider with the service's configured issuer and audience (PSO_JWT_ISSUER / PSO_JWT_AUDIENCE)."""
    return TestIssuer()

"""PSO Testing for Python services (FastAPI and Django): structured assertions, RFC 9457 and response assertions, a test identity
provider for the services' real verifier, the real Dispatch runtime on the test adapter, captured logs, and the pytest plugin
(categories, structured comparisons) that `pso test` relies on. Test-only: a development dependency, never shipped in an image."""

from .assertions import PsoAssertionError, assert_contains, assert_equals, assert_json, assert_matches, assert_problem, assert_raises, assert_response, pending
from .diff import diff_values, redact
from .logs import LogCapture
from .security import TestIssuer, TestSecurityError, assert_test_environment

__all__ = [
    "LogCapture", "PsoAssertionError", "TestIssuer", "TestSecurityError", "assert_contains", "assert_equals", "assert_json", "assert_matches",
    "assert_problem", "assert_raises", "assert_response", "assert_test_environment", "diff_values", "pending", "redact",
]

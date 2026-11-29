"""PSO development kit for Python services (shared by ``pso-fastapi`` and ``pso-django``).

Everything a PSO service needs to take part in a workspace, with the semantics of the TypeScript orchestrator and the Spring
starters: configuration from the PSO environment, bearer-token validation, RFC 9457 problems, correlation and trace propagation,
redacted structured logs, rate limiting, service discovery and PSO Dispatch (canonical envelope, signatures, idempotency, outbox).
"""

from .errors import ConfigurationError, DispatchError, PsoError
from .problems import FieldProblem, ProblemException, problem_body
from .security import AuthenticationFailed, JwtVerifier, Principal, allowed
from .service import SDK_VERSION, PsoService, build_service, server_ssl_context
from .settings import PsoSettings, load_settings

__version__ = SDK_VERSION
__all__ = ["AuthenticationFailed", "ConfigurationError", "DispatchError", "FieldProblem", "JwtVerifier", "Principal", "ProblemException", "PsoError",
           "PsoService", "PsoSettings", "SDK_VERSION", "allowed", "build_service", "load_settings", "problem_body", "server_ssl_context"]

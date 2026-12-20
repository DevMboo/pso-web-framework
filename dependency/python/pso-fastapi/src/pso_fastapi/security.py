"""Authentication and authorization as FastAPI dependencies.

Security is deny-by-default: every route of the application must declare its access with one of these dependencies, either on the
route or on its router. A route that declares none makes the application refuse to start (``PSO_ROUTE_UNSECURED``), so an endpoint
can never be exposed by forgetting a decorator.

    router = APIRouter(dependencies=[Depends(require("products:read"))])
    @router.post("/products", dependencies=[Depends(require("products:write"))])
    @router.get("/status", dependencies=[Depends(public)])

Frontend permission checks are a convenience; these dependencies are the authoritative boundary.
"""

from __future__ import annotations

from typing import Any, Callable

from fastapi import Request
from fastapi.routing import iter_route_contexts
from starlette.concurrency import run_in_threadpool
from starlette.routing import Match

from pso.security import AuthenticationFailed, Principal, allowed
from pso.service import PsoService

from .errors import AccessDenied, Unauthenticated

PSO_SECURITY_MARK = "__pso_security__"


def _service(request: Request) -> PsoService:
    return request.app.state.pso  # type: ignore[no-any-return]


async def _verify(service: PsoService, authorization: str | None) -> Principal:
    """The SDK verifier. With token introspection configured a verification may wait on the network (bounded by
    PSO_JWT_INTROSPECTION_TIMEOUT_MS): it then runs in the thread pool so the event loop keeps serving other requests."""
    checks = getattr(service.verifier, "checks", None)
    if checks is not None and checks.introspection is not None:
        return await run_in_threadpool(service.verifier.verify_header, authorization)
    return service.verifier.verify_header(authorization)


async def principal(request: Request) -> Principal:
    """The authenticated caller (validated bearer token). 401 problem when there is none or it is invalid."""
    cached = getattr(request.state, "pso_principal", None)
    if cached is not None:
        return cached  # type: ignore[no-any-return]
    try:
        p = await _verify(_service(request), request.headers.get("authorization"))
    except AuthenticationFailed as ex:
        raise Unauthenticated(ex.reason) from None
    request.state.pso_principal = p
    return p


def require(*scopes: str, roles: tuple[str, ...] | list[str] = ()) -> Callable[..., Any]:
    """All ``scopes`` AND, when given, one of ``roles``. ``require()`` alone means: any authenticated caller."""
    need_roles = tuple(roles)

    async def dependency(request: Request) -> Principal:
        p = await principal(request)
        if not allowed(p, scopes, need_roles):
            raise AccessDenied()
        return p
    setattr(dependency, PSO_SECURITY_MARK, {"scopes": list(scopes), "roles": list(need_roles)})
    dependency.__name__ = f"require({','.join(scopes)})"
    return dependency


async def public() -> None:
    """Explicitly public: reachable without a token (the health probes are public by default)."""
    return None


setattr(public, PSO_SECURITY_MARK, {"public": True})
setattr(principal, PSO_SECURITY_MARK, {"scopes": [], "roles": []})


def _effective(routes: list[Any]) -> list[Any]:
    """The application's endpoints with their effective dependencies (included routers flattened, router dependencies applied)."""
    return [rc for rc in iter_route_contexts(routes) if getattr(rc, "dependant", None) is not None]


def _marks(route: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    stack = list(route.dependant.dependencies)
    while stack:
        d = stack.pop()
        if d.call is not None and hasattr(d.call, PSO_SECURITY_MARK):
            out.append(getattr(d.call, PSO_SECURITY_MARK))
        stack.extend(d.dependencies)
    return out


def unsecured_routes(routes: list[Any], prefix: str) -> list[str]:
    """Routes that declare neither ``require(...)``, ``principal`` nor ``public``: the reason the application refuses to start."""
    bad: list[str] = []
    for r in _effective(routes):
        if not _marks(r):
            bad.append(f"{','.join(sorted(r.methods or []))} {r.path}")
    return bad


def access_table(routes: list[Any]) -> list[dict[str, Any]]:
    """What each route requires (for ``pso routes:inspect`` and Studio)."""
    out = []
    for r in _effective(routes):
        marks = _marks(r)
        out.append({"methods": sorted(r.methods or []), "path": r.path, "public": any(m.get("public") for m in marks),
                    "scopes": sorted({s for m in marks for s in m.get("scopes", [])}), "roles": sorted({x for m in marks for x in m.get("roles", [])})})
    return out


def access_resolver(app: Any, service: PsoService) -> Callable[[dict[str, Any]], Any]:
    """The middleware half of the access rules: find the route a request matches and enforce what it declares BEFORE the endpoint
    runs (and so before its body is read or validated), like a servlet security filter. The decision (the principal) is cached in the
    request state, where :func:`principal` / :func:`require` find it again. A request that matches no route is left to the router
    (404); the route table is checked at start-up, so a matched route always has a rule."""
    async def decide(scope: dict[str, Any]) -> tuple[str, str] | None:
        for route in _effective(app.router.routes):
            match, _ = route.matches(scope)
            if match != Match.FULL:
                continue
            marks = _marks(route)
            if any(m.get("public") for m in marks):
                return None
            try:
                p = await _verify(service, _authorization(scope))
            except AuthenticationFailed as ex:
                return ("unauthorized", 'Bearer error="invalid_token"' if ex.reason != "missing" else "Bearer")
            for m in marks:
                if not allowed(p, m.get("scopes", []), m.get("roles", [])):
                    return ("forbidden", "")
            scope.setdefault("state", {})["pso_principal"] = p
            return None
        # no route matches: deny by default like the Spring filter chain, so an anonymous caller learns nothing about the routes (401);
        # an authenticated caller gets the router's 404 / 405
        try:
            await _verify(service, _authorization(scope))
        except AuthenticationFailed as ex:
            return ("unauthorized", 'Bearer error="invalid_token"' if ex.reason != "missing" else "Bearer")
        return None
    return decide


def _authorization(scope: dict[str, Any]) -> str | None:
    for k, v in scope.get("headers", []):
        if k == b"authorization":
            return v.decode("latin-1")
    return None

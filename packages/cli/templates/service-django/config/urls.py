"""URLs of the {{name}} service: the probes outside the service prefix, the API under it (PSO_SERVICE_PREFIX)."""

from django.urls import include, path

from pso_django.apps import service

_prefix = service().settings.prefix.lstrip("/")

urlpatterns = [
    path("", include("pso_django.urls")),
    path(f"{_prefix}/" if _prefix else "", include("products.urls")),  # pso:crud
]

handler404 = "pso_django.views.not_found"
handler500 = "pso_django.views.server_error"
handler400 = "pso_django.views.bad_request"
handler403 = "pso_django.views.permission_denied"

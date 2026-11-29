"""``path("", include("pso_django.urls"))`` in the project URLconf: the probes and metrics (never behind the service prefix)."""

from django.urls import path

from . import views

urlpatterns = [
    path("health/live", views.live, name="pso-live"),
    path("health/ready", views.ready, name="pso-ready"),
    path("metrics", views.metrics, name="pso-metrics"),
]

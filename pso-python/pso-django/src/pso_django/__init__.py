"""PSO integration for Django and Django REST Framework.

``INSTALLED_APPS += ["rest_framework", "pso_django"]``, ``MIDDLEWARE = ["pso_django.middleware.PsoMiddleware", ...]``, the
``REST_FRAMEWORK`` settings of :mod:`pso_django.drf`, ``DATABASES = {"default": pso_django.database.default()}`` and
``path("", include("pso_django.urls"))``. Dispatch: :mod:`pso_django.dispatch` and ``manage.py pso_worker``.
"""

__version__ = "0.3.0"

# pso-django

PSO Web Framework integration for [Django](https://www.djangoproject.com/) and Django REST Framework, on top of [`pso-sdk`](../pso-sdk).

```python
INSTALLED_APPS = [..., "rest_framework", "pso_django", "products"]
MIDDLEWARE = ["pso_django.middleware.PsoMiddleware", ...]
DATABASES = {"default": pso_django.database.default()}
REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": ["pso_django.drf.PsoJwtAuthentication"],
    "DEFAULT_PERMISSION_CLASSES": ["pso_django.drf.Authenticated"],   # deny by default
    "EXCEPTION_HANDLER": "pso_django.drf.exception_handler",
    "UNAUTHENTICATED_USER": None,
}
```

- views narrow access with `permission_classes = [require("products:write")]` or open it with `[Public]`; DRF decides before the body is
  parsed; Django system checks (`pso.E001`...) refuse an unsafe configuration;
- every error is an RFC 9457 problem in the PSO format, including Django's own 404 / 500;
- `path("", include("pso_django.urls"))` adds `/health/live`, `/health/ready` and `/metrics`;
- the transactional outbox (`pso_django.dispatch.outbox.publish(...)` inside `transaction.atomic()`, table `pso_outbox`) and Dispatch
  consumers (`@handler("orders.placed")` in an app's `handlers.py`) run in `python manage.py pso_worker`.
- `python manage.py pso_outbox failed` lists the outbox rows the relay gave up on; `pso_outbox replay --id <id>` (or `--all`) makes them
  pending again once the cause is fixed (`outbox.replay_failed(ids)` in code).

License: Apache-2.0.

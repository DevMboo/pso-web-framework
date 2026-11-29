"""PSO Dispatch interoperability agent (Django, pso-django): the line protocol of python_agent.py, through the integration a generated Django
service uses: the ``pso_django`` application, ``@handler`` consumers in an app's ``handlers.py`` run by ``manage.py pso_worker``, and
``pso_django.dispatch.publish`` for publishing."""

from __future__ import annotations

import json
import logging
import os
import signal
import sys
import tempfile
import threading

e = os.environ
e.update({"PSO_SERVICE_NAME": e["CL_GROUP"] if e["CL_MODE"] == "consume" else e["CL_SOURCE"], "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": e["CL_PROVIDER"],
          "PSO_DISPATCH_TRUST_MODE": e.get("CL_TRUST_MODE") or "off", "PSO_DISPATCH_REDIS_URL": e.get("PSO_TEST_REDIS_URL", ""), "PSO_DISPATCH_RABBITMQ_URL": e.get("PSO_TEST_RABBITMQ_URL", ""),
          "PSO_DISPATCH_KAFKA_BROKERS": e.get("PSO_TEST_KAFKA_BROKERS", ""), "PSO_DISPATCH_IDEMPOTENCY_STORE": "memory", "PSO_DISPATCH_RETRY_INITIAL_DELAY_MS": "20",
          "PSO_LOG_LEVEL": "info"})

# an application with a handlers.py, found by pso_django's autodiscovery like any app of a generated service
apps_dir = tempfile.mkdtemp(prefix="pso-django-agent-")
os.makedirs(os.path.join(apps_dir, "interop_app"))
open(os.path.join(apps_dir, "interop_app", "__init__.py"), "w").close()
with open(os.path.join(apps_dir, "interop_app", "handlers.py"), "w", encoding="utf-8") as f:
    f.write('''import json, sys
from pso import canonical
from pso_django.dispatch import handler

def on(payload, ctx):
    env = ctx.envelope
    out = {"type": env.type, "id": env.id, "source": env.source, "correlationId": env.correlation_id, "version": env.version, "verifiedSource": ctx.verified_source,
           "payload": payload, "canonical": canonical.dumps(payload, sort_keys=True)}
    sys.stdout.write("RECEIVED " + json.dumps(out, ensure_ascii=False) + "\\n")
    sys.stdout.flush()

handler("it.user-created")(on)
handler("it.order-placed")(on)
''')
sys.path.insert(0, apps_dir)

import django  # noqa: E402
from django.conf import settings  # noqa: E402

settings.configure(
    INSTALLED_APPS=["pso_django", "interop_app"], USE_TZ=True, SECRET_KEY="interop-agent-not-a-secret",
    DATABASES={"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}},
    PSO_PROJECT_DIR=e.get("CL_PROJECT_DIR", os.path.join(os.path.dirname(__file__), "..")), PSO_CONFIGURE_LOGGING=False,
)
django.setup()

from django.core.management import call_command  # noqa: E402

from pso.errors import PsoError  # noqa: E402

if e["CL_MODE"] == "consume":
    class Ready(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            if record.getMessage() == "worker started":
                print("READY", flush=True)
    log = logging.getLogger("pso.worker")
    log.setLevel(logging.INFO)
    log.addHandler(Ready())

    def stop_on_eof() -> None:
        sys.stdin.read()
        os.kill(os.getpid(), signal.SIGTERM)
    threading.Thread(target=stop_on_eof, daemon=True).start()
    call_command("pso_worker", "--no-relay")  # the service's real worker process
else:
    from pso_django.dispatch import publish  # noqa: E402
    try:
        r = publish(e["CL_TYPE"], json.loads(e["CL_PAYLOAD"]), id=e["CL_ID"], correlation_id=e["CL_CORRELATION"])
        print(f"PUBLISHED {r.provider}", flush=True)
    except PsoError as ex:
        print(f"ERROR {ex.code} {ex}", flush=True)
    os._exit(0)

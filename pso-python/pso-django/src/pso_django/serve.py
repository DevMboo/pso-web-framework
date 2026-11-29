"""The production server of a Django service: ``python -m pso_django.serve config.wsgi:application``.

Gunicorn (never ``runserver``) configured from the PSO environment: the port, inbound TLS and mutual TLS from the PSO certificate files,
worker processes (PSO_WORKERS), a graceful timeout that lets requests in flight finish, no access log of its own (the PSO middleware logs
every request with its correlation id).
"""

from __future__ import annotations

import os
import ssl
import sys
from typing import Any

from gunicorn.app.base import BaseApplication

from pso.settings import load_settings


class _Server(BaseApplication):  # type: ignore[misc]
    def __init__(self, target: str, options: dict[str, Any]) -> None:
        self.target = target
        self.options = options
        super().__init__()

    def load_config(self) -> None:
        for k, v in self.options.items():
            self.cfg.set(k, v)

    def load(self) -> Any:
        module, _, attr = self.target.partition(":")
        mod = __import__(module, fromlist=[attr or "application"])
        return getattr(mod, attr or "application")


def main(argv: list[str] | None = None) -> None:
    args = argv if argv is not None else sys.argv[1:]
    s = load_settings()
    opts: dict[str, Any] = {"bind": f"{s.host}:{s.port}", "workers": int(os.environ.get("PSO_WORKERS", "2")), "graceful_timeout": int(os.environ.get("PSO_SHUTDOWN_GRACE_SECONDS", "20")),
                            "timeout": 60, "accesslog": None, "errorlog": "-", "forwarded_allow_ips": "", "proxy_allow_ips": "",
                            # no runtime control socket: nothing administers the workers from inside the container (and its home is read-only)
                            "control_socket_disable": True}
    if s.tls.enabled:
        opts.update(certfile=s.tls.cert_file, keyfile=s.tls.key_file)
        if s.tls.client_ca_file:
            opts.update(ca_certs=s.tls.client_ca_file, cert_reqs=int(ssl.CERT_REQUIRED if s.tls.require_client_certificate else ssl.CERT_OPTIONAL))
    _Server(args[0] if args else "config.wsgi:application", opts).run()


if __name__ == "__main__":
    main()

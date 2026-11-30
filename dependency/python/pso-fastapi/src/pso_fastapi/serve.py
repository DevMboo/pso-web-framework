"""The production server of a FastAPI service: ``python -m pso_fastapi.serve app.main:app``.

Uvicorn (not the development reloader) configured from the PSO environment: the port, inbound TLS and mutual TLS from the PSO certificate
files, no server header, a graceful shutdown that lets requests in flight finish, the number of worker processes from PSO_WORKERS.
"""

from __future__ import annotations

import os
import ssl
import sys

import uvicorn

from pso.settings import load_settings


def main(argv: list[str] | None = None) -> None:
    args = argv if argv is not None else sys.argv[1:]
    target = args[0] if args else "app.main:app"
    s = load_settings()
    kw: dict[str, object] = {}
    if s.tls.enabled:
        kw.update(ssl_certfile=s.tls.cert_file, ssl_keyfile=s.tls.key_file)
        if s.tls.client_ca_file:
            kw.update(ssl_ca_certs=s.tls.client_ca_file, ssl_cert_reqs=ssl.CERT_REQUIRED if s.tls.require_client_certificate else ssl.CERT_OPTIONAL)
    uvicorn.run(target, host=s.host, port=s.port, workers=int(os.environ.get("PSO_WORKERS", "1")), server_header=False, date_header=True,
                timeout_graceful_shutdown=int(os.environ.get("PSO_SHUTDOWN_GRACE_SECONDS", "20")), access_log=False, proxy_headers=False, **kw)  # type: ignore[arg-type]


if __name__ == "__main__":
    main()

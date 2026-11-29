import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { FiAlertCircle, FiArrowLeft } from "react-icons/fi";
import { PsoApiError, usePsoContext } from "@pso/frontend-react";
import type { Item } from "../models/item.ts";
import { {{domainCamel}}Service } from "../services/{{domain}}.service.ts";

type Load = { status: "loading" } | { status: "ready"; item: Item } | { status: "error"; error: PsoApiError | Error };

/** One record, at `<mount path>/<id>`: a deep link the host can open directly, with back/forward handled by the host's history. */
export default function Detail() {
  const { id = "" } = useParams();
  const { api } = usePsoContext();
  const service = useMemo(() => {{domainCamel}}Service(api), [api]);
  const [state, setState] = useState<Load>({ status: "loading" });
  useEffect(() => {
    const ctl = new AbortController();
    setState({ status: "loading" });
    service.findById(id, ctl.signal).then((item) => setState({ status: "ready", item }), (error: Error) => { if (!ctl.signal.aborted) setState({ status: "error", error }); });
    return () => ctl.abort();
  }, [service, id]);
  return (
    <div className="mx-auto max-w-4xl">
      <Link to=".." relative="path" className="inline-flex items-center gap-2 text-sm text-muted hover:text-fg"><FiArrowLeft aria-hidden="true" /> All {{domain}}</Link>
      {state.status === "loading" ? <p role="status" className="mt-6 text-sm text-muted">Loading…</p> : null}
      {state.status === "error" ? <p role="alert" className="mt-6 flex items-center gap-2 text-sm"><FiAlertCircle className="text-bad" aria-hidden="true" />{state.error instanceof PsoApiError && state.error.status === 404 ? "This record does not exist." : state.error.message}</p> : null}
      {state.status === "ready" ? <><h1 className="mt-4 text-2xl font-semibold">{state.item.name}</h1><p className="mt-1 font-mono text-xs text-muted">id {state.item.id}</p></> : null}
    </div>
  );
}

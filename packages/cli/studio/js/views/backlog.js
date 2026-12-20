import { el, Badge, DataTable, Panel, fmtTime } from "../ui.js";

/**
 * Consumer lag and dead-letter depth, exactly as each service sampled them from its broker (see telemetryOf / backlogOf on the server).
 * A value the broker did not give is "n/a" with the reason; a service that does not sample says why. Never a zero stand-in.
 */
const n = (v) => (v === null || v === undefined ? "n/a" : String(v));

/** One line for the telemetry table: the total lag and the dead-letter depth, or why there are none. */
export function backlogSummary(d) {
  const b = d && d.backlog;
  if (!b) return null;
  if (b.state !== "sampled") return el("span", { class: "muted small", title: b.reason }, b.state === "pending" ? "lag: first sample pending" : "lag: not measured");
  if (!b.consumers.length) return el("span", { class: "muted small" }, "lag: no consumers here");
  const sum = (xs, f) => (xs.every((x) => typeof f(x) === "number") ? xs.reduce((a, x) => a + f(x), 0) : null);
  const lag = sum(b.consumers, (c) => c.lag), dlq = sum(b.deadLetters, (x) => x.depth);
  return el("span", { class: "small" }, `lag ${n(lag)} / DLQ depth ${n(dlq)} `, dlq ? Badge("dead letters waiting", "warn") : null);
}

/** Per service, channel and group: the panel shown on the Observability and Dispatch pages (null when no service has dispatch). */
export function BacklogPanel(tel) {
  const services = (tel && tel.services ? tel.services : []).filter((r) => r.metrics && r.metrics.dispatch);
  if (!services.length) return null;
  const rows = [];
  const notes = [];
  for (const r of services) {
    const b = r.metrics.dispatch.backlog;
    if (!b || b.state !== "sampled") { notes.push(`${r.service}: ${b ? b.reason : "no backlog information"}`); continue; }
    const dl = new Map(b.deadLetters.map((x) => [x.channel, x]));
    for (const c of b.consumers) {
      const d = dl.get(`${c.channel}.dlq`);
      rows.push({ service: r.service, provider: b.provider, channel: c.channel, group: c.group, lag: c.lag, pending: c.pending, dlq: d ? d.depth : null, error: [c.error, d && d.error].filter(Boolean).join(", "), sampledAt: b.sampledAt });
    }
  }
  return Panel({ title: "Dispatch backlog", iconName: "inbox", help: "Read from the broker by each Node service on its own timer (dispatch.observability.backlogInterval). Lag: messages the group has not received yet. Pending: received and not acknowledged (Redis only). DLQ depth: messages held in <channel>.dlq, which PSO never replays by itself." },
    rows.length ? DataTable({
      caption: "Consumer lag and dead-letter depth", rows, pageSize: 20,
      columns: [
        { key: "service", label: "Service", cls: "nowrap" },
        { key: "channel", label: "Channel", mono: true },
        { key: "group", label: "Group", mono: true },
        { key: "lag", label: "Lag", cls: "nowrap", render: (x) => n(x.lag) },
        { key: "pending", label: "Pending", cls: "nowrap", render: (x) => (x.pending === null ? el("span", { class: "muted" }, x.provider === "redis" ? "n/a" : "not reported") : String(x.pending)) },
        { key: "dlq", label: "DLQ depth", cls: "nowrap", render: (x) => (x.dlq ? Badge(String(x.dlq), "warn") : n(x.dlq)) },
        { key: "sampledAt", label: "Sampled", mono: true, render: (x) => fmtTime(x.sampledAt) },
        { key: "error", label: "Why n/a", cls: "wrap-cell", render: (x) => x.error || "" },
      ],
    }) : el("p", { class: "muted" }, "No sampled consumer yet."),
    notes.length ? el("ul", { class: "plain muted small" }, notes.map((t) => el("li", {}, t))) : null);
}

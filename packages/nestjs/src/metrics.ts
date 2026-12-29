/** Process-local counters in the Prometheus text format (`GET /metrics`), with the names every PSO service runtime uses. */
export class Metrics {
  private readonly started = Date.now();
  private readonly service: string;
  private readonly counts = new Map<string, number>();
  private readonly durations = new Map<string, { n: number; sum: number }>();
  constructor(service: string) { this.service = service; }

  /** `route` is the declared path, never the raw one: the number of series is bounded by the code. */
  request(method: string, route: string, status: number, seconds: number): void {
    const at = `method="${/^[A-Z]{1,10}$/.test(method) ? method : "OTHER"}",route="${route.replace(/["\\\n]/g, "_")}"`;
    const key = `${at},status="${status}"`, d = this.durations.get(at) ?? { n: 0, sum: 0 };
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    this.durations.set(at, { n: d.n + 1, sum: d.sum + seconds });
  }
  render(): string {
    const s = `service="${this.service}"`;
    return [
      `pso_process_uptime_seconds{${s}} ${((Date.now() - this.started) / 1000).toFixed(3)}`,
      ...[...this.counts].map(([k, n]) => `pso_http_requests_total{${s},${k}} ${n}`),
      ...[...this.durations].flatMap(([k, d]) => [`pso_http_request_duration_seconds_count{${s},${k}} ${d.n}`, `pso_http_request_duration_seconds_sum{${s},${k}} ${d.sum.toFixed(6)}`]),
    ].join("\n") + "\n";
  }
}

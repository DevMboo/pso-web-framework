//! Process-local metrics in the Prometheus text format (`GET /metrics`), as the other runtimes expose them: counters, and timings as
//! `_count` / `_sum` pairs. Every series carries the `service` label. Nothing is pushed anywhere.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::Mutex;
use std::time::Instant;

type Key = (String, Vec<(String, String)>);

/// The metrics of one service.
#[derive(Debug)]
pub struct Metrics {
    service: String,
    started: Instant,
    series: Mutex<Series>,
}

#[derive(Debug, Default)]
struct Series {
    counters: BTreeMap<Key, f64>,
    timings: BTreeMap<Key, (u64, f64)>,
}

impl Metrics {
    /// Empty metrics for `service`.
    pub fn new(service: &str) -> Metrics {
        Metrics { service: service.to_owned(), started: Instant::now(), series: Mutex::new(Series::default()) }
    }

    /// Adds `value` to the counter `name` with these labels.
    pub fn inc(&self, name: &str, value: f64, labels: &[(&str, &str)]) {
        let key = key(name, labels);
        let mut series = self.lock();
        *series.counters.entry(key).or_insert(0.0) += value;
    }

    /// Records one timing of `seconds` under `name` with these labels.
    pub fn observe(&self, name: &str, seconds: f64, labels: &[(&str, &str)]) {
        let key = key(name, labels);
        let mut series = self.lock();
        let entry = series.timings.entry(key).or_insert((0, 0.0));
        entry.0 += 1;
        entry.1 += seconds;
    }

    /// The text exposition, with `extra` gauges (name, value) appended.
    pub fn render(&self, extra: &[(&str, f64)]) -> String {
        let mut out = String::new();
        let service = [("service".to_owned(), self.service.clone())];
        let _ = writeln!(out, "pso_process_uptime_seconds{} {:.3}", labels(&service, &[]), self.started.elapsed().as_secs_f64());
        let series = self.lock();
        for ((name, ls), value) in &series.counters {
            let _ = writeln!(out, "{name}{} {}", labels(&service, ls), number(*value));
        }
        for ((name, ls), (count, sum)) in &series.timings {
            let _ = writeln!(out, "{name}_count{} {count}", labels(&service, ls));
            let _ = writeln!(out, "{name}_sum{} {sum:.6}", labels(&service, ls));
        }
        drop(series);
        for (name, value) in extra {
            let _ = writeln!(out, "{name}{} {}", labels(&service, &[]), number(*value));
        }
        out
    }

    /// The series, even when another thread panicked while holding them (they are plain numbers, never left half-written).
    fn lock(&self) -> std::sync::MutexGuard<'_, Series> {
        self.series.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

fn key(name: &str, labels: &[(&str, &str)]) -> Key {
    let mut ls: Vec<(String, String)> = labels.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    ls.sort();
    (name.to_owned(), ls)
}

fn labels(first: &[(String, String)], rest: &[(String, String)]) -> String {
    let parts: Vec<String> = first.iter().chain(rest).map(|(k, v)| format!("{k}=\"{}\"", escape(v))).collect();
    format!("{{{}}}", parts.join(","))
}

/// A label value with backslash, quote and newline escaped, as the exposition format requires.
fn escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n")
}

/// Whole numbers without a fraction (`3`, not `3.0`), the way the other runtimes print counters.
fn number(value: f64) -> String {
    format!("{value}")
}

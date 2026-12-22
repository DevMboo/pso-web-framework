//! Trace and log export over OTLP/HTTP (`OTEL_*`, `PSO_OTEL_*`): the variables every PSO runtime reads, with the same rules.
//!
//! Without `OTEL_EXPORTER_OTLP_ENDPOINT` nothing is sent anywhere and no collector is needed (spans still carry their ids). With it,
//! spans go to `<endpoint>/v1/traces` (unless `PSO_OTEL_TRACES=false`) and, with `PSO_OTEL_LOGS=true`, log lines to `<endpoint>/v1/logs`.

use std::path::PathBuf;

use super::{Reader, Secret, truncate};
use crate::url::Url;

/// The OTLP encoding (`OTEL_EXPORTER_OTLP_PROTOCOL`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OtlpProtocol {
    /// `http/protobuf`, the default of the OpenTelemetry specification.
    #[default]
    Protobuf,
    /// `http/json`.
    Json,
}

impl OtlpProtocol {
    /// The configuration value.
    pub fn name(self) -> &'static str {
        match self {
            OtlpProtocol::Protobuf => "http/protobuf",
            OtlpProtocol::Json => "http/json",
        }
    }
}

/// What the service exports, and where.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TelemetrySettings {
    /// The collector's base URL (`OTEL_EXPORTER_OTLP_ENDPOINT`, without a trailing `/`); `None`: nothing is exported.
    pub endpoint: Option<String>,
    /// The encoding.
    pub protocol: OtlpProtocol,
    /// Headers sent to the collector (`OTEL_EXPORTER_OTLP_HEADERS`: credentials, never logged).
    pub headers: Vec<(String, Secret)>,
    /// The authority of an `https` collector (`OTEL_EXPORTER_OTLP_CERTIFICATE`; default: the system's).
    pub ca_file: Option<PathBuf>,
    /// The resource `service.name` (`OTEL_SERVICE_NAME`, default the PSO service name).
    pub service_name: String,
    /// Whether spans are exported (`PSO_OTEL_TRACES`, default true).
    pub traces: bool,
    /// Whether log lines are exported too (`PSO_OTEL_LOGS=true`).
    pub logs: bool,
}

impl TelemetrySettings {
    /// Whether spans are sent to a collector.
    pub fn exports_traces(&self) -> bool {
        self.endpoint.is_some() && self.traces
    }

    /// Whether log lines are sent to a collector.
    pub fn exports_logs(&self) -> bool {
        self.endpoint.is_some() && self.logs
    }
}

pub(super) fn read(r: &Reader<'_>, service: &str, production: bool, p: &mut Vec<String>) -> TelemetrySettings {
    let endpoint = r.get("OTEL_EXPORTER_OTLP_ENDPOINT").and_then(|raw| match endpoint_problem(raw, production) {
        Ok(()) => Some(raw.trim_end_matches('/').to_owned()),
        Err(why) => {
            p.push(format!("OTEL_EXPORTER_OTLP_ENDPOINT {why}"));
            None
        }
    });
    let protocol = match r.get("OTEL_EXPORTER_OTLP_PROTOCOL").map(str::trim) {
        None | Some("http/protobuf") => OtlpProtocol::Protobuf,
        Some("http/json") => OtlpProtocol::Json,
        Some(other) => {
            p.push(format!(
                "OTEL_EXPORTER_OTLP_PROTOCOL must be \"http/protobuf\" or \"http/json\" (gRPC is not supported), not \"{}\"",
                truncate(other, 20)
            ));
            OtlpProtocol::Protobuf
        }
    };
    let mut headers = Vec::new();
    for part in r.get("OTEL_EXPORTER_OTLP_HEADERS").unwrap_or_default().split(',').map(str::trim).filter(|s| !s.is_empty()) {
        match part.split_once('=') {
            Some((name, value)) if !name.trim().is_empty() && name.trim().bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') => {
                let value = percent_decode(value.trim());
                if value.bytes().any(|b| b < b' ' || b == 0x7f) {
                    p.push("OTEL_EXPORTER_OTLP_HEADERS: a header value holds a control character".to_owned());
                    break;
                }
                headers.push((name.trim().to_owned(), Secret::new(value)));
            }
            _ => {
                p.push("OTEL_EXPORTER_OTLP_HEADERS must look like name=value,name2=value2".to_owned());
                break;
            }
        }
    }
    TelemetrySettings {
        endpoint,
        protocol,
        headers,
        ca_file: r.get("OTEL_EXPORTER_OTLP_CERTIFICATE").map(PathBuf::from),
        service_name: r.get("OTEL_SERVICE_NAME").unwrap_or(service).to_owned(),
        traces: r.get("PSO_OTEL_TRACES").is_none_or(|v| !v.trim().eq_ignore_ascii_case("false")),
        logs: r.strict_flag("PSO_OTEL_LOGS", false, p),
    }
}

/// An `http(s)` URL without credentials; in production a remote collector must use `https`.
fn endpoint_problem(raw: &str, production: bool) -> Result<(), &'static str> {
    let url = Url::parse(raw).map_err(|_| "must be an http:// or https:// URL")?;
    if url.has_credentials {
        return Err("must not contain credentials; use OTEL_EXPORTER_OTLP_HEADERS");
    }
    if url.path_and_query.contains('?') {
        return Err("must not have a query");
    }
    if production && url.scheme == "http" && !url.is_loopback() {
        return Err("must use https:// in production (a remote collector)");
    }
    Ok(())
}

/// `OTEL_EXPORTER_OTLP_HEADERS` values are percent-encoded (W3C Baggage form); an invalid escape is kept as it is.
fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| char::from(b).to_digit(16).and_then(|d| u8::try_from(d).ok());
        if bytes[i] == b'%'
            && let (Some(h), Some(l)) = (bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex))
        {
            out.push(h * 16 + l);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

//! PSO for Rust services: one dependency, and one call to start.
//!
//! ```no_run
//! use std::sync::Arc;
//! use pso::http::{Access, Request, Response, Router};
//!
//! struct State;
//!
//! fn main() -> std::process::ExitCode {
//!     pso::Service::new("billing").migrations("migrations").run(|_context| {
//!         let routes = Router::new().get("/ping", Access::public(), |_: Arc<State>, _: Request| async {
//!             Ok(Response::ok(&pso::json::object! { "pong" => true }))
//!         });
//!         (State, routes)
//!     })
//! }
//! ```
//!
//! [`Service::run`] reads the PSO environment (`PSO_*`), opens the PostgreSQL pool and applies the migrations, sets up bearer token
//! validation, prepares the client of the services it calls (`PSO_UPSTREAM_<NAME>`, [`Context::services`]), starts PSO Dispatch when `PSO_DISPATCH_ENABLED=true` (the events of `dispatch/*.events.json`, the consumers the service
//! registered and, with `PSO_DISPATCH_OUTBOX_ENABLED=true`, the outbox relay), exports spans (and, opt-in, log lines) over OTLP when
//! `OTEL_EXPORTER_OTLP_ENDPOINT` is set ([`pso_otel`]), and serves until Ctrl+C or SIGTERM; at shutdown the spans still queued are
//! sent within 5 seconds. A configuration or start-up problem ends the process with a clear message and exit code 1, before any
//! request is accepted.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

pub use pso_client as client;
pub use pso_core as core;
pub use pso_data as data;
pub use pso_dispatch as dispatch;
pub use pso_http as http;
pub use pso_json as json;
pub use pso_macros::{Json, routes};
pub use pso_otel as otel;
pub use pso_security as security;

pub use pso_client::{Caller, ServiceClient, UpstreamError, UpstreamKind};
pub use pso_core::{Decimal, FieldProblem, Problem, Settings, Timestamp, Uuid};
pub use pso_data::{DataError, Pool};
pub use pso_dispatch::{ConsumeContext, Dispatch, DispatchError, DispatchSettings, HandlerError, HandlerOptions, PublishOptions};
pub use pso_http::{Access, HandlerResult, Request, Response, Router};

use pso_core::log::Logger;
use pso_dispatch::events::EventRegistry;
use pso_dispatch::outbox::{OutboxRelay, RelaySettings};
use pso_http::access::{Authenticator, BoxFuture};
use pso_http::app::{App, MetricsSource, ReadinessCheck};
use pso_http::server::ServerOptions;
use pso_otel::Telemetry;

/// What the service's own code receives at start: the settings, the database pool, the logger, the service client and Dispatch.
#[derive(Clone)]
pub struct Context {
    /// The configuration.
    pub settings: Arc<Settings>,
    /// The PostgreSQL pool (`PSO_DB_*`).
    pub db: Pool,
    /// The structured logger.
    pub logger: Arc<Logger>,
    /// The client of the services this one calls (`PSO_UPSTREAM_<NAME>`): keep it in the state and call them by name, for example
    /// `services.get("inventory", "/products/1").caller(&req).send().await?`.
    pub services: ServiceClient,
    /// PSO Dispatch, when `PSO_DISPATCH_ENABLED=true`: register handlers on it here, publish with it (or store events in the
    /// outbox with [`Dispatch::store`]) from the handlers of the routes.
    pub dispatch: Option<Dispatch>,
}

impl std::fmt::Debug for Context {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Context").field("service", &self.settings.service).finish_non_exhaustive()
    }
}

/// Why a service could not start (the message is printed, and the process ends with code 1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StartError(pub String);

impl std::fmt::Display for StartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StartError {}

/// A PSO service: how it starts.
pub struct Service {
    name: String,
    migrations: Option<PathBuf>,
    events: PathBuf,
    dispatch_settings: Option<DispatchSettings>,
    consumers: Option<Consumers>,
    settings: Option<Arc<Settings>>,
    authenticator: Option<Arc<dyn Authenticator>>,
    logger: Option<Arc<Logger>>,
}

impl std::fmt::Debug for Service {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Service").field("name", &self.name).field("migrations", &self.migrations).finish_non_exhaustive()
    }
}

impl Service {
    /// A service; `name` is the default of `PSO_SERVICE_NAME`.
    pub fn new(name: &str) -> Service {
        Service {
            name: name.to_owned(),
            migrations: None,
            events: PathBuf::from("dispatch"),
            dispatch_settings: None,
            consumers: None,
            settings: None,
            authenticator: None,
            logger: None,
        }
    }

    /// The folder of the SQL migrations applied at start (`V<n>__<name>.sql`).
    #[must_use]
    pub fn migrations(mut self, dir: impl Into<PathBuf>) -> Service {
        self.migrations = Some(dir.into());
        self
    }

    /// The folder of the event declarations (`*.events.json`; default `dispatch`).
    #[must_use]
    pub fn events(mut self, dir: impl Into<PathBuf>) -> Service {
        self.events = dir.into();
        self
    }

    /// Registers the service's Dispatch consumers, when Dispatch is enabled: `register` calls [`Dispatch::handle`] for each one. A
    /// consumer of an event `dispatch/*.events.json` does not declare stops the start.
    #[must_use]
    pub fn consumers(mut self, register: fn(&Dispatch, &Context) -> Result<(), DispatchError>) -> Service {
        self.consumers = Some(register);
        self
    }

    /// Dispatch settings to use instead of the environment (tests).
    #[must_use]
    pub fn dispatch_settings(mut self, settings: DispatchSettings) -> Service {
        self.dispatch_settings = Some(settings);
        self
    }

    /// Settings to use instead of the environment (tests).
    #[must_use]
    pub fn settings(mut self, settings: Settings) -> Service {
        self.settings = Some(Arc::new(settings));
        self
    }

    /// Token validation to use instead of the configured JWKS endpoint (tests: `pso_testing::TestIssuer`).
    #[must_use]
    pub fn authenticator(mut self, authenticator: Arc<dyn Authenticator>) -> Service {
        self.authenticator = Some(authenticator);
        self
    }

    /// The logger (default: standard output with `PSO_LOG_LEVEL` and `PSO_LOG_FORMAT`).
    #[must_use]
    pub fn logger(mut self, logger: Arc<Logger>) -> Service {
        self.logger = Some(logger);
        self
    }

    /// Prepares everything a request needs: settings, pool, migrations, token validation and the routes `build` returns. Dispatch
    /// is created but not started: [`Service::run`] starts its consumers and the outbox relay.
    ///
    /// # Errors
    /// A [`StartError`] that says what to fix.
    pub async fn build<S, F>(self, build: F) -> Result<App<S>, StartError>
    where
        S: Send + Sync + 'static,
        F: FnOnce(Context) -> (S, Router<S>),
    {
        self.assemble(build).await.map(|started| started.app)
    }

    async fn assemble<S, F>(self, build: F) -> Result<Assembled<S>, StartError>
    where
        S: Send + Sync + 'static,
        F: FnOnce(Context) -> (S, Router<S>),
    {
        let settings = match self.settings {
            Some(settings) => settings,
            None => Arc::new(Settings::from_env(Some(&self.name)).map_err(|e| StartError(e.to_string()))?),
        };
        let logger = self.logger.unwrap_or_else(|| Arc::new(Logger::stdout(&settings.service, settings.log_level, settings.log_format)));
        let telemetry = Telemetry::start(&settings.telemetry, &logger)
            .map_err(|e| StartError(format!("the OTLP export settings cannot be used: {e}")))?;
        let tracer = telemetry.tracer();
        let db = Pool::from_settings(&settings).map_err(|e| StartError(format!("the database settings cannot be used: {e}")))?;
        if let Some(dir) = &self.migrations {
            let migrations = pso_data::migrate::load_dir(dir).map_err(|e| StartError(e.to_string()))?;
            let mut connection = db.get().await.map_err(|e| StartError(format!("the migrations cannot run: {e}")))?;
            let applied = pso_data::migrate::migrate(&mut connection, &migrations).await.map_err(|e| StartError(e.to_string()))?;
            if !applied.is_empty() {
                let versions: Vec<pso_json::Value> = applied.iter().map(|v| pso_json::Value::from(*v)).collect();
                logger.info("pso.data", "migrations applied", &[("versions", pso_json::Value::Array(versions))]);
            }
        }
        let authenticator = match self.authenticator {
            Some(authenticator) => authenticator,
            None => pso_security::authenticator(&settings, Some(Arc::clone(&logger))).map_err(StartError)?,
        };
        let dispatch_settings = match self.dispatch_settings {
            Some(s) => s,
            None => DispatchSettings::from_env(&process_env(), &settings.service, settings.production())
                .map_err(|p| StartError(format!("the Dispatch settings are not valid:\n  - {}", p.join("\n  - "))))?,
        };
        let dispatch = if dispatch_settings.enabled {
            Some(open_dispatch(&settings.service, dispatch_settings, &self.events, &logger)?)
        } else {
            None
        };
        if let Some(d) = &dispatch {
            d.set_tracer(tracer.clone());
        }
        let services = ServiceClient::new(&settings, Arc::clone(&logger))
            .map_err(|e| StartError(format!("the settings of the services this one calls cannot be used: {e}")))?
            .with_tracer(tracer.clone());
        let context =
            Context { settings: Arc::clone(&settings), db: db.clone(), logger: Arc::clone(&logger), services, dispatch: dispatch.clone() };
        if let (Some(d), Some(register)) = (&dispatch, self.consumers) {
            register(d, &context).map_err(|e| StartError(format!("a Dispatch consumer cannot be registered: {e}")))?;
        }
        let (state, routes) = build(context);
        let mut app = App::builder(Arc::new(state), settings).routes(routes).authenticator(authenticator).logger(logger).tracer(tracer);
        let mut relay = None;
        if let Some(d) = &dispatch {
            app = app.check("dispatch", Arc::new(DispatchCheck(d.clone()))).metrics_source(Arc::new(DispatchSeries(d.clone())));
            if d.settings().outbox_enabled {
                relay = Some(OutboxRelay::new(d.clone(), db.clone(), RelaySettings::of(d.settings())));
            }
        }
        let app = app
            .check("database", Arc::new(db))
            .build()
            .map_err(|problems| StartError(format!("the routes are not valid:\n  - {}", problems.join("\n  - "))))?;
        Ok(Assembled { app, dispatch, relay, telemetry })
    }

    /// Starts the service and serves until Ctrl+C or SIGTERM; returns the exit code of the process.
    pub fn run<S, F>(self, build: F) -> ExitCode
    where
        S: Send + Sync + 'static,
        F: FnOnce(Context) -> (S, Router<S>),
    {
        let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
            Ok(runtime) => runtime,
            Err(e) => return fail(&format!("the async runtime cannot start: {e}")),
        };
        runtime.block_on(async move {
            let Assembled { app, dispatch, relay, telemetry } = match self.assemble(build).await {
                Ok(assembled) => assembled,
                Err(e) => return fail(&e.0),
            };
            if let Some(d) = &dispatch
                && let Err(e) = d.start(true).await
            {
                return fail(&format!("PSO Dispatch cannot start: {e}"));
            }
            if let Some(relay) = &relay {
                relay.start();
            }
            let served = pso_http::server::run(app, ServerOptions::default()).await;
            if let Some(relay) = &relay {
                relay.stop().await;
            }
            if let Some(d) = &dispatch {
                d.stop().await;
            }
            telemetry.shutdown().await;
            match served {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => fail(&e),
            }
        })
    }
}

/// The options of an event published while handling `request`: its correlation id, and its span as the parent of the producer span,
/// so the consumers' spans join the request's trace. Change the other fields as needed (`..pso::publish_options(&req)`).
pub fn publish_options(request: &Request) -> PublishOptions {
    PublishOptions::traced(request.correlation_id(), request.traceparent(), request.trace_state())
}

/// How a service registers its Dispatch consumers.
type Consumers = fn(&Dispatch, &Context) -> Result<(), DispatchError>;

/// A service ready to serve, with what runs beside it.
struct Assembled<S> {
    app: App<S>,
    dispatch: Option<Dispatch>,
    relay: Option<OutboxRelay>,
    telemetry: Telemetry,
}

/// The process environment with the mounted secret files (`PSO_SECRET_FILES`), as the settings read it.
fn process_env() -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    // the problems of the secret files were already reported by the settings
    for (name, value) in pso_core::config::read_secret_files(&env.clone(), Path::new(pso_core::config::SECRETS_DIR), &mut Vec::new()) {
        if env.get(&name).is_none_or(String::is_empty) {
            env.insert(name, value);
        }
    }
    env
}

fn open_dispatch(service: &str, settings: DispatchSettings, events: &Path, logger: &Arc<Logger>) -> Result<Dispatch, StartError> {
    let registry = EventRegistry::from_dir(events).map_err(|e| StartError(e.to_string()))?;
    if registry.all().next().is_none() {
        logger.warn(
            "pso.dispatch",
            "PSO_DISPATCH_ENABLED=true but no event is declared",
            &[("folder", pso_json::Value::from(events.display().to_string()))],
        );
    }
    Dispatch::from_settings(service, settings, registry, Arc::clone(logger)).map_err(|e| StartError(e.to_string()))
}

/// `/health/ready`: whether the broker answers.
struct DispatchCheck(Dispatch);

impl ReadinessCheck for DispatchCheck {
    fn check(&self) -> BoxFuture<'_, (bool, String)> {
        Box::pin(async move {
            let health = self.0.health().await;
            (health.up, health.detail)
        })
    }
}

/// The Dispatch series of `/metrics`.
struct DispatchSeries(Dispatch);

impl MetricsSource for DispatchSeries {
    fn render(&self) -> String {
        self.0.prometheus()
    }
}

#[allow(clippy::print_stderr, reason = "the start-up failure of a process, before the logger exists")]
fn fail(message: &str) -> ExitCode {
    eprintln!("PSO: the service cannot start: {message}");
    ExitCode::FAILURE
}

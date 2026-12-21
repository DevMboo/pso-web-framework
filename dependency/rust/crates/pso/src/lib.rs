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
//! validation, and serves until Ctrl+C or SIGTERM. A configuration or start-up problem ends the process with a clear message and exit
//! code 1, before any request is accepted.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

pub use pso_core as core;
pub use pso_data as data;
pub use pso_http as http;
pub use pso_json as json;
pub use pso_macros::{Json, routes};
pub use pso_security as security;

pub use pso_core::{Decimal, FieldProblem, Problem, Settings, Timestamp, Uuid};
pub use pso_data::{DataError, Pool};
pub use pso_http::{Access, HandlerResult, Request, Response, Router};

use pso_core::log::Logger;
use pso_http::access::Authenticator;
use pso_http::app::App;
use pso_http::server::ServerOptions;

/// What the service's own code receives at start: the settings, the database pool and the logger.
#[derive(Clone)]
pub struct Context {
    /// The configuration.
    pub settings: Arc<Settings>,
    /// The PostgreSQL pool (`PSO_DB_*`).
    pub db: Pool,
    /// The structured logger.
    pub logger: Arc<Logger>,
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
        Service { name: name.to_owned(), migrations: None, settings: None, authenticator: None, logger: None }
    }

    /// The folder of the SQL migrations applied at start (`V<n>__<name>.sql`).
    #[must_use]
    pub fn migrations(mut self, dir: impl Into<PathBuf>) -> Service {
        self.migrations = Some(dir.into());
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

    /// Prepares everything a request needs: settings, pool, migrations, token validation and the routes `build` returns.
    ///
    /// # Errors
    /// A [`StartError`] that says what to fix.
    pub async fn build<S, F>(self, build: F) -> Result<App<S>, StartError>
    where
        S: Send + Sync + 'static,
        F: FnOnce(Context) -> (S, Router<S>),
    {
        let settings = match self.settings {
            Some(settings) => settings,
            None => Arc::new(Settings::from_env(Some(&self.name)).map_err(|e| StartError(e.to_string()))?),
        };
        let logger = self.logger.unwrap_or_else(|| Arc::new(Logger::stdout(&settings.service, settings.log_level, settings.log_format)));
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
        let context = Context { settings: Arc::clone(&settings), db: db.clone(), logger: Arc::clone(&logger) };
        let (state, routes) = build(context);
        App::builder(Arc::new(state), settings)
            .routes(routes)
            .authenticator(authenticator)
            .logger(logger)
            .check("database", Arc::new(db))
            .build()
            .map_err(|problems| StartError(format!("the routes are not valid:\n  - {}", problems.join("\n  - "))))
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
            let app = match self.build(build).await {
                Ok(app) => app,
                Err(e) => return fail(&e.0),
            };
            match pso_http::server::run(app, ServerOptions::default()).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => fail(&e),
            }
        })
    }
}

#[allow(clippy::print_stderr, reason = "the start-up failure of a process, before the logger exists")]
fn fail(message: &str) -> ExitCode {
    eprintln!("PSO: the service cannot start: {message}");
    ExitCode::FAILURE
}

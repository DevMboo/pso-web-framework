//! The opt-in checks of a bearer token that already passed local validation (signature, issuer, audience, expiry, subject), in this
//! order: the revocation list, then RFC 7662 introspection.
//!
//! A refused token gets the ordinary invalid-token `401`: the caller never learns why. The reason (`revoked`, `inactive`,
//! `introspection_unavailable`) goes to the log only, never with the token.
//!
//! The revocation file is re-read when its modification time or size changes, checked at most every
//! `PSO_JWT_REVOCATION_RELOAD_SECONDS`; an invalid or unreadable replacement is ignored (logged once per version of the file) and the
//! last good list keeps applying. A missing or invalid file at start-up stops the start.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Instant, SystemTime};

use pso_client::{Introspector, Refusal};
use pso_core::config::{JwtSettings, RevocationSettings};
use pso_core::log::Logger;
use pso_core::revocation::{FileProblem, RevocationList};
use pso_json::Value;

const LOGGER: &str = "pso.security";

/// A monotonic clock in seconds (tests use their own).
pub type Monotonic = Box<dyn Fn() -> f64 + Send + Sync>;

/// What identifies a version of the file: its modification time and size.
type Signature = Option<(SystemTime, u64)>;

struct WatchState {
    list: Arc<RevocationList>,
    signature: Signature,
    checked: f64,
    warned: Option<Signature>,
}

/// The revocation list of a file, reloaded when the file changes. Never fails open and never clears a good list.
pub struct RevocationWatcher {
    path: PathBuf,
    reload_seconds: f64,
    clock: Monotonic,
    logger: Option<Arc<Logger>>,
    state: Mutex<WatchState>,
}

impl std::fmt::Debug for RevocationWatcher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RevocationWatcher").field("path", &self.path).finish_non_exhaustive()
    }
}

fn signature(path: &Path) -> Signature {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

impl RevocationWatcher {
    /// The watcher of the configured file, read now.
    ///
    /// # Errors
    /// A message when the file is missing or not a valid revocation list.
    pub fn new(settings: &RevocationSettings, logger: Option<Arc<Logger>>) -> Result<RevocationWatcher, String> {
        let start = Instant::now();
        RevocationWatcher::with_clock(settings, logger, Box::new(move || start.elapsed().as_secs_f64()))
    }

    /// The same on another monotonic clock, in seconds (tests).
    ///
    /// # Errors
    /// A message when the file is missing or not a valid revocation list.
    pub fn with_clock(settings: &RevocationSettings, logger: Option<Arc<Logger>>, clock: Monotonic) -> Result<RevocationWatcher, String> {
        let path = settings.file.clone();
        let signature = signature(&path);
        let list = RevocationList::read_file(&path).map_err(|p| format!("PSO_JWT_REVOCATION_FILE: {} {p}", path.display()))?;
        let checked = clock();
        Ok(RevocationWatcher {
            path,
            reload_seconds: f64::from(settings.reload_seconds),
            clock,
            logger,
            state: Mutex::new(WatchState { list: Arc::new(list), signature, checked, warned: None }),
        })
    }

    /// The list in force, after a reload when the file changed and the reload interval has passed.
    pub fn current(&self) -> Arc<RevocationList> {
        let now = (self.clock)();
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if now - state.checked >= self.reload_seconds {
            state.checked = now;
            let fresh = signature(&self.path);
            if fresh != state.signature {
                self.reload(&mut state, fresh);
            }
        }
        Arc::clone(&state.list)
    }

    fn reload(&self, state: &mut WatchState, fresh: Signature) {
        match RevocationList::read_file(&self.path) {
            Ok(list) => {
                if let Some(logger) = &self.logger {
                    let count = |n: usize| Value::from(i64::try_from(n).unwrap_or(i64::MAX));
                    logger.info(
                        LOGGER,
                        "the revocation list was reloaded",
                        &[
                            ("file", Value::from(self.path.display().to_string())),
                            ("jti", count(list.jti_count())),
                            ("subjects", count(list.subject_count())),
                        ],
                    );
                }
                *state = WatchState { list: Arc::new(list), signature: fresh, checked: state.checked, warned: None };
            }
            Err(problem) => {
                if state.warned != Some(fresh) {
                    state.warned = Some(fresh);
                    if let Some(logger) = &self.logger {
                        let why = match problem {
                            FileProblem::Unreadable(kind) => kind,
                            FileProblem::Invalid(e) => e.to_string(),
                        };
                        logger.warn(
                            LOGGER,
                            "the revocation list could not be reloaded; the last good list keeps applying",
                            &[("file", Value::from(self.path.display().to_string())), ("error", Value::from(why))],
                        );
                    }
                }
            }
        }
    }
}

/// The configured checks, in order. Empty when neither is configured.
#[derive(Debug, Default)]
pub struct TokenChecks {
    revocation: Option<RevocationWatcher>,
    introspection: Option<Introspector>,
    logger: Option<Arc<Logger>>,
}

impl TokenChecks {
    /// The checks of the configuration; the revocation file and the endpoint's authority are read now.
    ///
    /// # Errors
    /// A message when the revocation file or the endpoint's authority cannot be used.
    pub fn from_settings(settings: &JwtSettings, logger: Option<Arc<Logger>>) -> Result<TokenChecks, String> {
        let revocation = settings.revocation.as_ref().map(|r| RevocationWatcher::new(r, logger.clone())).transpose()?;
        let introspection = settings.introspection.as_ref().map(|i| Introspector::new(i, logger.clone())).transpose()?;
        Ok(TokenChecks { revocation, introspection, logger })
    }

    /// Checks built from their parts (tests).
    pub fn new(revocation: Option<RevocationWatcher>, introspection: Option<Introspector>, logger: Option<Arc<Logger>>) -> TokenChecks {
        TokenChecks { revocation, introspection, logger }
    }

    /// Whether any check is configured.
    pub fn enabled(&self) -> bool {
        self.revocation.is_some() || self.introspection.is_some()
    }

    /// Checks a locally validated token. The reason of a refusal is logged here, without the token.
    ///
    /// # Errors
    /// The reason: `revoked`, `inactive` or `introspection_unavailable`.
    pub async fn check(&self, token: &str, claims: &Value) -> Result<(), &'static str> {
        let outcome = self.verdict(token, claims).await;
        if let (Err(reason), Some(logger)) = (outcome, &self.logger) {
            logger.info(LOGGER, "bearer token refused", &[("reason", Value::from(reason))]);
        }
        outcome
    }

    async fn verdict(&self, token: &str, claims: &Value) -> Result<(), &'static str> {
        if let Some(revocation) = &self.revocation
            && revocation.current().revoked(claims)
        {
            return Err("revoked");
        }
        if let Some(introspection) = &self.introspection {
            introspection.check(token, claims).await.map_err(Refusal::reason)?;
        }
        Ok(())
    }
}

//! The mutation fuzzer: seeds, mutations, outcome feedback, panic capture, a time limit per input, shrinking and a reproducible report.

use std::cell::Cell;
use std::collections::BTreeSet;
use std::fmt::{self, Write as _};
use std::panic::{self, AssertUnwindSafe};
use std::sync::Once;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// A parser under test.
#[derive(Clone)]
pub struct Target {
    /// The name in reports and in `regressions/<name>/`.
    pub name: &'static str,
    /// The inputs the run starts from: valid inputs, and the known hostile ones.
    pub seeds: Vec<Vec<u8>>,
    /// Tokens the parser gives a meaning to (`Transfer-Encoding`, `\r\n`, `"alg"`); mutations insert them.
    pub dictionary: &'static [&'static [u8]],
    /// Runs the parser on one input: the outcome label, or the property that was broken.
    pub check: fn(&[u8]) -> Result<String, String>,
    /// The longest input the mutations build.
    pub max_len: usize,
}

impl fmt::Debug for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Target").field("name", &self.name).field("seeds", &self.seeds.len()).finish_non_exhaustive()
    }
}

/// How long a run lasts and what makes it reproducible.
#[derive(Clone, Copy, Debug)]
pub struct Options {
    /// Mutated inputs to run (the seeds and regressions come on top).
    pub iterations: u64,
    /// When set, the run lasts this long instead, whatever `iterations` says.
    pub duration: Option<Duration>,
    /// The seed of the random choices: the same seed and the same code give the same run.
    pub seed: u64,
    /// One input that takes longer than this is a failure (a parser must not be made slow by its input).
    pub slow_input: Duration,
}

/// The seed when none is given: the run of every `cargo test` is the same one.
pub const DEFAULT_SEED: u64 = 0x5053_4F46_555A_5A31;

impl Default for Options {
    fn default() -> Options {
        Options { iterations: 20_000, duration: None, seed: DEFAULT_SEED, slow_input: Duration::from_secs(2) }
    }
}

impl Options {
    /// The options from the environment: `PSO_FUZZ_ITERATIONS`, `PSO_FUZZ_SECONDS` (a time budget per target, for CI) and
    /// `PSO_FUZZ_SEED` (a number, `0x` hexadecimal, or `random`). Unset or unreadable values keep the defaults.
    pub fn from_env() -> Options {
        let mut options = Options::default();
        let var = |name: &str| std::env::var(name).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
        if let Some(n) = var("PSO_FUZZ_ITERATIONS").and_then(|v| v.parse().ok()) {
            options.iterations = n;
        }
        if let Some(s) = var("PSO_FUZZ_SECONDS").and_then(|v| v.parse().ok()) {
            options.duration = Some(Duration::from_secs(s));
        }
        if let Some(seed) = var("PSO_FUZZ_SEED") {
            options.seed = if seed == "random" {
                SystemTime::now().duration_since(UNIX_EPOCH).map_or(DEFAULT_SEED, |d| {
                    let nanos = d.as_nanos();
                    u64::try_from(nanos & u128::from(u64::MAX)).unwrap_or(DEFAULT_SEED)
                })
            } else if let Some(hex) = seed.strip_prefix("0x") {
                u64::from_str_radix(hex, 16).unwrap_or(DEFAULT_SEED)
            } else {
                seed.parse().unwrap_or(DEFAULT_SEED)
            };
        }
        options
    }
}

/// What a run did.
#[derive(Clone, Copy, Debug)]
pub struct Report {
    /// Inputs run, seeds and regressions included.
    pub executions: u64,
    /// Inputs kept because they produced an outcome not seen before.
    pub corpus: usize,
    /// Distinct outcomes seen.
    pub outcomes: usize,
    /// The seed of the run.
    pub seed: u64,
}

/// A broken property, with the smallest input found that breaks it.
#[derive(Clone, Debug)]
pub struct Failure {
    /// The target.
    pub target: &'static str,
    /// The seed of the run.
    pub seed: u64,
    /// The execution that failed (seeds and regressions count first).
    pub execution: u64,
    /// What broke: `panic: ...`, `slow: ...` or the property the target checks.
    pub reason: String,
    /// The input, shrunk.
    pub input: Vec<u8>,
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "pso-fuzz {}: {}", self.target, self.reason)?;
        writeln!(f, "  input ({} bytes, shrunk): \"{}\"", self.input.len(), escape(&self.input, 800))?;
        write!(
            f,
            "  reproduce: PSO_FUZZ_SEED={:#x} (failed at execution {}); keep it as crates/pso-fuzz/regressions/{}/<name>.bin once fixed",
            self.seed, self.execution, self.target
        )
    }
}

impl std::error::Error for Failure {}

/// Runs `target`: the regressions, the seeds, then mutated inputs until the budget of `options` is spent.
///
/// # Errors
/// The first [`Failure`]: a panic, an input slower than `options.slow_input`, or a property the target reports as broken.
pub fn run(target: &Target, options: &Options, regressions: &[Vec<u8>]) -> Result<Report, Failure> {
    install_quiet_hook();
    let mut rng = Rng(options.seed ^ fnv(target.name.as_bytes()));
    let mut corpus: Vec<Vec<u8>> = Vec::new();
    let mut outcomes: BTreeSet<String> = BTreeSet::new();
    let mut executions = 0_u64;
    for input in regressions.iter().chain(&target.seeds) {
        executions += 1;
        match execute(target.check, input, options.slow_input) {
            Ok(label) => {
                outcomes.insert(label);
                corpus.push(input.clone());
            }
            Err(reason) => return Err(failure(target, options, executions, input.clone(), &reason)),
        }
    }
    if corpus.is_empty() {
        corpus.push(Vec::new());
    }
    let started = Instant::now();
    let mut mutated = 0_u64;
    loop {
        let done = match options.duration {
            Some(budget) => started.elapsed() >= budget,
            None => mutated >= options.iterations,
        };
        if done {
            break;
        }
        let mut input = corpus[rng.below(corpus.len())].clone();
        mutate(&mut rng, &mut input, target, &corpus);
        mutated += 1;
        executions += 1;
        match execute(target.check, &input, options.slow_input) {
            Ok(label) => {
                if outcomes.insert(label) && corpus.len() < MAX_CORPUS {
                    corpus.push(input);
                }
            }
            Err(reason) => return Err(failure(target, options, executions, input, &reason)),
        }
    }
    Ok(Report { executions, corpus: corpus.len(), outcomes: outcomes.len(), seed: options.seed })
}

const MAX_CORPUS: usize = 4_096;
const MAX_SHRINK_ATTEMPTS: usize = 4_000;

fn failure(target: &Target, options: &Options, execution: u64, input: Vec<u8>, reason: &str) -> Failure {
    let (input, reason) = shrink(target.check, input, reason, options.slow_input);
    Failure { target: target.name, seed: options.seed, execution, reason, input }
}

/// The kind of a failure: the text before the first `:` (`panic`, `slow`, or the property's name). Shrinking keeps the kind.
fn kind(reason: &str) -> &str {
    reason.split(':').next().unwrap_or(reason)
}

fn shrink(check: fn(&[u8]) -> Result<String, String>, input: Vec<u8>, reason: &str, slow: Duration) -> (Vec<u8>, String) {
    let mut best = input;
    let mut best_reason = reason.to_owned();
    let mut attempts = 0;
    let mut chunk = (best.len() / 2).max(1);
    while attempts < MAX_SHRINK_ATTEMPTS && !best.is_empty() {
        let mut progressed = false;
        let mut at = 0;
        while at + chunk <= best.len() && attempts < MAX_SHRINK_ATTEMPTS {
            let mut candidate = best.clone();
            candidate.drain(at..at + chunk);
            attempts += 1;
            match execute(check, &candidate, slow) {
                Err(r) if kind(&r) == kind(&best_reason) => {
                    best = candidate;
                    best_reason = r;
                    progressed = true;
                }
                _ => at += chunk,
            }
        }
        if !progressed {
            if chunk == 1 {
                break;
            }
            chunk /= 2;
        }
    }
    (best, best_reason)
}

fn execute(check: fn(&[u8]) -> Result<String, String>, input: &[u8], slow: Duration) -> Result<String, String> {
    let started = Instant::now();
    QUIET.with(|q| q.set(true));
    let result = panic::catch_unwind(AssertUnwindSafe(|| check(input)));
    QUIET.with(|q| q.set(false));
    let outcome = result.unwrap_or_else(|payload| Err(format!("panic: {}", panic_message(payload.as_ref()))));
    let elapsed = started.elapsed();
    if outcome.is_ok() && elapsed > slow {
        return Err(format!("slow: one input took {} ms (limit {} ms)", elapsed.as_millis(), slow.as_millis()));
    }
    outcome
}

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_owned())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "a panic without a message".to_owned())
}

thread_local! {
    static QUIET: Cell<bool> = const { Cell::new(false) };
}

/// Panics caught while fuzzing are failures reported once, with their input; the default hook would print each of them. The hook
/// stays silent only on a thread that is running an input, so the panics of other tests print as usual.
fn install_quiet_hook() {
    static HOOK: Once = Once::new();
    HOOK.call_once(|| {
        let previous = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            if !QUIET.with(Cell::get) {
                previous(info);
            }
        }));
    });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// mutations

/// Bytes where parsers disagree or limits sit: line ends, NUL, DEL, an overlong UTF-8 NUL, numbers at the edge of 64 bits, JSON
/// structure, separators, path segments.
const INTERESTING: &[&[u8]] = &[
    b"\r\n",
    b"\n",
    b"\r",
    b"\0",
    b"\x7f",
    b"\xff",
    b"\xc0\x80",
    b"\xed\xa0\x80",
    b" ",
    b"\t",
    b"0",
    b"-0",
    b"-1",
    b"18446744073709551616",
    b"9223372036854775808",
    b"ffffffffffffffff",
    b"1e309",
    b"1e-400",
    b"\"",
    b"\\",
    b"\\u0000",
    b"\\ud800",
    b"{",
    b"}",
    b"[",
    b"]",
    b",",
    b":",
    b"=",
    b";",
    b"%00",
    b"..",
    b"/",
];

fn mutate(rng: &mut Rng, input: &mut Vec<u8>, target: &Target, corpus: &[Vec<u8>]) {
    let rounds = 1 + rng.below(4);
    for _ in 0..rounds {
        match rng.below(12) {
            0 if !input.is_empty() => {
                let at = rng.below(input.len());
                input[at] ^= 1 << rng.below(8);
            }
            1 if !input.is_empty() => {
                let at = rng.below(input.len());
                input[at] = rng.byte();
            }
            2 => {
                let at = rng.below(input.len() + 1);
                input.insert(at, rng.byte());
            }
            3 if !input.is_empty() => {
                let (start, end) = rng.range(input.len());
                input.drain(start..end);
            }
            4 if !input.is_empty() => {
                // a repeated range reaches the limits: many headers, deep nesting, a long line
                let (start, end) = rng.range(input.len());
                let piece = input[start..end].to_vec();
                let times = 1 + rng.below(64);
                let at = rng.below(input.len() + 1);
                for _ in 0..times {
                    if input.len() + piece.len() > target.max_len {
                        break;
                    }
                    input.splice(at..at, piece.iter().copied());
                }
            }
            5 | 6 => {
                let token = rng.token(target.dictionary);
                let at = rng.below(input.len() + 1);
                input.splice(at..at, token.iter().copied());
            }
            7 if !input.is_empty() => {
                let token = rng.token(target.dictionary);
                let at = rng.below(input.len());
                let end = (at + token.len()).min(input.len());
                input.splice(at..end, token.iter().copied());
            }
            8 => {
                let token = INTERESTING[rng.below(INTERESTING.len())];
                let at = rng.below(input.len() + 1);
                input.splice(at..at, token.iter().copied());
            }
            9 if !corpus.is_empty() => {
                let other = &corpus[rng.below(corpus.len())];
                if !other.is_empty() {
                    let (start, end) = rng.range(other.len());
                    let at = rng.below(input.len() + 1);
                    input.splice(at..at, other[start..end].iter().copied());
                }
            }
            10 if !input.is_empty() => {
                let keep = rng.below(input.len());
                input.truncate(keep);
            }
            11 if !input.is_empty() => {
                let at = rng.below(input.len());
                if input[at].is_ascii_alphabetic() {
                    input[at] ^= 0x20;
                }
            }
            _ => {}
        }
    }
    input.truncate(target.max_len);
}

/// splitmix64: small, fast, and the same sequence on every platform.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// A number in `0..n` (0 when `n` is 0).
    fn below(&mut self, n: usize) -> usize {
        let Ok(bound) = u64::try_from(n) else { return 0 };
        if bound == 0 {
            return 0;
        }
        usize::try_from(self.next() % bound).unwrap_or(0)
    }

    fn byte(&mut self) -> u8 {
        self.next().to_le_bytes()[0]
    }

    /// A non-empty range of `0..len` (`len` > 0), usually short, sometimes up to the whole input.
    fn range(&mut self, len: usize) -> (usize, usize) {
        let start = self.below(len);
        let room = len - start;
        let size = if self.below(8) == 0 { 1 + self.below(room) } else { 1 + self.below(room.min(16)) };
        (start, start + size)
    }

    fn token(&mut self, dictionary: &'static [&'static [u8]]) -> &'static [u8] {
        if dictionary.is_empty() || self.below(4) == 0 {
            INTERESTING[self.below(INTERESTING.len())]
        } else {
            dictionary[self.below(dictionary.len())]
        }
    }
}

fn fnv(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, &b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3))
}

/// The input as a quoted, escaped string, cut at `max` characters.
pub fn escape(bytes: &[u8], max: usize) -> String {
    let mut out = String::new();
    for &b in bytes {
        if out.len() >= max {
            out.push_str("...");
            break;
        }
        match b {
            b'\r' => out.push_str("\\r"),
            b'\n' => out.push_str("\\n"),
            b'\t' => out.push_str("\\t"),
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            0x20..=0x7e => out.push(char::from(b)),
            _ => {
                let _ = write!(out, "\\x{b:02x}");
            }
        }
    }
    out
}

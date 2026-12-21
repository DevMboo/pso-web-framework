//! The engine itself: it finds a planted bug from seeds that do not contain it, shrinks the input to the bug, reports a panic and a
//! slow input, reproduces a run from its seed, and replays regressions first.
#![allow(clippy::panic, clippy::unwrap_used, clippy::manual_assert)]

use std::time::Duration;

use pso_fuzz::{Options, Target, run};

/// A parser with a planted bug: it panics on any input that contains `PSO!`.
#[allow(clippy::unnecessary_wraps)]
fn planted(data: &[u8]) -> Result<String, String> {
    if data.windows(4).any(|w| w == b"PSO!") {
        panic!("planted bug");
    }
    Ok(format!("len {}", data.len().min(4)))
}

/// A parser that breaks a property (instead of panicking) on inputs that start with `{` and end with `}`.
fn property(data: &[u8]) -> Result<String, String> {
    if data.len() >= 2 && data.first() == Some(&b'{') && data.last() == Some(&b'}') {
        return Err("braces: an object was accepted".to_owned());
    }
    Ok("fine".to_owned())
}

#[allow(clippy::unnecessary_wraps)]
fn slow(data: &[u8]) -> Result<String, String> {
    if data == b"slow" {
        std::thread::sleep(Duration::from_millis(300));
    }
    Ok("done".to_owned())
}

fn target(check: fn(&[u8]) -> Result<String, String>, seeds: &[&[u8]], dictionary: &'static [&'static [u8]]) -> Target {
    Target { name: "engine-test", seeds: seeds.iter().map(|s| s.to_vec()).collect(), dictionary, check, max_len: 256 }
}

#[test]
fn finds_a_planted_bug_and_shrinks_it() {
    let t = target(planted, &[b"hello PS world", b"O!"], &[b"PSO", b"!"]);
    let options = Options { iterations: 200_000, ..Options::default() };
    let failure = run(&t, &options, &[]).unwrap_err();
    assert!(failure.reason.starts_with("panic: planted bug"), "{failure}");
    assert_eq!(failure.input, b"PSO!", "shrunk to the bug itself: {failure}");
    assert!(failure.to_string().contains("PSO_FUZZ_SEED=0x"), "the report says how to reproduce it");
}

#[test]
fn a_run_is_reproduced_by_its_seed() {
    let t = target(planted, &[b"hello PS world"], &[b"PSO", b"!"]);
    let options = Options { iterations: 200_000, seed: 42, ..Options::default() };
    let a = run(&t, &options, &[]).unwrap_err();
    let b = run(&t, &options, &[]).unwrap_err();
    assert_eq!((a.execution, a.input), (b.execution, b.input));
}

#[test]
fn reports_a_broken_property_and_keeps_its_kind_while_shrinking() {
    let t = target(property, &[b"[1, 2]"], &[b"{", b"}"]);
    let failure = run(&t, &Options { iterations: 200_000, ..Options::default() }, &[]).unwrap_err();
    assert!(failure.reason.starts_with("braces:"), "{failure}");
    assert_eq!(failure.input, b"{}");
}

#[test]
fn a_slow_input_is_a_failure() {
    let t = target(slow, &[b"fast"], &[]);
    let options = Options { iterations: 0, slow_input: Duration::from_millis(100), ..Options::default() };
    let failure = run(&t, &options, &[b"slow".to_vec()]).unwrap_err();
    assert!(failure.reason.starts_with("slow:"), "{failure}");
    assert_eq!(failure.execution, 1, "regressions run before the seeds");
}

#[test]
fn a_clean_run_reports_what_it_did() {
    let t = target(planted, &[b"abc"], &[]);
    let report = run(&t, &Options { iterations: 500, ..Options::default() }, &[]).unwrap();
    assert_eq!(report.executions, 501);
    assert!(report.corpus > 1 && report.outcomes > 1, "{report:?}");
}

//! libFuzzer target `http_head`: the same check as `cargo test -p pso-fuzz` (pso_fuzz::targets::http::http_head). A broken property is a crash.
#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if let Err(property) = pso_fuzz::targets::http::http_head(data) {
        panic!("{property}");
    }
});

//! libFuzzer target `base64`: the same check as `cargo test -p pso-fuzz` (pso_fuzz::targets::json::base64). A broken property is a crash.
#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if let Err(property) = pso_fuzz::targets::json::base64(data) {
        panic!("{property}");
    }
});

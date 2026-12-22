//! libFuzzer target `envelope`: the same check as `cargo test -p pso-fuzz` (pso_fuzz::targets::dispatch::envelope). A broken property is a crash.
#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if let Err(property) = pso_fuzz::targets::dispatch::envelope(data) {
        panic!("{property}");
    }
});

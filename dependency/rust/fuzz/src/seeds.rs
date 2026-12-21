//! Writes the seeds of every target into `corpus/<target>/`, so libFuzzer starts from the same valid and hostile inputs as PSO's own
//! fuzzer (and from the regressions). Existing corpus files are kept: libFuzzer adds what it finds next to them.

use std::path::Path;

fn main() -> std::io::Result<()> {
    for target in pso_fuzz::targets::all() {
        let dir = Path::new("corpus").join(target.name);
        std::fs::create_dir_all(&dir)?;
        let inputs = pso_fuzz::targets::regressions(target.name).into_iter().chain(target.seeds);
        for (i, input) in inputs.enumerate() {
            std::fs::write(dir.join(format!("pso-seed-{i:03}")), input)?;
        }
    }
    Ok(())
}

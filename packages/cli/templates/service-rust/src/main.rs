//! {{name}}: reads the PSO environment, applies the migrations, and serves until Ctrl+C or SIGTERM.

fn main() -> std::process::ExitCode {
    app::service().run(app::routes)
}

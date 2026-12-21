//! Writes a test authority and its certificates into a folder (for a test server in a container):
//! `cargo run -p pso-test-pki --example write-pki -- <folder>`.
#![allow(clippy::unwrap_used, clippy::print_stdout, reason = "a test tool")]

fn main() {
    let dir = std::path::PathBuf::from(std::env::args().nth(1).unwrap_or_else(|| "pki".to_owned()));
    std::fs::create_dir_all(&dir).unwrap();
    let pki = pso_test_pki::Pki::new("export");
    for file in ["ca.pem", "server.pem", "server.key", "client.pem", "client.key"] {
        std::fs::copy(pki.path(file), dir.join(file)).unwrap();
    }
    println!("{}", dir.display());
}

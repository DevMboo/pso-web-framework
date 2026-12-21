//! The client side of SCRAM-SHA-256 (RFC 5802, RFC 7677), the password authentication of PostgreSQL 14 and later.
//!
//! The password never travels: the client proves it knows it, and the server proves it knows the stored verifier, so a server that
//! does not know the password cannot pass for the real one. PBKDF2, HMAC and SHA-256 are ring's; the server signature is compared in
//! constant time.
//!
//! Channel binding (`SCRAM-SHA-256-PLUS`) is not offered yet: the client sends the `n` flag. Passwords are used as given (no SASLprep):
//! identical for ASCII passwords, which is what PSO generates.

use std::num::NonZeroU32;

use pso_core::base64::standard as base64;
use ring::{digest, hmac, pbkdf2};

/// The mechanism name.
pub const MECHANISM: &str = "SCRAM-SHA-256";
/// The most PBKDF2 iterations accepted (a hostile server could otherwise make the client spin).
pub const MAX_ITERATIONS: u32 = 10_000_000;

/// Why an exchange failed. The text never contains the password or a key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScramError(pub String);

impl std::fmt::Display for ScramError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ScramError {}

fn fail(what: &str) -> ScramError {
    ScramError(format!("SCRAM authentication failed: {what}"))
}

/// One exchange, from the first message to the check of the server's proof.
#[derive(Debug)]
pub struct Scram {
    nonce: String,
    first_bare: String,
    expected_server: Option<(hmac::Key, String)>,
}

impl Scram {
    /// Starts an exchange with a client nonce (printable, without `,`).
    pub fn new(nonce: &str) -> Scram {
        // PostgreSQL takes the user name of the startup message: the SCRAM name stays empty, as libpq sends it
        Scram { nonce: nonce.to_owned(), first_bare: format!("n=,r={nonce}"), expected_server: None }
    }

    /// Starts an exchange with a random nonce.
    ///
    /// # Errors
    /// When the system random source is unavailable.
    pub fn random() -> Result<Scram, ScramError> {
        let mut bytes = [0u8; 18];
        pso_core::ids::fill_random(&mut bytes).map_err(|_| fail("no random source"))?;
        Ok(Scram::new(&base64::encode(&bytes)))
    }

    /// The client-first message.
    pub fn client_first(&self) -> String {
        format!("n,,{}", self.first_bare)
    }

    /// Answers the server-first message with the client proof.
    ///
    /// # Errors
    /// A malformed challenge, a nonce that does not extend ours, or an iteration count out of range.
    pub fn client_final(&mut self, server_first: &[u8], password: &str) -> Result<String, ScramError> {
        let server_first = std::str::from_utf8(server_first).map_err(|_| fail("the server challenge is not text"))?;
        let mut nonce = None;
        let mut salt = None;
        let mut iterations = None;
        for attribute in server_first.split(',') {
            match attribute.split_once('=') {
                Some(("r", v)) => nonce = Some(v),
                Some(("s", v)) => salt = Some(base64::decode(v).map_err(|_| fail("the salt is not base64"))?),
                Some(("i", v)) => iterations = v.parse::<u32>().ok(),
                Some(("m", _)) => return Err(fail("the server asked for an extension this client does not know")),
                _ => {}
            }
        }
        let nonce = nonce.ok_or_else(|| fail("the server challenge has no nonce"))?;
        if !nonce.starts_with(&self.nonce) || nonce.len() == self.nonce.len() {
            return Err(fail("the server nonce does not extend the client nonce"));
        }
        let salt = salt.filter(|s| !s.is_empty()).ok_or_else(|| fail("the server challenge has no salt"))?;
        let iterations = iterations
            .filter(|i| *i <= MAX_ITERATIONS)
            .and_then(NonZeroU32::new)
            .ok_or_else(|| fail("the iteration count is missing or out of range"))?;

        let mut salted = [0u8; 32];
        pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, iterations, &salt, password.as_bytes(), &mut salted);
        let salted = hmac::Key::new(hmac::HMAC_SHA256, &salted);
        let client_key = hmac::sign(&salted, b"Client Key");
        let stored_key = digest::digest(&digest::SHA256, client_key.as_ref());
        let without_proof = format!("c=biws,r={nonce}");
        let auth_message = format!("{},{server_first},{without_proof}", self.first_bare);
        let signature = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, stored_key.as_ref()), auth_message.as_bytes());
        let proof: Vec<u8> = client_key.as_ref().iter().zip(signature.as_ref()).map(|(k, s)| k ^ s).collect();
        let server_key = hmac::sign(&salted, b"Server Key");
        self.expected_server = Some((hmac::Key::new(hmac::HMAC_SHA256, server_key.as_ref()), auth_message));
        Ok(format!("{without_proof},p={}", base64::encode(&proof)))
    }

    /// Checks the server-final message: the server must prove it knows the verifier.
    ///
    /// # Errors
    /// An error sent by the server, or a proof that does not match.
    pub fn verify_server(&self, server_final: &[u8]) -> Result<(), ScramError> {
        let text = std::str::from_utf8(server_final).map_err(|_| fail("the server proof is not text"))?;
        if let Some(error) = text.strip_prefix("e=") {
            return Err(fail(&format!("the server refused the proof ({})", error.chars().take(60).collect::<String>())));
        }
        let encoded = text.split(',').find_map(|a| a.strip_prefix("v=")).ok_or_else(|| fail("the server sent no proof"))?;
        let signature = base64::decode(encoded).map_err(|_| fail("the server proof is not base64"))?;
        let (key, auth_message) = self.expected_server.as_ref().ok_or_else(|| fail("the server proof came before the challenge"))?;
        hmac::verify(key, auth_message.as_bytes(), &signature).map_err(|_| fail("the server could not prove it knows the password"))
    }
}

#[cfg(test)]
mod tests {
    use super::Scram;

    /// The example exchange of RFC 7677, section 3 (user `user`, password `pencil`).
    #[test]
    fn follows_the_rfc_7677_example() {
        let mut scram = Scram::new("rOprNGfwEbeRWgbNEkqO");
        assert_eq!(scram.client_first(), "n,,n=,r=rOprNGfwEbeRWgbNEkqO");
        // the RFC sends n=user; the proof covers the client-first-bare, so the example is replayed with the same bare message
        scram.first_bare = "n=user,r=rOprNGfwEbeRWgbNEkqO".to_owned();
        let server_first = b"r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096";
        let client_final = scram.client_final(server_first, "pencil").unwrap();
        assert_eq!(
            client_final,
            "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ="
        );
        assert!(scram.verify_server(b"v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=").is_ok());
        assert!(scram.verify_server(b"v=7rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=").is_err(), "a forged server proof");
        assert!(scram.verify_server(b"e=invalid-proof").is_err());
    }

    #[test]
    fn refuses_hostile_challenges() {
        let challenges: [&[u8]; 6] = [
            b"r=other-nonce,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
            b"r=abc,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
            b"r=abcdef,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=0",
            b"r=abcdef,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=99999999",
            b"r=abcdef,i=4096",
            b"m=ext,r=abcdef,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096",
        ];
        for challenge in challenges {
            assert!(Scram::new("abc").client_final(challenge, "pw").is_err(), "{}", String::from_utf8_lossy(challenge));
        }
        assert!(Scram::new("abc").verify_server(b"v=AAAA").is_err(), "a proof before the challenge");
    }
}

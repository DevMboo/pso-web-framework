//! Test-only certificates, made at run time so no private key is ever kept in the repository (the publication scanner would refuse
//! one).
//!
//! [`Pki::new`] makes an authority, a server certificate for `localhost` and `127.0.0.1`, and a client certificate, all ECDSA P-256
//! signed through ring, and writes them as PEM in a temporary folder removed when the [`Pki`] is dropped:
//! `ca.pem`, `server.pem`, `server.key`, `client.pem`, `client.key`.
//!
//! The DER writer covers exactly what an X.509 v3 certificate needs. Failing to make a certificate is a broken test machine, so the
//! functions panic instead of returning errors.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "a test helper: a failure is a broken test machine")]

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};

/// A minimal DER writer.
mod der {
    pub(crate) fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        let len = content.len();
        if len < 0x80 {
            out.push(u8::try_from(len).unwrap());
        } else {
            let bytes: Vec<u8> = len.to_be_bytes().into_iter().skip_while(|b| *b == 0).collect();
            out.push(0x80 | u8::try_from(bytes.len()).unwrap());
            out.extend(bytes);
        }
        out.extend_from_slice(content);
        out
    }

    pub(crate) fn seq(parts: &[Vec<u8>]) -> Vec<u8> {
        tlv(0x30, &parts.concat())
    }

    pub(crate) fn oid(arcs: &[u64]) -> Vec<u8> {
        let mut body = vec![u8::try_from(arcs[0] * 40 + arcs[1]).unwrap()];
        for &arc in &arcs[2..] {
            let mut groups = vec![u8::try_from(arc & 0x7f).unwrap()];
            let mut rest = arc >> 7;
            while rest > 0 {
                groups.push(0x80 | u8::try_from(rest & 0x7f).unwrap());
                rest >>= 7;
            }
            groups.reverse();
            body.extend(groups);
        }
        tlv(0x06, &body)
    }

    pub(crate) fn bits(bytes: &[u8]) -> Vec<u8> {
        tlv(0x03, &[&[0u8][..], bytes].concat())
    }

    pub(crate) fn name(common_name: &str) -> Vec<u8> {
        seq(&[tlv(0x31, &seq(&[oid(&[2, 5, 4, 3]), tlv(0x0c, common_name.as_bytes())]))])
    }

    /// An extension: `critical` marks the ones a verifier must understand.
    pub(crate) fn extension(id: &[u64], critical: bool, value: &[u8]) -> Vec<u8> {
        let mut parts = vec![oid(id)];
        if critical {
            parts.push(tlv(0x01, &[0xff]));
        }
        parts.push(tlv(0x04, value));
        seq(&parts)
    }
}

const ECDSA_SHA256: [u64; 7] = [1, 2, 840, 10045, 4, 3, 2];

/// What a certificate is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Role {
    Authority,
    Server,
    Client,
}

/// A certificate and its private key.
pub struct Issued {
    /// The certificate (DER).
    pub der: Vec<u8>,
    /// The private key (PKCS#8 DER).
    pub pkcs8: Vec<u8>,
    key: EcdsaKeyPair,
}

impl std::fmt::Debug for Issued {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Issued").finish_non_exhaustive()
    }
}

fn issue(subject: &str, serial: u8, role: Role, issuer: Option<(&str, &EcdsaKeyPair)>) -> Issued {
    use der::{bits, extension, name, oid, seq, tlv};
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap().as_ref().to_vec();
    let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &pkcs8, &rng).unwrap();
    let spki = seq(&[seq(&[oid(&[1, 2, 840, 10045, 2, 1]), oid(&[1, 2, 840, 10045, 3, 1, 7])]), bits(key.public_key().as_ref())]);
    let mut extensions = Vec::new();
    if role == Role::Authority {
        extensions.push(extension(&[2, 5, 29, 19], true, &seq(&[tlv(0x01, &[0xff])])));
        extensions.push(extension(&[2, 5, 29, 15], true, &tlv(0x03, &[0x01, 0x06]))); // keyCertSign, cRLSign
    } else {
        extensions.push(extension(&[2, 5, 29, 15], true, &tlv(0x03, &[0x07, 0x80]))); // digitalSignature
        let purpose = if role == Role::Server { 1 } else { 2 };
        extensions.push(extension(&[2, 5, 29, 37], false, &seq(&[oid(&[1, 3, 6, 1, 5, 5, 7, 3, purpose])])));
        if role == Role::Server {
            let names = seq(&[tlv(0x82, b"localhost"), tlv(0x87, &[127, 0, 0, 1])]);
            extensions.push(extension(&[2, 5, 29, 17], false, &names));
        }
    }
    let (issuer_name, signer) = issuer.unwrap_or((subject, &key));
    let tbs = seq(&[
        tlv(0xa0, &tlv(0x02, &[2])),
        tlv(0x02, &[serial]),
        seq(&[oid(&ECDSA_SHA256)]),
        name(issuer_name),
        seq(&[tlv(0x17, b"250101000000Z"), tlv(0x18, b"20991231235959Z")]),
        name(subject),
        spki,
        tlv(0xa3, &seq(&extensions)),
    ]);
    let signature = signer.sign(&rng, &tbs).unwrap();
    let der = seq(&[tbs, seq(&[oid(&ECDSA_SHA256)]), bits(signature.as_ref())]);
    Issued { der, pkcs8, key }
}

/// PEM text of DER bytes.
///
/// # Panics
/// Never for the bytes of this crate (the text is ASCII).
pub fn pem(label: &str, der: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut text = String::new();
    for chunk in der.chunks(3) {
        let b = [chunk[0], chunk.get(1).copied().unwrap_or(0), chunk.get(2).copied().unwrap_or(0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            text.push(if i <= chunk.len() { char::from(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize]) } else { '=' });
        }
    }
    let lines: Vec<&str> = text.as_bytes().chunks(64).map(|l| std::str::from_utf8(l).unwrap()).collect();
    format!("-----BEGIN {label}-----\n{}\n-----END {label}-----\n", lines.join("\n"))
}

/// An authority with a server and a client certificate, written in a temporary folder.
#[derive(Debug)]
pub struct Pki {
    /// The folder of the PEM files.
    pub dir: PathBuf,
    /// The authority.
    pub ca: Issued,
    /// The server certificate (`localhost`, `127.0.0.1`).
    pub server: Issued,
    /// The client certificate.
    pub client: Issued,
}

impl Pki {
    /// A new authority and its certificates; `label` names the folder.
    ///
    /// # Panics
    /// When the random source or the temporary folder cannot be used (a broken test machine).
    pub fn new(label: &str) -> Pki {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("pso-test-pki-{label}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ca = issue("PSO Test CA", 1, Role::Authority, None);
        let server = issue("localhost", 2, Role::Server, Some(("PSO Test CA", &ca.key)));
        let client = issue("pso-test-client", 3, Role::Client, Some(("PSO Test CA", &ca.key)));
        for (file, label, der) in [
            ("ca.pem", "CERTIFICATE", &ca.der),
            ("server.pem", "CERTIFICATE", &server.der),
            ("server.key", "PRIVATE KEY", &server.pkcs8),
            ("client.pem", "CERTIFICATE", &client.der),
            ("client.key", "PRIVATE KEY", &client.pkcs8),
        ] {
            std::fs::write(dir.join(file), pem(label, der)).unwrap();
        }
        Pki { dir, ca, server, client }
    }

    /// The path of one of the PEM files.
    pub fn path(&self, file: &str) -> PathBuf {
        self.dir.join(file)
    }
}

impl Drop for Pki {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

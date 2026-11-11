use sha2::{Digest, Sha256};
use std::path::Path;

/// Protection (ADR-089): embed the sha256 of the bundled brain (dist/cortexd/cortexd.mjs) so the shell refuses to run
/// a modified copy. A dev build without the bundle embeds an empty hash, which skips the check. A release build without
/// the bundle fails (SAV-SEC-002: built in the wrong order, it would otherwise ship with the tamper check off), unless
/// SAVANT_SKIP_INTEGRITY is set on purpose.
fn main() {
    let bundle = Path::new("../../dist/cortexd/cortexd.mjs");
    println!("cargo:rerun-if-changed=../../dist/cortexd/cortexd.mjs");
    println!("cargo:rerun-if-env-changed=SAVANT_SKIP_INTEGRITY");
    let release = std::env::var("PROFILE").map(|p| p == "release").unwrap_or(false);
    let hash = if std::env::var("SAVANT_SKIP_INTEGRITY").is_ok() {
        String::new()
    } else {
        match std::fs::read(bundle) {
            Ok(b) => Sha256::digest(&b).iter().map(|x| format!("{x:02x}")).collect::<String>(),
            Err(_) if release => panic!(
                "dist/cortexd/cortexd.mjs is missing: run `pnpm cortexd:build` before a release build (SAV-SEC-002)"
            ),
            Err(_) => String::new(),
        }
    };
    println!("cargo:rustc-env=CORTEXD_SHA256={hash}");
    // ADR-126: the publisher's public key (base64 SPKI), the same one the release build gives the brain; empty in dev
    println!("cargo:rerun-if-env-changed=CORTEX_LICENSE_PUBKEY");
    let pubkey = std::env::var("CORTEX_LICENSE_PUBKEY").unwrap_or_default();
    println!("cargo:rustc-env=SAVANT_NATIVE_PUBKEY={}", pubkey.trim());
    tauri_build::build()
}

//! ADR-126: the shell's own check of license.json, compiled into the native binary.
//!
//! The brain (cortexd, JavaScript) verifies the licence too. The shell's verdict is a second opinion it passes to the
//! brain as SAVANT_NATIVE_LICENSE, tied to the exact bytes it checked (sha256), so the brain can tell when its own
//! check was changed: a patched bundle with its hash rewritten in this binary, or a swapped public key. The format is
//! src/license/format.ts (`licenseBody`): the signed bytes are the JSON array of the fields in a fixed order.
//! Signature and tier only; expiry and the machine binding stay with the brain.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::Value;
use sha2::{Digest, Sha256};

const KIND: &str = "cortex-54-license";

/// The 32-byte Ed25519 key inside a base64 SPKI DER (12-byte header + key), as the release build sets it.
fn key_from_spki(b64: &str) -> Option<VerifyingKey> {
    let der = B64.decode(b64.trim()).ok()?;
    if der.len() != 44 || der[..12] != [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00] {
        return None;
    }
    let raw: [u8; 32] = der[12..].try_into().ok()?;
    VerifyingKey::from_bytes(&raw).ok()
}

/// The signed message for a licence, or None when a field is missing or the version is unknown.
fn signed_bytes(l: &Value) -> Option<String> {
    let f = |k: &str| l.get(k).cloned();
    let v = l.get("v")?.as_u64()?;
    let mut parts = vec![f("kind")?, f("v")?, f("id")?, f("licensee")?, f("plan")?, f("issued_at")?, f("expires_at")?];
    match v {
        1 => {}
        2 | 3 => {
            parts.extend([f("machine")?, f("source")?, f("refresh_after")?]);
            if v == 3 {
                parts.push(f("tier")?);
            }
        }
        _ => return None,
    }
    serde_json::to_string(&Value::Array(parts)).ok()
}

/// Some(tier) when the licence's signature is the publisher's; None otherwise.
pub fn verify(bytes: &[u8], pubkey_b64: &str) -> Option<String> {
    let l: Value = serde_json::from_slice(bytes).ok()?;
    if l.get("kind")?.as_str()? != KIND {
        return None;
    }
    let key = key_from_spki(pubkey_b64)?;
    let sig = Signature::from_slice(&B64.decode(l.get("sig")?.as_str()?).ok()?).ok()?;
    key.verify_strict(signed_bytes(&l)?.as_bytes(), &sig).ok()?;
    let tier = match l.get("v")?.as_u64()? {
        3 => l.get("tier")?.as_str()?.to_string(),
        _ => "standard".to_string(),
    };
    matches!(tier.as_str(), "standard" | "growth" | "enterprise").then_some(tier)
}

/// The value for SAVANT_NATIVE_LICENSE (see local/integrity.ts).
pub fn verdict(file: Option<&[u8]>, pubkey_b64: &str) -> String {
    if pubkey_b64.is_empty() {
        return "off".into();
    }
    let Some(b) = file else { return "none".into() };
    let sha: String = Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect();
    match verify(b, pubkey_b64) {
        Some(tier) => format!("ok:{sha}:{tier}"),
        None => format!("invalid:{sha}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // a throwaway key made for these tests only (never a publisher key)
    const PUB: &str = include_str!("../tests-data/pub.txt");
    const V3: &str = include_str!("../tests-data/v3.json");
    const V1: &str = include_str!("../tests-data/v1.json");

    #[test]
    fn a_publisher_licence_verifies_with_its_tier() {
        assert_eq!(verify(V3.as_bytes(), PUB).as_deref(), Some("growth"));
        assert_eq!(verify(V1.as_bytes(), PUB).as_deref(), Some("standard"), "v1 predates tiers");
    }

    #[test]
    fn a_changed_tier_or_signature_is_refused() {
        let forged = V3.replace("\"tier\": \"growth\"", "\"tier\": \"enterprise\"");
        assert_ne!(forged, V3);
        assert_eq!(verify(forged.as_bytes(), PUB), None);
        let mut l: Value = serde_json::from_str(V3).unwrap();
        l["sig"] = Value::String(B64.encode([7u8; 64]));
        assert_eq!(verify(serde_json::to_string(&l).unwrap().as_bytes(), PUB), None);
    }

    #[test]
    fn another_key_or_garbage_is_refused() {
        let other = "MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=";
        assert_eq!(verify(V3.as_bytes(), other), None);
        assert_eq!(verify(b"not json", PUB), None);
        assert_eq!(verify(V3.as_bytes(), "not base64"), None);
    }

    #[test]
    fn the_verdict_names_the_bytes_it_checked() {
        assert_eq!(verdict(Some(V3.as_bytes()), ""), "off");
        assert_eq!(verdict(None, PUB), "none");
        let v = verdict(Some(V3.as_bytes()), PUB);
        assert!(v.starts_with("ok:") && v.ends_with(":growth") && v.len() == 3 + 64 + 7, "{v}");
        assert!(verdict(Some(b"{}"), PUB).starts_with("invalid:"));
    }
}

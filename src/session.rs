use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_GRACE_SECONDS: i64 = 3600;

// RFC 7519 HS256 JWT header {"alg":"HS256","typ":"JWT"} fixed to prevent algorithm confusion.
const FIXED_HEADER: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RentSession {
    pub deployment_id: String,
    pub tx_signature: String,
    pub payer: Option<String>,
    pub started_at: i64,
    pub minutes: u32,
    pub iat: i64,
    pub exp: i64,
}

#[derive(Debug, Clone)]
pub struct SessionClaims {
    pub deployment_id: String,
    pub tx_signature: String,
    pub payer: Option<String>,
    pub started_at: i64,
    pub minutes: u32,
}

pub fn session_expiry(started_at_seconds: i64, total_minutes: u32) -> i64 {
    started_at_seconds
        .saturating_add(i64::from(total_minutes).saturating_mul(60))
        .saturating_add(SESSION_GRACE_SECONDS)
}

fn sign_input(signing_input: &str, secret: &str) -> Result<String, String> {
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).map_err(|_| "invalid jwt secret".to_owned())?;
    mac.update(signing_input.as_bytes());
    Ok(URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}

pub fn sign_session(claims: &SessionClaims, secret: &str, now_seconds: i64) -> String {
    let payload = RentSession {
        deployment_id: claims.deployment_id.clone(),
        tx_signature: claims.tx_signature.clone(),
        payer: claims.payer.clone(),
        started_at: claims.started_at,
        minutes: claims.minutes,
        iat: now_seconds,
        exp: session_expiry(claims.started_at, claims.minutes),
    };
    let payload_json = serde_json::to_vec(&payload).unwrap_or_default();
    let payload_encoded = URL_SAFE_NO_PAD.encode(payload_json);
    let signing_input = format!("{FIXED_HEADER}.{payload_encoded}");
    let signature = sign_input(&signing_input, secret).unwrap_or_default();
    format!("{signing_input}.{signature}")
}

pub fn verify_session(
    authorization_header: Option<&str>,
    expected_deployment_id: &str,
    secret: &str,
    now_seconds: i64,
) -> Result<RentSession, String> {
    let token = authorization_header
        .and_then(|header| header.strip_prefix("Bearer "))
        .ok_or_else(|| {
            "missing session: send \"Authorization: Bearer <session>\" from the rent response"
                .to_owned()
        })?;
    let mut parts = token.split('.');
    let header_part = parts.next();
    let payload_part = parts.next();
    let signature_part = parts.next();
    if header_part != Some(FIXED_HEADER)
        || payload_part.is_none()
        || signature_part.is_none()
        || parts.next().is_some()
    {
        return Err("session invalid or expired".to_owned());
    }
    let payload_part = payload_part.unwrap_or("");
    let signature_part = signature_part.unwrap_or("");
    let expected_sig = sign_input(&format!("{FIXED_HEADER}.{payload_part}"), secret)?;
    let sig_matches = signature_part.len() == expected_sig.len()
        && bool::from(signature_part.as_bytes().ct_eq(expected_sig.as_bytes()));
    if !sig_matches {
        return Err("session invalid or expired".to_owned());
    }
    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_part.as_bytes())
        .map_err(|_| "session payload is malformed".to_owned())?;
    let claims: RentSession = serde_json::from_slice(&payload_bytes)
        .map_err(|_| "session payload is malformed".to_owned())?;
    if claims.exp <= now_seconds {
        return Err("session invalid or expired".to_owned());
    }
    if claims.deployment_id != expected_deployment_id {
        return Err("session does not grant access to this deployment".to_owned());
    }
    Ok(claims)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const TEST_SECRET: &str = "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk";

    #[test]
    fn refuses_wrong_algorithm_headers_even_with_valid_mac() {
        for bad_header in [
            r#"{"alg":"none","typ":"JWT"}"#,
            r#"{"alg":"HS512","typ":"JWT"}"#,
            r#"{"typ":"JWT","alg":"HS256"}"#,
        ] {
            let header_b64 = URL_SAFE_NO_PAD.encode(bad_header.as_bytes());
            let payload = RentSession {
                deployment_id: "dep".to_owned(),
                tx_signature: "tx".to_owned(),
                payer: None,
                started_at: 1_000,
                minutes: 60,
                iat: 1_000,
                exp: 10_000,
            };
            let payload_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).expect("json"));
            let signing_input = format!("{header_b64}.{payload_b64}");
            let mac = sign_input(&signing_input, TEST_SECRET).expect("mac");
            assert!(verify_session(Some(&format!("Bearer {signing_input}.{mac}")), "dep", TEST_SECRET, 1_000).is_err());
        }
    }

    proptest! {
        #[test]
        fn tampering_any_character_invalidates_token(
            deployment_id in "[A-Za-z0-9]{1,44}",
            tx_signature in "[A-Za-z0-9]{1,88}",
            started_at in 1_000_000i64..2_000_000i64,
            minutes in 1u32..100_000u32,
            position in 0usize..512usize,
        ) {
            let token = sign_session(
                &SessionClaims {
                    deployment_id: deployment_id.clone(),
                    tx_signature,
                    payer: None,
                    started_at,
                    minutes,
                },
                TEST_SECRET,
                started_at,
            );
            let verified = verify_session(Some(&format!("Bearer {token}")), &deployment_id, TEST_SECRET, started_at);
            prop_assert!(verified.is_ok());

            let mut bytes = token.into_bytes();
            let index = position % bytes.len();
            bytes[index] = if bytes[index] == b'A' { b'B' } else { b'A' };
            let tampered = String::from_utf8(bytes).expect("ascii token");
            let tampered_header = format!("Bearer {tampered}");
            let is_rejected = verify_session(Some(&tampered_header), &deployment_id, TEST_SECRET, started_at).is_err();
            prop_assert!(is_rejected);
        }
    }
}

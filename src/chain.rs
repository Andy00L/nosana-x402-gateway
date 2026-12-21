use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;

use crate::config::{NetworkConstants, QUEUE_READ_TIMEOUT, SIG_STATUS_READ_TIMEOUT};
use crate::upstreams::{describe_upstream_failure, request_json};

// sourceRef: @nosana/jobs-program 2.3.1 getMarketAccountDecoder:
// queueType u8 at byte 146, queue Vec<Pubkey> length u32 LE at byte 147.
const MARKET_ACCOUNT_DISCRIMINATOR_BASE58: &str = "afwFqcydEve";
const QUEUE_FIELDS_OFFSET: usize = 146;
const QUEUE_FIELDS_LENGTH: usize = 5;
const JOB_QUEUE: u8 = 0;
const NODE_QUEUE: u8 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AvailabilityStatus {
    NodesAvailable,
    Queued,
    NoNodesAvailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarketAvailability {
    pub status: AvailabilityStatus,
    pub nodes_available: u32,
    pub jobs_queued: u32,
}

pub fn derive_availability(queue_type: u8, queue_length: u32) -> MarketAvailability {
    if queue_type == NODE_QUEUE && queue_length > 0 {
        return MarketAvailability {
            status: AvailabilityStatus::NodesAvailable,
            nodes_available: queue_length,
            jobs_queued: 0,
        };
    }
    if queue_type == JOB_QUEUE && queue_length > 0 {
        return MarketAvailability {
            status: AvailabilityStatus::Queued,
            nodes_available: 0,
            jobs_queued: queue_length,
        };
    }
    MarketAvailability {
        status: AvailabilityStatus::NoNodesAvailable,
        nodes_available: 0,
        jobs_queued: 0,
    }
}

pub fn decode_queue_bytes(bytes: &[u8]) -> Option<MarketAvailability> {
    if bytes.len() != QUEUE_FIELDS_LENGTH {
        return None;
    }
    let queue_type = bytes[0];
    let queue_length = u32::from_le_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
    Some(derive_availability(queue_type, queue_length))
}

pub fn decode_queue_fields(base64_slice: &str) -> Option<MarketAvailability> {
    let bytes = STANDARD.decode(base64_slice.as_bytes()).ok()?;
    decode_queue_bytes(&bytes)
}

pub async fn read_market_availability(
    http_client: &reqwest::Client,
    network: &NetworkConstants,
) -> Result<HashMap<String, MarketAvailability>, String> {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "getProgramAccounts",
        "params": [
            network.jobs_program,
            {
                "encoding": "base64",
                "dataSlice": { "offset": QUEUE_FIELDS_OFFSET, "length": QUEUE_FIELDS_LENGTH },
                "filters": [{ "memcmp": { "offset": 0, "bytes": MARKET_ACCOUNT_DISCRIMINATOR_BASE58 } }]
            }
        ]
    });
    let response = request_json(
        http_client,
        &network.solana_rpc_url,
        reqwest::Method::POST,
        &[],
        Some(&payload),
        QUEUE_READ_TIMEOUT,
    )
    .await
    .map_err(|failure| {
        format!(
            "on-chain market queue read failed: {}",
            describe_upstream_failure(&failure)
        )
    })?;
    let accounts = response
        .get("result")
        .and_then(Value::as_array)
        .ok_or_else(|| "on-chain market queue read answered without a result list".to_owned())?;
    let mut availability_by_market = HashMap::with_capacity(accounts.len());
    for account in accounts {
        let pubkey = account.get("pubkey").and_then(Value::as_str);
        let base64_data = account
            .get("account")
            .and_then(|acc| acc.get("data"))
            .and_then(Value::as_array)
            .and_then(|pair| pair.first())
            .and_then(Value::as_str);
        if let (Some(market_pubkey), Some(encoded)) = (pubkey, base64_data)
            && let Some(availability) = decode_queue_fields(encoded)
        {
            availability_by_market.insert(market_pubkey.to_owned(), availability);
        }
    }
    Ok(availability_by_market)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignatureChainStatus {
    Confirmed,
    Failed(String),
    Pending,
}

pub fn parse_signature_status_response(response: &Value) -> Result<SignatureChainStatus, String> {
    let statuses = response
        .get("result")
        .and_then(|result| result.get("value"))
        .and_then(Value::as_array)
        .ok_or_else(|| "getSignatureStatuses answered without result.value array".to_owned())?;
    let Some(entry) = statuses.first() else {
        return Ok(SignatureChainStatus::Pending);
    };
    if entry.is_null() {
        return Ok(SignatureChainStatus::Pending);
    }
    let Some(status_obj) = entry.as_object() else {
        return Err("getSignatureStatuses entry is not an object".to_owned());
    };
    if let Some(tx_err) = status_obj.get("err")
        && !tx_err.is_null()
    {
        return Ok(SignatureChainStatus::Failed(tx_err.to_string()));
    }
    let confirmation = status_obj
        .get("confirmationStatus")
        .and_then(Value::as_str)
        .unwrap_or("");
    if confirmation == "confirmed" || confirmation == "finalized" {
        Ok(SignatureChainStatus::Confirmed)
    } else {
        Ok(SignatureChainStatus::Pending)
    }
}

pub async fn read_signature_status(
    http_client: &reqwest::Client,
    network: &NetworkConstants,
    tx_signature: &str,
) -> Result<SignatureChainStatus, String> {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "getSignatureStatuses",
        "params": [[tx_signature], { "searchTransactionHistory": true }]
    });
    let response = request_json(
        http_client,
        &network.solana_rpc_url,
        reqwest::Method::POST,
        &[],
        Some(&payload),
        SIG_STATUS_READ_TIMEOUT,
    )
    .await
    .map_err(|failure| {
        format!(
            "on-chain signature status read failed: {}",
            describe_upstream_failure(&failure)
        )
    })?;
    parse_signature_status_response(&response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn queue_decode_matches_availability_rule(queue_type in any::<u8>(), queue_length in any::<u32>()) {
            let mut bytes = [0u8; 5];
            bytes[0] = queue_type;
            bytes[1..5].copy_from_slice(&queue_length.to_le_bytes());
            let decoded = decode_queue_fields(&STANDARD.encode(bytes)).expect("valid 5 bytes");
            prop_assert_eq!(decoded, derive_availability(queue_type, queue_length));
            prop_assert_eq!(
                decoded.status == AvailabilityStatus::NodesAvailable,
                queue_type == 1 && queue_length > 0
            );
        }
    }

    #[test]
    fn parses_signature_statuses_accurately() {
        assert_eq!(
            parse_signature_status_response(&json!({ "result": { "value": [null] } })).expect("ok"),
            SignatureChainStatus::Pending
        );
        assert_eq!(
            parse_signature_status_response(&json!({
                "result": { "value": [{ "confirmationStatus": "processed", "err": null }] }
            }))
            .expect("ok"),
            SignatureChainStatus::Pending
        );
        assert_eq!(
            parse_signature_status_response(&json!({
                "result": { "value": [{ "confirmationStatus": "finalized", "err": null }] }
            }))
            .expect("ok"),
            SignatureChainStatus::Confirmed
        );
        assert!(matches!(
            parse_signature_status_response(&json!({
                "result": { "value": [{ "confirmationStatus": "confirmed", "err": { "InstructionError": [0, "Custom"] } }] }
            }))
            .expect("ok"),
            SignatureChainStatus::Failed(_)
        ));
    }
}

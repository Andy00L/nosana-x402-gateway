use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha512};
use std::collections::HashSet;

const BASE58_ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// Bitcoin-alphabet base58 encoder matching bs58 6.x.
pub fn encode_base58(input_bytes: &[u8]) -> String {
    let mut digits: Vec<u8> = Vec::with_capacity(input_bytes.len() * 138 / 100 + 1);
    for &byte in input_bytes {
        let mut carry = usize::from(byte);
        for digit in &mut digits {
            carry += usize::from(*digit) << 8;
            *digit = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let leading_zeros = input_bytes.iter().take_while(|&&byte| byte == 0).count();
    let mut encoded = String::with_capacity(leading_zeros + digits.len());
    for _zero_index in 0..leading_zeros {
        encoded.push('1');
    }
    for &digit in digits.iter().rev() {
        encoded.push(BASE58_ALPHABET[usize::from(digit)] as char);
    }
    encoded
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServiceEndpoint {
    #[serde(rename = "opId")]
    pub op_id: String,
    pub port: Value,
    pub url: String,
}

fn is_operator_reference(value: &str) -> bool {
    let Some(inner) = value.strip_prefix("%%").and_then(|rest| rest.strip_suffix("%%")) else {
        return false;
    };
    (inner.starts_with("ops.") || inner.starts_with("globals."))
        && !inner.contains('%')
        && inner.len() > 4
}

fn is_valid_port_range(text: &str) -> Option<(u64, u64)> {
    let mut parts = text.split('-');
    let start_str = parts.next()?;
    let end_str = parts.next()?;
    if parts.next().is_some()
        || start_str.is_empty()
        || end_str.is_empty()
        || !start_str.bytes().all(|byte| byte.is_ascii_digit())
        || !end_str.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let start: u64 = start_str.parse().ok()?;
    let end: u64 = end_str.parse().ok()?;
    if start < end {
        Some((start, end))
    } else {
        None
    }
}

fn list_exposed_ports(expose: Option<&Value>) -> Vec<Value> {
    let Some(expose_value) = expose else {
        return Vec::new();
    };
    match expose_value {
        Value::Number(port_num) => {
            if port_num.as_f64() == Some(0.0) {
                Vec::new()
            } else {
                vec![Value::Number(port_num.clone())]
            }
        }
        Value::String(port_str) => {
            if port_str.is_empty() || is_operator_reference(port_str) {
                Vec::new()
            } else {
                vec![Value::String(port_str.clone())]
            }
        }
        Value::Array(entries) => {
            let mut ports = Vec::new();
            for entry in entries {
                match entry {
                    Value::Number(port_num) => ports.push(Value::Number(port_num.clone())),
                    Value::String(port_str) if !is_operator_reference(port_str) => {
                        ports.push(Value::String(port_str.clone()));
                    }
                    Value::Object(obj) if !obj.contains_key("__spread__") => {
                        if let Some(port_val) = obj.get("port")
                            && (port_val.is_number() || port_val.is_string())
                        {
                            ports.push(port_val.clone());
                        }
                    }
                    _ => {}
                }
            }
            ports
        }
        _ => Vec::new(),
    }
}

fn has_expose_value(expose: Option<&Value>) -> bool {
    match expose {
        Some(Value::Array(entries)) => !entries.is_empty(),
        Some(Value::Number(_)) | Some(Value::String(_)) => true,
        _ => false,
    }
}

// sourceRef: @nosana/endpoints 3.2.4 getJobExposedServices:
// subdomain = base58(SHA-512("<opIndex>:<port>:<jobAddress>"))[..44].
pub fn derive_service_endpoints(
    job_definition: &Value,
    job_address: &str,
    expose_domain: &str,
) -> Vec<ServiceEndpoint> {
    if job_address.is_empty() {
        return Vec::new();
    }
    let Some(operations) = job_definition.get("ops").and_then(Value::as_array) else {
        return Vec::new();
    };
    let is_private_job = operations.iter().any(|operation| {
        let Some(op_obj) = operation.as_object() else {
            return false;
        };
        let is_container_run = op_obj.get("type").and_then(Value::as_str) == Some("container/run");
        let args = op_obj.get("args").and_then(Value::as_object);
        let is_private = args.and_then(|map| map.get("private")).and_then(Value::as_bool) == Some(true);
        is_container_run && is_private && has_expose_value(args.and_then(|map| map.get("expose")))
    });
    if is_private_job {
        return Vec::new();
    }
    let mut endpoints = Vec::new();
    for (op_index, operation) in operations.iter().enumerate() {
        let Some(op_obj) = operation.as_object() else {
            continue;
        };
        let op_id = op_obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let expose = op_obj
            .get("args")
            .and_then(Value::as_object)
            .and_then(|args| args.get("expose"));
        for port in list_exposed_ports(expose) {
            let port_text = match &port {
                Value::String(text) => text.clone(),
                Value::Number(number) => number.to_string(),
                _ => continue,
            };
            let digest = Sha512::digest(format!("{op_index}:{port_text}:{job_address}").as_bytes());
            let hash_b58 = encode_base58(&digest);
            let subdomain: String = hash_b58.chars().take(44).collect();
            endpoints.push(ServiceEndpoint {
                op_id: op_id.clone(),
                port,
                url: format!("https://{subdomain}.{expose_domain}"),
            });
        }
    }
    endpoints
}

const ALLOWED_TOP_KEYS: &[&str] = &[
    "version",
    "type",
    "logistics",
    "deployment_id",
    "ssh",
    "meta",
    "global",
    "stay_alive",
    "volumes",
    "ops",
];

fn is_dynamic_placeholder(value: &str) -> bool {
    let Some(inner) = value.strip_prefix("%%").and_then(|rest| rest.strip_suffix("%%")) else {
        return false;
    };
    (inner.starts_with("ops.") || inner.starts_with("global.") || inner.starts_with("globals."))
        && !inner.contains('%')
}

fn validate_expose_entry(
    entry: &Value,
    seen_ports: &mut HashSet<u64>,
    seen_ranges: &mut Vec<(u64, u64)>,
) -> Result<(), String> {
    match entry {
        Value::Number(num) => {
            let port = num
                .as_u64()
                .ok_or_else(|| "expose port must be a positive integer".to_owned())?;
            if !seen_ports.insert(port) {
                return Err("exposed ports must be unique".to_owned());
            }
            Ok(())
        }
        Value::String(text) => {
            if is_dynamic_placeholder(text) {
                return Ok(());
            }
            let (start, end) = is_valid_port_range(text)
                .ok_or_else(|| "expose port string must be a range 'start-end' with start < end".to_owned())?;
            for &(other_start, other_end) in seen_ranges.iter() {
                if start <= other_end && end >= other_start {
                    return Err("exposed port ranges must not overlap".to_owned());
                }
            }
            seen_ranges.push((start, end));
            Ok(())
        }
        Value::Object(obj) => {
            if obj.get("__spread__").and_then(Value::as_str).is_some() {
                return Ok(());
            }
            let port_val = obj
                .get("port")
                .ok_or_else(|| "expose object requires port".to_owned())?;
            validate_expose_entry(port_val, seen_ports, seen_ranges)
        }
        _ => Err("expose entry must be a port number, range string, or object".to_owned()),
    }
}

fn validate_expose(expose: &Value) -> Result<(), String> {
    let mut seen_ports = HashSet::new();
    let mut seen_ranges = Vec::new();
    match expose {
        Value::Array(entries) => {
            for entry in entries {
                validate_expose_entry(entry, &mut seen_ports, &mut seen_ranges)?;
            }
            for &port in &seen_ports {
                for &(start, end) in &seen_ranges {
                    if port >= start && port <= end {
                        return Err("exposed port falls inside an exposed range".to_owned());
                    }
                }
            }
            Ok(())
        }
        single => validate_expose_entry(single, &mut seen_ports, &mut seen_ranges),
    }
}

/// Lean structural and cross-field validator matching @nosana/types 3.2.4 validateJobDefinition.
pub fn validate_job_definition(input: &Value) -> Result<(), String> {
    let root = input
        .as_object()
        .ok_or_else(|| "job_definition must be an object".to_owned())?;
    for key in root.keys() {
        if !ALLOWED_TOP_KEYS.contains(&key.as_str()) {
            return Err(format!("$input.{key}: unexpected property"));
        }
    }
    if root.get("version").and_then(Value::as_str).is_none() {
        return Err("$input.version: expected string".to_owned());
    }
    if let Some(job_type) = root.get("type")
        && !job_type.is_string()
    {
        return Err("$input.type: expected string".to_owned());
    }
    if let Some(stay_alive) = root.get("stay_alive")
        && !stay_alive.is_boolean()
    {
        return Err("$input.stay_alive: expected boolean".to_owned());
    }
    for obj_key in ["logistics", "ssh", "meta", "global", "volumes"] {
        if let Some(field) = root.get(obj_key)
            && !field.is_object()
        {
            return Err(format!("$input.{obj_key}: expected object"));
        }
    }
    if let Some(deployment_id) = root.get("deployment_id")
        && !deployment_id.is_string()
    {
        return Err("$input.deployment_id: expected string".to_owned());
    }

    let ops = root
        .get("ops")
        .and_then(Value::as_array)
        .ok_or_else(|| "$input.ops: expected array".to_owned())?;

    let mut seen_ids = HashSet::with_capacity(ops.len());
    for (op_index, operation) in ops.iter().enumerate() {
        let op_obj = operation
            .as_object()
            .ok_or_else(|| format!("$input.ops[{op_index}]: expected object"))?;
        let op_id = op_obj
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("$input.ops[{op_index}].id: expected string"))?;
        if op_id.contains(' ') || op_id.contains('.') {
            return Err(format!(
                "$input.ops[{op_index}].id: must not contain spaces or full stops"
            ));
        }
        if !seen_ids.insert(op_id) {
            return Err(format!("$input.ops[{op_index}].id: duplicate id \"{op_id}\""));
        }
        let op_type = op_obj
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("$input.ops[{op_index}].type: expected string"))?;
        let args = op_obj
            .get("args")
            .and_then(Value::as_object)
            .ok_or_else(|| format!("$input.ops[{op_index}].args: expected object"))?;

        match op_type {
            "container/run" => {
                let image = args
                    .get("image")
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("$input.ops[{op_index}].args.image: expected string"))?;
                if image.is_empty() {
                    return Err(format!("$input.ops[{op_index}].args.image: must not be empty"));
                }
                if args.get("gpu").and_then(Value::as_bool) == Some(true)
                    && args.get("trusted_execution_env").is_some()
                {
                    return Err(format!(
                        "$input.ops[{op_index}].args: cannot set both gpu and trusted_execution_env"
                    ));
                }
                if let Some(expose) = args.get("expose") {
                    validate_expose(expose).map_err(|reason| {
                        format!("$input.ops[{op_index}].args.expose: {reason}")
                    })?;
                }
                if let Some(volumes) = args.get("volumes") {
                    let volume_list = volumes.as_array().ok_or_else(|| {
                        format!("$input.ops[{op_index}].args.volumes: expected array")
                    })?;
                    for (vol_index, volume) in volume_list.iter().enumerate() {
                        let vol_obj = volume.as_object().ok_or_else(|| {
                            format!("$input.ops[{op_index}].args.volumes[{vol_index}]: expected object")
                        })?;
                        let dest = vol_obj
                            .get("dest")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                format!(
                                    "$input.ops[{op_index}].args.volumes[{vol_index}].dest: expected string"
                                )
                            })?;
                        if !dest.starts_with('/') {
                            return Err(format!(
                                "$input.ops[{op_index}].args.volumes[{vol_index}].dest: must be an absolute path"
                            ));
                        }
                        if vol_obj.get("name").and_then(Value::as_str).is_none() {
                            return Err(format!(
                                "$input.ops[{op_index}].args.volumes[{vol_index}].name: expected string"
                            ));
                        }
                    }
                }
            }
            "container/create-volume" => {
                if args.get("name").and_then(Value::as_str).is_none() {
                    return Err(format!("$input.ops[{op_index}].args.name: expected string"));
                }
            }
            "vm/run" | "cvm/run" => {
                if args.get("image").and_then(Value::as_str).is_none() {
                    return Err(format!("$input.ops[{op_index}].args.image: expected string"));
                }
                if let Some(expose) = args.get("expose") {
                    validate_expose(expose).map_err(|reason| {
                        format!("$input.ops[{op_index}].args.expose: {reason}")
                    })?;
                }
            }
            other => {
                return Err(format!(
                    "$input.ops[{op_index}].type: unsupported operation type \"{other}\""
                ));
            }
        }
    }
    Ok(())
}

/// Produce a deterministic canonical JSON string with sorted object keys for request hashing.
pub fn canonical_json(value: &Value) -> String {
    let mut output = String::new();
    write_canonical_json(value, &mut output);
    output
}

fn write_canonical_json(value: &Value, output: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            output.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key).unwrap_or_default());
                output.push(':');
                if let Some(entry_value) = map.get(key) {
                    write_canonical_json(entry_value, output);
                }
            }
            output.push('}');
        }
        Value::Array(items) => {
            output.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                write_canonical_json(item, output);
            }
            output.push(']');
        }
        primitive => output.push_str(&serde_json::to_string(primitive).unwrap_or_default()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn matches_mainnet_signoff_endpoint_url() {
        let job_def = json!({
            "version": "0.1",
            "type": "container",
            "ops": [{ "type": "container/run", "id": "nginx", "args": { "image": "nginx", "expose": 80 } }]
        });
        let endpoints = derive_service_endpoints(
            &job_def,
            "2QBkNYeFY7wrfai5M7Wassy3mymTokFZTuAPiFCkU175",
            "node.k8s.prd.nos.ci",
        );
        assert_eq!(endpoints.len(), 1);
        assert_eq!(
            endpoints[0].url,
            "https://42YDVK63cc1kb2PBQ2NFPzEdFGiyqtaG4z29J1Kybsru.node.k8s.prd.nos.ci"
        );
    }

    #[test]
    fn validates_job_definitions_and_rejects_conflicts() {
        let valid = json!({
            "version": "0.1",
            "type": "container",
            "ops": [{ "type": "container/run", "id": "nginx", "args": { "image": "nginx", "expose": 80 } }]
        });
        assert!(validate_job_definition(&valid).is_ok());

        let duplicate_id = json!({
            "version": "0.1",
            "ops": [
                { "type": "container/run", "id": "dup", "args": { "image": "nginx" } },
                { "type": "container/run", "id": "dup", "args": { "image": "alpine" } }
            ]
        });
        assert!(validate_job_definition(&duplicate_id).is_err());

        let gpu_tee = json!({
            "version": "0.1",
            "ops": [
                { "type": "container/run", "id": "tee", "args": { "image": "nginx", "gpu": true, "trusted_execution_env": {} } }
            ]
        });
        assert!(validate_job_definition(&gpu_tee).is_err());
    }
}

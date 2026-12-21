use std::collections::HashMap;
use std::sync::Mutex;

pub const REQUESTS_PER_WINDOW: u64 = 60;
pub const RATE_WINDOW_MS: u64 = 60_000;
pub const MAX_TRACKED_CLIENTS: usize = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateDecision {
    pub allowed: bool,
    pub retry_after_seconds: u64,
}

/// Pure GCRA transition for one client bucket (ITU-T I.371).
pub fn evaluate_gcra(
    previous_spent_at_ms: Option<u64>,
    now_ms: u64,
    interval_ms: u64,
    window_ms: u64,
) -> (RateDecision, Option<u64>) {
    let base_ms = previous_spent_at_ms.unwrap_or(now_ms).max(now_ms);
    let next_spent_at_ms = base_ms.saturating_add(interval_ms);
    let wait_horizon_ms = now_ms.saturating_add(window_ms);
    if next_spent_at_ms > wait_horizon_ms {
        let excess_ms = next_spent_at_ms - wait_horizon_ms;
        let retry_after_seconds = excess_ms.div_ceil(1000).max(1);
        return (
            RateDecision {
                allowed: false,
                retry_after_seconds,
            },
            None,
        );
    }
    (
        RateDecision {
            allowed: true,
            retry_after_seconds: 0,
        },
        Some(next_spent_at_ms),
    )
}

/// Extract the client key from an optional X-Forwarded-For header when behind a trusted proxy.
/// Uses the rightmost entry appended by the trusted proxy rather than the spoofable leftmost value.
pub fn select_client_ip(
    trust_proxy: bool,
    forwarded_for_header: Option<&str>,
    peer_ip: Option<&str>,
) -> String {
    if trust_proxy
        && let Some(header_value) = forwarded_for_header
        && let Some(proxy_appended_ip) = header_value
            .rsplit(',')
            .map(str::trim)
            .find(|segment| !segment.is_empty())
    {
        return proxy_appended_ip.to_owned();
    }
    peer_ip.unwrap_or("unknown").to_owned()
}

pub struct RateLimiter {
    interval_ms: u64,
    window_ms: u64,
    max_tracked_clients: usize,
    allowance_by_client: Mutex<HashMap<String, u64>>,
}

impl RateLimiter {
    pub fn new(requests_per_window: u64, window_ms: u64, max_tracked_clients: usize) -> Self {
        let interval_ms = (window_ms / requests_per_window.max(1)).max(1);
        Self {
            interval_ms,
            window_ms,
            max_tracked_clients: max_tracked_clients.max(1),
            allowance_by_client: Mutex::new(HashMap::new()),
        }
    }

    pub fn default_limiter() -> Self {
        Self::new(REQUESTS_PER_WINDOW, RATE_WINDOW_MS, MAX_TRACKED_CLIENTS)
    }

    #[cfg(test)]
    pub fn tracked_clients(&self) -> usize {
        self.allowance_by_client
            .lock()
            .map(|guard| guard.len())
            .unwrap_or(0)
    }

    pub fn check(&self, client_key: &str, now_ms: u64) -> RateDecision {
        let mut table = match self.allowance_by_client.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let previous = table.get(client_key).copied();
        let (decision, updated_spent_at) =
            evaluate_gcra(previous, now_ms, self.interval_ms, self.window_ms);
        if let Some(next_spent_at_ms) = updated_spent_at {
            if previous.is_none() && table.len() >= self.max_tracked_clients {
                Self::evict_capacity(&mut table, now_ms, self.max_tracked_clients);
            }
            table.insert(client_key.to_owned(), next_spent_at_ms);
        }
        decision
    }

    /// Prune idle buckets first; if still full, evict the entries with the smallest spent_at_ms
    /// (closest to idle) instead of wiping active abusers' buckets.
    fn evict_capacity(table: &mut HashMap<String, u64>, now_ms: u64, max_clients: usize) {
        table.retain(|_key, spent_at_ms| *spent_at_ms > now_ms);
        if table.len() < max_clients {
            return;
        }
        let evict_count = (max_clients / 10).max(1);
        let mut entries: Vec<(u64, String)> = table
            .iter()
            .map(|(client_key, spent_at_ms)| (*spent_at_ms, client_key.clone()))
            .collect();
        entries.sort_unstable_by_key(|(spent_at_ms, _client_key)| *spent_at_ms);
        for (_spent_at_ms, victim_key) in entries.into_iter().take(evict_count) {
            table.remove(&victim_key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn trust_proxy_reads_rightmost_proxy_appended_ip_not_spoofed_leftmost() {
        assert_eq!(
            select_client_ip(true, Some("1.2.3.4, 203.0.113.9"), Some("127.0.0.1")),
            "203.0.113.9"
        );
        assert_eq!(
            select_client_ip(false, Some("1.2.3.4, 203.0.113.9"), Some("198.51.100.7")),
            "198.51.100.7"
        );
    }

    #[test]
    fn capacity_eviction_preserves_rate_limited_abuser() {
        let limiter = RateLimiter::new(2, 60_000, 4);
        assert!(limiter.check("abuser", 0).allowed);
        assert!(limiter.check("abuser", 0).allowed);
        assert!(!limiter.check("abuser", 0).allowed);
        for index in 0..10 {
            let _ = limiter.check(&format!("bot-{index}"), 0);
        }
        assert!(limiter.tracked_clients() <= 4);
        assert!(!limiter.check("abuser", 0).allowed);
    }

    proptest! {
        #[test]
        fn enforces_gcra_burst_and_window_bounds(
            requests in prop::collection::vec((0u8..3u8, 0u64..20_000u64), 0..150)
        ) {
            let limit = 6u64;
            let window_ms = 60_000u64;
            let limiter = RateLimiter::new(limit, window_ms, 100);
            let mut allowed_by_client: [Vec<u64>; 3] = [Vec::new(), Vec::new(), Vec::new()];
            let mut now_ms = 1_000_000u64;
            for (client_idx, gap_ms) in requests {
                now_ms += gap_ms;
                let client_name = format!("c{client_idx}");
                if limiter.check(&client_name, now_ms).allowed {
                    allowed_by_client[usize::from(client_idx)].push(now_ms);
                }
            }
            for times in &allowed_by_client {
                for &window_start in times {
                    let in_window = times
                        .iter()
                        .filter(|&&timestamp| timestamp >= window_start && timestamp < window_start + window_ms)
                        .count();
                    let at_instant = times
                        .iter()
                        .filter(|&&timestamp| timestamp == window_start)
                        .count();
                    prop_assert!(in_window <= (2 * limit - 1) as usize);
                    prop_assert!(at_instant <= limit as usize);
                }
            }
        }

        #[test]
        fn tracked_clients_never_exceeds_cap(
            requests in prop::collection::vec(("[a-z0-9]{1,5}", 0u64..5_000u64), 0..250)
        ) {
            let limiter = RateLimiter::new(6, 60_000, 20);
            let mut now_ms = 0u64;
            for (client_key, gap_ms) in requests {
                now_ms += gap_ms;
                let _ = limiter.check(&client_key, now_ms);
                prop_assert!(limiter.tracked_clients() <= 20);
            }
        }
    }
}

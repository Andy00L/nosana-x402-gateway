use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

#[derive(Debug, Clone, Copy)]
pub struct FreshnessPolicy {
    pub fresh_for: Duration,
    pub servable_for: Duration,
}

#[derive(Debug)]
pub struct VersionedValue<Value> {
    pub value: Arc<Value>,
    pub generation: u64,
    pub started_at: Instant,
}

impl<Value> Clone for VersionedValue<Value> {
    fn clone(&self) -> Self {
        Self {
            value: Arc::clone(&self.value),
            generation: self.generation,
            started_at: self.started_at,
        }
    }
}

struct CacheState<Value> {
    cached: Option<VersionedValue<Value>>,
    in_flight: Option<broadcast::Sender<Result<VersionedValue<Value>, String>>>,
    next_generation: u64,
}

/// Stale-while-revalidate single-flight cache.
/// Stamps loaded_at at load start (not completion) so a slow read never looks fresher than it is.
pub struct RefreshingValue<Value> {
    policy: FreshnessPolicy,
    state: Arc<Mutex<CacheState<Value>>>,
}

impl<Value: Send + Sync + 'static> RefreshingValue<Value> {
    pub fn new(policy: FreshnessPolicy) -> Self {
        Self {
            policy,
            state: Arc::new(Mutex::new(CacheState {
                cached: None,
                in_flight: None,
                next_generation: 1,
            })),
        }
    }

    pub async fn get<Loader, LoadFuture>(
        &self,
        load_value: Loader,
    ) -> Result<VersionedValue<Value>, String>
    where
        Loader: FnOnce() -> LoadFuture + Send + 'static,
        LoadFuture: Future<Output = Result<Value, String>> + Send + 'static,
    {
        let now = Instant::now();
        let (stale_to_return, existing_receiver, start_sender) = {
            let mut guard = match self.state.lock() {
                Ok(locked) => locked,
                Err(poisoned) => poisoned.into_inner(),
            };
            if let Some(entry) = guard.cached.clone() {
                let age = now.saturating_duration_since(entry.started_at);
                if age < self.policy.fresh_for {
                    return Ok(entry);
                }
                if age < self.policy.servable_for {
                    let trigger_sender = if guard.in_flight.is_none() {
                        let (sender, _rx) = broadcast::channel(1);
                        guard.in_flight = Some(sender.clone());
                        Some(sender)
                    } else {
                        None
                    };
                    (Some(entry), None, trigger_sender)
                } else if let Some(sender) = &guard.in_flight {
                    (None, Some(sender.subscribe()), None)
                } else {
                    let (sender, receiver) = broadcast::channel(1);
                    guard.in_flight = Some(sender.clone());
                    (None, Some(receiver), Some(sender))
                }
            } else if let Some(sender) = &guard.in_flight {
                (None, Some(sender.subscribe()), None)
            } else {
                let (sender, receiver) = broadcast::channel(1);
                guard.in_flight = Some(sender.clone());
                (None, Some(receiver), Some(sender))
            }
        };

        if let Some(sender) = start_sender {
            let state_arc = Arc::clone(&self.state);
            let started_at = Instant::now();
            tokio::spawn(async move {
                let outcome = load_value().await;
                let final_result = {
                    let mut guard = match state_arc.lock() {
                        Ok(locked) => locked,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    guard.in_flight = None;
                    match outcome {
                        Ok(fresh_value) => {
                            let generation = guard.next_generation;
                            guard.next_generation = guard.next_generation.saturating_add(1);
                            let versioned = VersionedValue {
                                value: Arc::new(fresh_value),
                                generation,
                                started_at,
                            };
                            guard.cached = Some(versioned.clone());
                            Ok(versioned)
                        }
                        Err(reason) => Err(reason),
                    }
                };
                let _ = sender.send(final_result);
            });
        }

        if let Some(stale_entry) = stale_to_return {
            return Ok(stale_entry);
        }

        match existing_receiver {
            Some(mut receiver) => receiver
                .recv()
                .await
                .unwrap_or_else(|_| Err("cache refresh channel closed".to_owned())),
            None => Err("cache refresh failed to attach".to_owned()),
        }
    }
}

/// Content-addressed TTL cache for verified IPFS pins (skips repeat Pinata calls for identical jobs).
pub struct PinCache {
    ttl: Duration,
    max_entries: usize,
    entries: Mutex<HashMap<[u8; 32], (String, Instant)>>,
}

impl PinCache {
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self {
            ttl,
            max_entries: max_entries.max(1),
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub fn get(&self, content_hash: &[u8; 32]) -> Option<String> {
        let mut table = match self.entries.lock() {
            Ok(locked) => locked,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some((ipfs_hash, stored_at)) = table.get(content_hash) {
            if stored_at.elapsed() < self.ttl {
                return Some(ipfs_hash.clone());
            }
            table.remove(content_hash);
        }
        None
    }

    pub fn insert(&self, content_hash: [u8; 32], ipfs_hash: String) {
        let mut table = match self.entries.lock() {
            Ok(locked) => locked,
            Err(poisoned) => poisoned.into_inner(),
        };
        let now = Instant::now();
        if table.len() >= self.max_entries {
            table.retain(|_key, (_hash, stored_at)| now.saturating_duration_since(*stored_at) < self.ttl);
            if table.len() >= self.max_entries
                && let Some(oldest_key) = table
                    .iter()
                    .min_by_key(|(_key, (_hash, stored_at))| *stored_at)
                    .map(|(key, _value)| *key)
            {
                table.remove(&oldest_key);
            }
        }
        table.insert(content_hash, (ipfs_hash, now));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn concurrent_misses_share_one_load() {
        let cache = Arc::new(RefreshingValue::<u64>::new(FreshnessPolicy {
            fresh_for: Duration::from_secs(10),
            servable_for: Duration::from_secs(60),
        }));
        let load_count = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _caller in 0..32 {
            let cache_ref = Arc::clone(&cache);
            let counter_ref = Arc::clone(&load_count);
            handles.push(tokio::spawn(async move {
                cache_ref
                    .get(move || async move {
                        counter_ref.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        Ok(42)
                    })
                    .await
            }));
        }
        for handle in handles {
            let result = handle.await.expect("join").expect("loaded");
            assert_eq!(*result.value, 42);
        }
        assert_eq!(load_count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn failures_are_never_cached() {
        let cache = RefreshingValue::<u64>::new(FreshnessPolicy {
            fresh_for: Duration::from_secs(10),
            servable_for: Duration::from_secs(60),
        });
        assert!(cache.get(|| async { Err("down".to_owned()) }).await.is_err());
        let ok_entry = cache.get(|| async { Ok(7) }).await.expect("recovered");
        assert_eq!(*ok_entry.value, 7);
    }
}

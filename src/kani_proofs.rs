#[cfg(kani)]
mod proofs {
    use crate::chain::{AvailabilityStatus, decode_queue_bytes, derive_availability};
    use crate::ledger::{
        ALL_PAYMENT_STATUSES, PaymentStatus, StatusTotal, can_transition,
        compute_reconciliation_from_array,
    };
    use crate::pricing::{
        ATOMIC_PER_CENT, compute_quote_amounts, credits_cover_quote_cents, divide_rounding_up,
    };
    use crate::rate_limit::evaluate_gcra;

    #[kani::proof]
    fn verify_divide_rounding_up_exact() {
        let numerator: u32 = kani::any();
        kani::assume(numerator <= 2_400_000);
        let num_u128 = u128::from(numerator);

        let q_60k = divide_rounding_up(num_u128, 60_000);
        let prod_60k = q_60k * 60_000;
        assert!(prod_60k >= num_u128);
        assert!(prod_60k - num_u128 < 60_000);

        let q_600k = divide_rounding_up(num_u128, 600_000);
        let prod_600k = q_600k * 600_000;
        assert!(prod_600k >= num_u128);
        assert!(prod_600k - num_u128 < 600_000);

        assert!(divide_rounding_up(0, 60_000) == 0);
        assert!(divide_rounding_up(1, 0) == 0);
        assert!(divide_rounding_up(u128::MAX, 1) == u128::MAX);
    }

    #[kani::proof]
    fn verify_quote_no_overflow() {
        let micro_usd_per_hour: u64 = kani::any();
        let duration_minutes: u16 = kani::any();
        let markup_bps: u16 = kani::any();
        kani::assume(micro_usd_per_hour >= 1 && micro_usd_per_hour <= 1_000_000_000_000);
        kani::assume(duration_minutes >= 1 && duration_minutes <= 1440);
        kani::assume(markup_bps <= 10_000);

        let micro_u128 = u128::from(micro_usd_per_hour);
        let dur_u128 = u128::from(duration_minutes);
        let bps_u128 = u128::from(markup_bps);
        let base_scaled = micro_u128.checked_mul(dur_u128).expect("base_scaled must not overflow");
        let _exact_scaled = base_scaled
            .checked_mul(10_000 + bps_u128)
            .expect("exact_scaled must not overflow");

        let (nosana_cost, amount) = compute_quote_amounts(
            micro_u128,
            u32::from(duration_minutes),
            u32::from(markup_bps),
        );
        assert!(nosana_cost >= 1_000);
        assert!(amount >= 1);
    }

    #[kani::proof]
    fn verify_credits_cover_exact_cents() {
        let available_cents: u64 = kani::any();
        let required_atomic: u128 = kani::any();
        let floor_cents: u64 = kani::any();
        kani::assume(available_cents <= 1_000_000_000_000);
        kani::assume(floor_cents <= 1_000_000_000_000);
        kani::assume(required_atomic <= 1_000_000_000_000_000_000);

        let covered = credits_cover_quote_cents(u128::from(available_cents), required_atomic, floor_cents);
        let avail_atomic = u128::from(available_cents) * ATOMIC_PER_CENT;
        let floor_atomic = u128::from(floor_cents) * ATOMIC_PER_CENT;
        let expected = avail_atomic >= required_atomic + floor_atomic;
        assert!(covered == expected);
    }

    #[kani::proof]
    fn verify_gcra_bounds_and_panic_freedom() {
        let has_prev: bool = kani::any();
        let prev_val: u64 = kani::any();
        let now_ms: u64 = kani::any();
        let interval_ms: u64 = kani::any();
        let window_ms: u64 = kani::any();
        kani::assume(interval_ms >= 1 && interval_ms <= 60_000);
        kani::assume(window_ms >= interval_ms && window_ms <= 3_600_000);
        kani::assume(now_ms <= u64::MAX - window_ms - interval_ms);
        kani::assume(prev_val <= u64::MAX - window_ms - interval_ms);

        let prev = if has_prev { Some(prev_val) } else { None };
        let (decision, next_spent) = evaluate_gcra(prev, now_ms, interval_ms, window_ms);
        if decision.allowed {
            let next = next_spent.expect("allowed must yield next timestamp");
            assert!(decision.retry_after_seconds == 0);
            assert!(next <= now_ms + window_ms);
            assert!(next >= now_ms + interval_ms);
        } else {
            assert!(next_spent.is_none());
            assert!(decision.retry_after_seconds >= 1);
        }
    }

    #[kani::proof]
    fn verify_ledger_terminal_isolation() {
        let status_idx: usize = kani::any();
        let target_idx: usize = kani::any();
        kani::assume(status_idx < ALL_PAYMENT_STATUSES.len());
        kani::assume(target_idx < ALL_PAYMENT_STATUSES.len());

        let from = ALL_PAYMENT_STATUSES[status_idx];
        let target = ALL_PAYMENT_STATUSES[target_idx];

        if matches!(
            from,
            PaymentStatus::Provisioned | PaymentStatus::Refunded | PaymentStatus::SettleRejected
        ) {
            assert!(!can_transition(from, target));
        }
        if target == PaymentStatus::Provisioned {
            assert!(can_transition(from, target) == (from == PaymentStatus::Settled));
        }
        assert!(!can_transition(from, PaymentStatus::Reserved));
    }

    #[kani::proof]
    fn verify_reconciliation_conservation() {
        let reserved_amt: u64 = kani::any();
        let pending_amt: u64 = kani::any();
        let settled_amt: u64 = kani::any();
        let provisioned_amt: u64 = kani::any();
        let failed_amt: u64 = kani::any();
        let unknown_amt: u64 = kani::any();
        let rejected_amt: u64 = kani::any();
        let refunded_amt: u64 = kani::any();

        let pending_cnt: u32 = kani::any();
        let settled_cnt: u32 = kani::any();
        let failed_cnt: u32 = kani::any();
        let unknown_cnt: u32 = kani::any();

        let mut totals = [StatusTotal::default(); 8];
        totals[PaymentStatus::Reserved.index()] = StatusTotal { count: 1, total_atomic: u128::from(reserved_amt) };
        totals[PaymentStatus::SettlementPending.index()] = StatusTotal { count: u64::from(pending_cnt), total_atomic: u128::from(pending_amt) };
        totals[PaymentStatus::Settled.index()] = StatusTotal { count: u64::from(settled_cnt), total_atomic: u128::from(settled_amt) };
        totals[PaymentStatus::Provisioned.index()] = StatusTotal { count: 1, total_atomic: u128::from(provisioned_amt) };
        totals[PaymentStatus::ProvisionFailed.index()] = StatusTotal { count: u64::from(failed_cnt), total_atomic: u128::from(failed_amt) };
        totals[PaymentStatus::SettleUnknown.index()] = StatusTotal { count: u64::from(unknown_cnt), total_atomic: u128::from(unknown_amt) };
        totals[PaymentStatus::SettleRejected.index()] = StatusTotal { count: 1, total_atomic: u128::from(rejected_amt) };
        totals[PaymentStatus::Refunded.index()] = StatusTotal { count: 1, total_atomic: u128::from(refunded_amt) };

        let recon = compute_reconciliation_from_array(&totals);
        assert!(recon.credits_spent_atomic == u128::from(provisioned_amt));
        assert!(recon.refunded_atomic == u128::from(refunded_amt));
        assert!(
            recon.custodial_float_atomic
                == u128::from(pending_amt)
                    + u128::from(settled_amt)
                    + u128::from(failed_amt)
                    + u128::from(unknown_amt)
        );
        assert!(
            recon.usdc_in_atomic
                == recon.credits_spent_atomic + recon.custodial_float_atomic + recon.refunded_atomic
        );
        assert!(
            recon.refund_owed_count
                == u64::from(pending_cnt)
                    + u64::from(settled_cnt)
                    + u64::from(failed_cnt)
                    + u64::from(unknown_cnt)
        );
    }

    #[kani::proof]
    fn verify_queue_slice_decoding() {
        let bytes: [u8; 5] = kani::any();
        let decoded = decode_queue_bytes(&bytes).expect("5 bytes always decode");
        let queue_type = bytes[0];
        let queue_length = u32::from_le_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
        assert!(decoded == derive_availability(queue_type, queue_length));
        assert!((decoded.status == AvailabilityStatus::NodesAvailable) == (queue_type == 1 && queue_length > 0));
    }
}

use agent_net_core::{Config, Connection, PacketError, RecoveryPolicy};
use agent_net_sim::{CorePeer, LinkProfile, Peer, Rng, Shifted, Workload, random_case, run, run_case, scenarios};

const HARD_SEEDS: [u64; 10] = [643, 910, 2181, 2383, 3052, 179_502, 449_978, 526_708, 558_214, 2_003_576];

fn seed_count() -> u64 {
    std::env::var("AGENT_NET_SEEDS").ok().and_then(|value| value.parse().ok()).unwrap_or(200)
}

fn seed_start() -> u64 {
    std::env::var("AGENT_NET_SEED_START").ok().and_then(|value| value.parse().ok()).unwrap_or(0)
}

#[test]
fn every_seed_delivers_an_intact_ordered_stream() {
    let seeds: Vec<u64> = match std::env::var("AGENT_NET_REPLAY") {
        Ok(value) => vec![value.parse().expect("replay seed")],
        Err(_) => {
            let start = seed_start();
            HARD_SEEDS.into_iter().chain(start..start + seed_count()).collect()
        }
    };
    let mut failures = Vec::new();
    for seed in seeds {
        let case = random_case(seed);
        let outcome = run_case(&case);
        if !outcome.finished || outcome.violation.is_some() || outcome.spurious_wakes > 0 {
            failures.push(format!(
                "seed {seed}: finished={} violation={:?} spurious_wakes={} at {}us\n  config={:?}\n  a={:?}\n  b={:?}\n  workload={:?}\n  states={:?}",
                outcome.finished, outcome.violation, outcome.spurious_wakes, outcome.finish_us, case.config, case.a_link, case.b_link, case.workload, outcome.final_states
            ));
            if failures.len() == 5 {
                break;
            }
        }
    }
    assert!(failures.is_empty(), "{} failing seeds:\n{}", failures.len(), failures.join("\n"));
}

#[test]
fn shifting_the_clock_changes_nothing() {
    for offset in [1u64 << 40, 123_456_789_012_345] {
        for seed in HARD_SEEDS.into_iter().chain([1421, 1899]).chain(0..seed_count()) {
            let mut case = random_case(seed);
            case.config = Config { recovery_policy: [RecoveryPolicy::Auto, RecoveryPolicy::Lean, RecoveryPolicy::Fast][seed as usize % 3], ..case.config };
            let peer = |at: u64| Shifted { peer: CorePeer::new_at(case.config.clone(), at), offset_us: at };
            let base = run(peer(0), peer(0), case.a_link.clone(), case.b_link.clone(), &case.workload, seed);
            let shifted = run(peer(offset), peer(offset), case.a_link.clone(), case.b_link.clone(), &case.workload, seed);
            assert_eq!(base.trace, shifted.trace, "seed {seed} at offset {offset}: finish {} vs {}us, {} vs {} packets", base.finish_us, shifted.finish_us, base.packets, shifted.packets);
        }
    }
}

struct IdleFirst {
    peer: CorePeer,
    idle_until: u64,
}

impl Peer for IdleFirst {
    fn write(&mut self, now_us: u64, data: &[u8]) -> usize {
        if now_us < self.idle_until { 0 } else { self.peer.write(now_us, data) }
    }
    fn read(&mut self, now_us: u64, out: &mut [u8]) -> usize {
        self.peer.read(now_us, out)
    }
    fn input(&mut self, now_us: u64, packet: &[u8]) {
        self.peer.input(now_us, packet)
    }
    fn pump(&mut self, now_us: u64, sink: &mut dyn FnMut(&[u8])) {
        self.peer.pump(now_us, sink)
    }
    fn wake_at(&self) -> Option<u64> {
        let inner = self.peer.wake_at();
        if self.idle_until > 0 { Some(inner.map_or(self.idle_until, |at| at.min(self.idle_until))) } else { inner }
    }
    fn on_wake(&mut self, now_us: u64) {
        if now_us >= self.idle_until {
            self.idle_until = 0;
        }
        self.peer.on_wake(now_us)
    }
    fn buffered(&self) -> usize {
        self.peer.buffered()
    }
    fn is_dead(&self) -> bool {
        self.peer.is_dead()
    }
}

#[test]
fn idle_before_the_first_send_does_not_slow_the_transfer() {
    let scenario = scenarios().into_iter().find(|scenario| scenario.label.starts_with("小队列")).expect("scenario");
    let config = Config { send_window: 512, recv_window: 512, send_buffer_bytes: 4 << 20, ..Config::default() };
    let workload = Workload { a_to_b_bytes: 2 << 20, ..Workload::default() };
    let idle = 66_000;
    let (mut immediate, mut late) = (0u64, 0u64);
    for seed in 1..=16 {
        let peer = |idle_until| IdleFirst { peer: CorePeer::new(config.clone()), idle_until };
        let outcome = run(peer(0), peer(0), scenario.link.clone(), scenario.back.clone(), &workload, seed);
        assert!(outcome.finished, "seed {seed}");
        immediate += outcome.finish_us;
        let outcome = run(peer(idle), peer(0), scenario.link.clone(), scenario.back.clone(), &workload, seed);
        assert!(outcome.finished && outcome.spurious_wakes == 0, "seed {seed}: {outcome:?}");
        late += outcome.finish_us - idle;
    }
    assert!(late * 100 <= immediate * 103, "starting {idle}us late took {late}us in total, starting at once {immediate}us");
}

#[test]
fn same_seed_replays_the_same_run() {
    for seed in [3, 41, 977] {
        let case = random_case(seed);
        let (first, second) = (run_case(&case), run_case(&case));
        assert_eq!(first.trace, second.trace, "seed {seed}");
        assert_eq!(first.wire_bytes, second.wire_bytes, "seed {seed}");
    }
}

#[test]
fn slow_reader_stalls_the_sender_and_recovers() {
    let config = Config { recv_window: 32, send_window: 32, send_buffer_bytes: 64 * 1024, ..Config::default() };
    let link = LinkProfile { delay_us: 20_000, ..LinkProfile::default() };
    let workload = Workload {
        a_to_b_bytes: 1024 * 1024,
        read_pause: Some((10_000, 40_000_000)),
        ..Workload::default()
    };
    let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link.clone(), link, &workload, 1);
    assert!(outcome.finished, "{outcome:?}");
    assert_eq!(outcome.violation, None);
    assert!(outcome.finish_us >= 40_000_000, "the sender did not wait for the reader");
    let bound = config.send_buffer_bytes + 2 * (config.recv_window as usize) * config.max_packet_size;
    assert!(outcome.peak_buffered <= bound, "peak {} over bound {bound}", outcome.peak_buffered);
}

#[test]
fn reopened_window_is_announced_immediately() {
    let config = Config { recv_window: 32, send_window: 32, ..Config::default() };
    let link = LinkProfile { delay_us: 20_000, ..LinkProfile::default() };
    let pause_end = 40_000_000;
    let workload = Workload { a_to_b_bytes: 256 * 1024, read_pause: Some((10_000, pause_end)), ..Workload::default() };
    let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config), link.clone(), link, &workload, 7);
    assert!(outcome.finished, "{outcome:?}");
    assert!(outcome.finish_us < pause_end + 1_000_000, "took {}us after the reader resumed", outcome.finish_us - pause_end);
}

#[test]
fn timeouts_do_not_resend_the_whole_window() {
    let config = Config { send_window: 512, recv_window: 512, ..Config::default() };
    let link = LinkProfile { bits_per_second: 1_000_000, delay_us: 20_000, queue_us: 5_000, ..LinkProfile::default() };
    let payload = 256 * 1024;
    let workload = Workload { a_to_b_bytes: payload, ..Workload::default() };
    let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config), link.clone(), link, &workload, 8);
    assert!(outcome.finished, "{outcome:?}");
    assert!(outcome.wire_bytes < 3 * payload, "{} bytes on the wire for {payload}", outcome.wire_bytes);
}

#[test]
fn segments_beyond_the_window_are_retried_not_lost() {
    let large = Config { recv_window: 512, send_window: 512, ..Config::default() };
    let small = Config { recv_window: 8, send_window: 512, ..Config::default() };
    let link = LinkProfile { delay_us: 5_000, ..LinkProfile::default() };
    let workload = Workload {
        a_to_b_bytes: 256 * 1024,
        read_interval_us: 20_000,
        read_bytes: 4_096,
        ..Workload::default()
    };
    let outcome = run(CorePeer::new(large), CorePeer::new(small), link.clone(), link, &workload, 9);
    assert!(outcome.finished, "{outcome:?}");
    assert_eq!(outcome.violation, None);
}

#[test]
fn outages_recover_or_give_up_within_the_deadline() {
    let config = Config::default();
    let link = |outage: (u64, u64)| LinkProfile { delay_us: 10_000, outages: vec![outage], ..LinkProfile::default() };
    let workload = Workload { a_to_b_bytes: 256 * 1024, ..Workload::default() };

    let short = (5_000, 8_000_000);
    let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link(short), link(short), &workload, 2);
    assert!(outcome.finished, "{outcome:?}");

    let forever = (5_000, u64::MAX);
    let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link(forever), link(forever), &workload, 3);
    assert!(!outcome.finished);
    assert_eq!(outcome.violation, None);
    assert!(outcome.finish_us <= config.dead_after_us + 1_000_000, "gave up at {}us", outcome.finish_us);
}

fn path(bits_per_second: u64, delay_us: u64) -> LinkProfile {
    LinkProfile { bits_per_second, delay_us, jitter_us: 1_000, queue_us: 50_000, ..LinkProfile::default() }
}

fn bulk(link: &LinkProfile, window: u32, bytes: u64, seed: u64) -> agent_net_sim::Outcome {
    let config = Config { send_window: window, recv_window: window, send_buffer_bytes: 4 << 20, ..Config::default() };
    let workload = Workload { a_to_b_bytes: bytes, write_chunk: 4096, ..Workload::default() };
    run(CorePeer::new(config.clone()), CorePeer::new(config), link.clone(), link.clone(), &workload, seed)
}

fn overhead(outcome: &agent_net_sim::Outcome, bytes: u64) -> f64 {
    outcome.wire_bytes as f64 / bytes as f64 - 1.0
}

#[test]
fn random_loss_does_not_collapse_the_rate() {
    let link = LinkProfile { loss: 0.30, ..path(100_000_000, 20_000) };
    let outcome = bulk(&link, 4096, 64 << 20, 11);
    assert!(outcome.finished, "{outcome:?}");
    assert!(outcome.finish_us < 8_000_000, "took {}us", outcome.finish_us);
    assert!(outcome.final_stats[0].expect("stats").bandwidth > 1_000_000);
}

#[test]
fn own_queue_does_not_hide_random_loss() {
    let scenario = agent_net_sim::scenarios().into_iter().find(|scenario| scenario.label.starts_with("跨境")).expect("scenario");
    let config = Config { send_window: 1024, recv_window: 1024, send_buffer_bytes: 16 << 20, ..Config::default() };
    let workload = Workload { a_to_b_bytes: 16 << 20, write_chunk: 4096, ..Workload::default() };
    let (mut total, mut estimate) = (0, 0);
    for seed in 1..=4 {
        let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config.clone()), scenario.link.clone(), scenario.back.clone(), &workload, seed);
        assert!(outcome.finished, "seed {seed}");
        total += outcome.finish_us;
        estimate += outcome.final_stats[0].expect("stats").random_loss_ppm as u64;
    }
    assert!(estimate / 4 >= 85_000, "random loss read as {} ppm", estimate / 4);
    assert!(total <= 24_000_000, "took {total}us in total");
}

#[test]
fn queue_overflow_is_not_mistaken_for_random_loss() {
    let bytes = 2 << 20;
    let link = LinkProfile { queue_us: 10_000, ..path(5_000_000, 30_000) };
    let outcome = bulk(&link, 128, bytes, 12);
    assert!(outcome.finished, "{outcome:?}");
    let stats = outcome.final_stats[0].expect("stats");
    assert!(stats.random_loss_ppm < 100_000, "overflow read as {} ppm random loss", stats.random_loss_ppm);
    assert!(overhead(&outcome, bytes) < 0.45, "overhead {:.3}", overhead(&outcome, bytes));
}

#[test]
fn reordering_is_learned_and_stops_being_retransmitted() {
    let bytes = 2 << 20;
    let link = LinkProfile { reorder: 0.10, reorder_extra_us: 30_000, ..path(100_000_000, 20_000) };
    let outcome = bulk(&link, 128, bytes, 13);
    assert!(outcome.finished, "{outcome:?}");
    let stats = outcome.final_stats[0].expect("stats");
    assert!(stats.retransmitted_segments < 60, "{} retransmissions", stats.retransmitted_segments);
}

#[test]
fn late_packets_are_repaired_like_lost_ones() {
    let bytes = 8 << 20;
    let link = LinkProfile { reorder: 0.10, reorder_extra_us: 30_000, ..path(100_000_000, 20_000) };
    let outcomes: Vec<_> = (1..=4).map(|seed| bulk(&link, 128, bytes, seed)).collect();
    let finish = outcomes.iter().map(|outcome| outcome.finish_us).sum::<u64>() / 4;
    assert!(finish < 2_400_000, "took {finish}us");
}

#[test]
fn clean_paths_carry_no_redundancy() {
    let bytes = 2 << 20;
    let link = LinkProfile { jitter_us: 0, ..path(100_000_000, 20_000) };
    let outcome = bulk(&link, 128, bytes, 14);
    assert!(outcome.finished, "{outcome:?}");
    let stats = outcome.final_stats[0].expect("stats");
    assert_eq!((stats.retransmitted_segments, stats.bundled_segments), (0, 0));
    assert!(overhead(&outcome, bytes) < 0.02, "overhead {:.3}", overhead(&outcome, bytes));

    let bytes = 8 << 20;
    let outcome = bulk(&path(100_000_000, 20_000), 128, bytes, 14);
    assert_eq!(outcome.final_stats[0].expect("stats").parity_packets, 0);
    assert!(overhead(&outcome, bytes) < 0.03, "overhead {:.3}", overhead(&outcome, bytes));

    let config = Config::default();
    let report = agent_net_sim::run_interactive(CorePeer::new(config.clone()), CorePeer::new(config), link.clone(), link, 2_000, 200, 20_000, 14);
    assert!(report.wire_bytes / 2_000 < 260, "{} bytes per message", report.wire_bytes / 2_000);
}

#[test]
fn lost_messages_do_not_wait_for_the_next_one() {
    let link = LinkProfile { loss: 0.05, ..path(100_000_000, 20_000) };
    let config = Config::default();
    let report = agent_net_sim::run_interactive(CorePeer::new(config.clone()), CorePeer::new(config), link.clone(), link.clone(), 2_000, 200, 20_000, 15);
    assert_eq!(report.delivered, report.sent);
    assert!(report.percentile_ms(95.0) < 50.0, "p95 {}", report.percentile_ms(95.0));
    assert!(report.percentile_ms(99.0) < 30.0, "p99 {}", report.percentile_ms(99.0));
    assert!(report.wire_bytes < 4 * 2_000 * 200, "{} wire bytes for 400000 payload bytes", report.wire_bytes);

    let config = Config::for_policy(RecoveryPolicy::Lean);
    let lean = agent_net_sim::run_interactive(CorePeer::new(config.clone()), CorePeer::new(config), link.clone(), link, 2_000, 200, 20_000, 15);
    assert_eq!(lean.delivered, lean.sent);
    assert!(lean.wire_bytes * 4 < report.wire_bytes * 3, "lean {} bytes, auto {} bytes", lean.wire_bytes, report.wire_bytes);
}

#[test]
fn small_messages_stay_covered_on_long_paths() {
    let config = Config::default();
    let link = LinkProfile { loss: 0.005, ..path(100_000_000, 125_000) };
    let mut merged = agent_net_sim::LatencyReport::default();
    for seed in 1..=8 {
        let report = agent_net_sim::run_interactive(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link.clone(), link.clone(), 2_000, 200, 20_000, seed);
        assert_eq!(report.delivered, report.sent);
        merged.samples_us.extend(report.samples_us);
    }
    assert!(merged.percentile_ms(99.0) < 135.0, "p99 {}", merged.percentile_ms(99.0));
    assert!(merged.percentile_ms(99.9) < 135.0, "p99.9 {}", merged.percentile_ms(99.9));

    let link = LinkProfile { loss: 0.05, ..path(100_000_000, 150_000) };
    let mut merged = agent_net_sim::LatencyReport::default();
    for seed in 1..=8 {
        let report = agent_net_sim::run_interactive(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link.clone(), link.clone(), 2_000, 200, 20_000, seed);
        assert_eq!(report.delivered, report.sent);
        merged.samples_us.extend(report.samples_us);
    }
    assert!(merged.percentile_ms(99.0) < 200.0, "p99 {}", merged.percentile_ms(99.0));

    let link = LinkProfile { loss: 0.05, ..path(100_000_000, 150_000) };
    let mut merged = agent_net_sim::LatencyReport::default();
    for seed in 1..=8 {
        let report = agent_net_sim::run_interactive(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link.clone(), link.clone(), 40, 200, 20_000, seed);
        assert_eq!(report.delivered, report.sent);
        merged.samples_us.extend(report.samples_us);
    }
    assert!(merged.percentile_ms(95.0) < 175.0, "p95 {}", merged.percentile_ms(95.0));
}

#[test]
fn repeated_outages_recover_fast() {
    let link = LinkProfile { bits_per_second: 30_000_000, delay_us: 30_000, jitter_us: 10_000, loss: 0.02, burst_every_us: 5_000_000, burst_len_us: 1_000_000, burst_loss: 1.0, queue_us: 100_000, ..LinkProfile::default() };
    let bytes = 8 << 20;
    let finish = (1..=4).map(|seed| bulk(&link, 1024, bytes, seed).finish_us).sum::<u64>() / 4;
    assert!(finish < 4_000_000, "took {finish}us");

    let config = Config::default();
    let mut merged = agent_net_sim::LatencyReport::default();
    for seed in 1..=8 {
        let report = agent_net_sim::run_interactive(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link.clone(), link.clone(), 2_000, 200, 20_000, seed);
        assert_eq!(report.delivered, report.sent);
        merged.samples_us.extend(report.samples_us);
    }
    assert!(merged.percentile_ms(99.0) < 2_000.0, "p99 {}", merged.percentile_ms(99.0));

    let link = LinkProfile { bits_per_second: 15_000_000, delay_us: 40_000, jitter_us: 12_000, loss: 0.04, burst_every_us: 4_000_000, burst_len_us: 400_000, burst_loss: 1.0, queue_us: 120_000, ..LinkProfile::default() };
    let mut merged = agent_net_sim::LatencyReport::default();
    for seed in 1..=16 {
        let report = agent_net_sim::run_interactive(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link.clone(), link.clone(), 2_000, 200, 20_000, seed);
        assert_eq!(report.delivered, report.sent);
        merged.samples_us.extend(report.samples_us);
    }
    assert!(merged.percentile_ms(99.0) < 675.0, "p99 {}", merged.percentile_ms(99.0));
}

#[test]
fn bulk_transfers_do_not_keep_the_queue_full() {
    let bytes = 32 << 20;
    let outcome = bulk(&path(100_000_000, 20_000), 1024, bytes, 16);
    assert!(outcome.finished, "{outcome:?}");
    let stats = outcome.final_stats[0].expect("stats");
    assert!(stats.srtt_us < stats.min_rtt_us * 3 / 2, "srtt {} over min {}", stats.srtt_us, stats.min_rtt_us);
}

#[test]
fn startup_stops_before_overflowing_the_queue() {
    let bytes = 8 << 20;
    let outcome = bulk(&path(100_000_000, 20_000), 2048, bytes, 17);
    assert!(outcome.finished, "{outcome:?}");
    assert!(overhead(&outcome, bytes) < 0.15, "overhead {:.3}", overhead(&outcome, bytes));
}

#[test]
fn window_limited_transfers_refill_immediately() {
    let link = LinkProfile { loss: 0.05, ..path(100_000_000, 20_000) };
    let total: u64 = (1..=8).map(|seed| bulk(&link, 128, 8 << 20, seed)).map(|outcome| outcome.finish_us).sum();
    assert!(total / 8 < 4_000_000, "took {}us on average", total / 8);
}

#[test]
fn late_packets_get_acknowledged() {
    let bytes = 8 << 20;
    let link = LinkProfile { bits_per_second: 50_000_000, delay_us: 90_000, jitter_us: 15_000, loss: 0.08, reorder: 0.03, reorder_extra_us: 40_000, queue_us: 100_000, ..LinkProfile::default() };
    let total: u64 = (1..=4).map(|seed| bulk(&link, 1024, bytes, seed).final_stats[0].expect("stats").retransmitted_segments).sum();
    assert!(total / 4 < 700, "{} retransmissions", total / 4);
}

#[test]
fn long_paths_keep_sending_before_the_first_ack() {
    let bytes = 2 << 20;
    let link = path(20_000_000, 300_000);
    let outcome = bulk(&link, 128, bytes, 31);
    assert!(outcome.finished, "{outcome:?}");
    assert!(outcome.finish_us < 7_450_000, "took {}us", outcome.finish_us);
}

#[test]
fn outage_during_startup_is_not_read_as_a_rate_limit() {
    let bytes = 8 << 20;
    let link = LinkProfile { outages: vec![(100_000, 280_000)], ..path(100_000_000, 20_000) };
    let outcome = bulk(&link, 128, bytes, 32);
    assert!(outcome.finished, "{outcome:?}");
    assert!(outcome.finish_us < 2_285_000, "took {}us", outcome.finish_us);
}

#[test]
fn blocked_windows_are_not_held_up_by_a_lost_retransmission() {
    let link = LinkProfile { loss: 0.30, ..path(100_000_000, 20_000) };
    let total: u64 = (1..=4).map(|seed| bulk(&link, 128, 8 << 20, seed)).map(|outcome| outcome.finish_us).sum();
    assert!(total / 4 < 9_000_000, "took {}us on average", total / 4);
}

#[test]
fn outages_cost_little_traffic_and_recover_quickly() {
    let config = Config::default();
    let bytes = 1 << 20;
    let workload = Workload { a_to_b_bytes: bytes, ..Workload::default() };
    let ends: Vec<u64> = (0..12).map(|step| 20_000_000 + step * 411_000).collect();
    let (mut total_after, mut total_wire) = (0, 0);
    for &end in &ends {
        let link = LinkProfile { bits_per_second: 10_000_000, delay_us: 10_000, queue_us: 50_000, outages: vec![(100_000, end)], ..LinkProfile::default() };
        let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link.clone(), link, &workload, 20);
        assert!(outcome.finished, "{outcome:?}");
        total_after += outcome.finish_us - end;
        total_wire += outcome.wire_bytes;
    }
    let count = ends.len() as u64;
    assert!(total_after / count < 1_300_000, "took {}us after the path returned", total_after / count);
    assert!(total_wire / count < 3 << 20, "{} bytes on the wire", total_wire / count);
}

#[test]
fn short_outages_recover_within_a_few_round_trips() {
    let config = Config::default();
    let workload = Workload { a_to_b_bytes: 256 * 1024, ..Workload::default() };
    let ends: Vec<u64> = (0..12).map(|step| 1_500_000 + step * 137_000).collect();
    let mut total = 0;
    for &end in &ends {
        let link = LinkProfile { bits_per_second: 5_000_000, delay_us: 50_000, queue_us: 50_000, outages: vec![(150_000, end)], ..LinkProfile::default() };
        let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config.clone()), link.clone(), link, &workload, 25);
        assert!(outcome.finished, "{outcome:?}");
        total += outcome.finish_us - end;
    }
    assert!(total / (ends.len() as u64) < 1_150_000, "took {}us on average", total / ends.len() as u64);
}

#[test]
fn rtt_is_learned_even_when_every_packet_times_out_first() {
    let bytes = 8 << 20;
    let link = LinkProfile { loss: 0.01, ..path(20_000_000, 300_000) };
    let outcome = bulk(&link, 1024, bytes, 26);
    assert!(outcome.finished, "{outcome:?}");
    let stats = outcome.final_stats[0].expect("stats");
    assert!(stats.srtt_us > 500_000, "srtt {}", stats.srtt_us);
    assert!(stats.timeout_losses < 200, "{} timeouts", stats.timeout_losses);
    assert!(outcome.finish_us < 12_000_000, "took {}us", outcome.finish_us);
}

#[test]
fn rtt_is_relearned_when_the_path_gets_longer() {
    let link = LinkProfile { wander_us: 60_000, wander_period_us: 32_000_000, outages: vec![(1_000_000, 2_000_000)], ..path(20_000_000, 10_000) };
    let outcome = bulk(&link, 1024, 8 << 20, 27);
    assert!(outcome.finished, "{outcome:?}");
    let stats = outcome.final_stats[0].expect("stats");
    assert!(stats.srtt_us > 130_000, "srtt {}", stats.srtt_us);
    assert!(outcome.finish_us < 8_000_000, "took {}us, {} timeouts, {} spurious", outcome.finish_us, stats.timeout_losses, stats.spurious_losses);
}

#[test]
fn initial_timeout_keeps_the_first_flight_available_for_measurement() {
    let bytes = 256 << 10;
    let link = LinkProfile { jitter_us: 0, ..path(100_000_000, 125_000) };
    let outcome = bulk(&link, 1024, bytes, 71);
    assert!(outcome.finished, "{outcome:?}");
    assert_eq!(outcome.violation, None);
    assert!(outcome.final_stats[0].expect("stats").srtt_us >= 250_000);
    assert!(outcome.wire_bytes < bytes * 103 / 100, "{} wire bytes for {bytes} payload bytes", outcome.wire_bytes);
}

#[test]
fn rate_limiters_are_found_without_any_rtt_signal() {
    let bytes = 16 << 20;
    let link = LinkProfile { bits_per_second: 1_000_000_000, delay_us: 45_000, jitter_us: 5_000, queue_us: 20_000, bucket_bytes_per_second: 708_000, bucket_depth_bytes: 600_000, ..LinkProfile::default() };
    let outcome = bulk(&link, 1024, bytes, 21);
    assert!(outcome.finished, "{outcome:?}");
    let stats = outcome.final_stats[0].expect("stats");
    assert!(stats.rate_limits_found > 0, "never found the limit");
    assert!(overhead(&outcome, bytes) < 0.6, "overhead {:.3}", overhead(&outcome, bytes));
    assert!(outcome.finish_us < 26_000_000, "took {}us", outcome.finish_us);
}

#[test]
fn rate_limited_loss_is_not_read_as_random() {
    let bytes = 16 << 20;
    let link = LinkProfile { bits_per_second: 1_000_000_000, delay_us: 45_000, jitter_us: 5_000, queue_us: 20_000, bucket_bytes_per_second: 708_000, bucket_depth_bytes: 600_000, ..LinkProfile::default() };
    let outcome = bulk(&link, 128, bytes, 22);
    assert!(outcome.finished, "{outcome:?}");
    let stats = outcome.final_stats[0].expect("stats");
    assert!(stats.random_loss_ppm < 50_000, "read as {} ppm random loss", stats.random_loss_ppm);
    assert!(stats.bundled_segments < 500, "{} duplicates", stats.bundled_segments);
    assert!(overhead(&outcome, bytes) < 0.30, "overhead {:.3}", overhead(&outcome, bytes));
}

#[test]
fn small_transfers_do_not_keep_overrunning_a_policer() {
    let bytes = 1 << 20;
    let config = Config { max_packet_size: 1400, send_packet_size: 1310, send_window: 8192, recv_window: 8192, send_buffer_bytes: 24 << 20, ..Config::for_policy(RecoveryPolicy::Auto) };
    let data = LinkProfile { bits_per_second: 1_000_000_000, delay_us: 45_000, jitter_us: 500, queue_us: 20_000, bucket_bytes_per_second: 700_000, bucket_depth_bytes: 64_000, ..LinkProfile::default() };
    let ack = LinkProfile { bucket_bytes_per_second: 0, bucket_depth_bytes: 0, ..data.clone() };
    let workload = Workload { a_to_b_bytes: bytes, write_chunk: 65536, ..Workload::default() };
    let wire: u64 = (1..=4)
        .map(|seed| {
            let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config.clone()), data.clone(), ack.clone(), &workload, seed);
            assert!(outcome.finished, "seed {seed}: {outcome:?}");
            outcome.wire_bytes
        })
        .sum();
    let ratio = wire as f64 / (4 * bytes) as f64;
    assert!(ratio < 6.0, "sent {ratio:.2}x the payload on the wire");
}

#[test]
fn jitter_is_not_counted_as_holes() {
    let link = LinkProfile { bits_per_second: 20_000_000, delay_us: 35_000, jitter_us: 20_000, loss: 0.015, queue_us: 200_000, ..LinkProfile::default() };
    let finish = (1..=4).map(|seed| bulk(&link, 128, 8 << 20, seed).finish_us).sum::<u64>() / 4;
    assert!(finish < 5_200_000, "took {finish}us");
}

#[test]
fn parity_recovers_losses_without_a_round_trip() {
    let link = LinkProfile { loss: 0.01, ..path(100_000_000, 20_000) };
    let outcomes: Vec<_> = (1..=4).map(|seed| bulk(&link, 128, 8 << 20, seed)).collect();
    let stat = |pick: fn(&agent_net_core::Stats) -> u64, side: usize| outcomes.iter().map(|outcome| pick(&outcome.final_stats[side].expect("stats"))).sum::<u64>() / 4;
    let finish = outcomes.iter().map(|outcome| outcome.finish_us).sum::<u64>() / 4;
    assert!(stat(|s| s.recovered_segments, 1) >= 50, "recovered {}", stat(|s| s.recovered_segments, 1));
    assert!(stat(|s| s.retransmitted_segments, 0) < 8, "{} retransmissions", stat(|s| s.retransmitted_segments, 0));
    assert!(finish < 2_300_000, "took {finish}us");

    let link = LinkProfile { loss: 0.05, ..path(100_000_000, 20_000) };
    let total: u64 = (1..=4).map(|seed| bulk(&link, 128, 8 << 20, seed).final_stats[0].expect("stats").retransmitted_segments).sum();
    assert!(total / 4 < 120, "{} retransmissions", total / 4);
}

#[test]
fn parity_share_stays_close_to_the_loss_rate() {
    let bytes = 8 << 20;
    for (window, loss, finish_limit, overhead_limit) in [(128, 0.05, 2_110_000, 1.30), (128, 0.30, 2_800_000, 1.30), (1024, 0.05, 1_100_000, 0.13), (1024, 0.30, 1_700_000, 1.20)] {
        let link = LinkProfile { loss, ..path(100_000_000, 20_000) };
        let outcomes: Vec<_> = (1..=4).map(|seed| bulk(&link, window, bytes, seed)).collect();
        let finish = outcomes.iter().map(|outcome| outcome.finish_us).sum::<u64>() / 4;
        let cost = outcomes.iter().map(|outcome| overhead(outcome, bytes)).sum::<f64>() / 4.0;
        assert!(finish < finish_limit, "window {window} loss {loss}: took {finish}us");
        assert!(cost < overhead_limit, "window {window} loss {loss}: overhead {cost:.3}");
    }
}

#[test]
fn parity_is_not_starved_by_piggybacked_acks() {
    let config = Config::default();
    let link = LinkProfile { loss: 0.01, ..path(100_000_000, 20_000) };
    let workload = Workload { a_to_b_bytes: 2 << 20, b_to_a_bytes: 2 << 20, write_chunk: 4096, ..Workload::default() };
    let outcome = run(CorePeer::new(config.clone()), CorePeer::new(config), link.clone(), link, &workload, 27);
    assert!(outcome.finished, "{outcome:?}");
    assert_eq!(outcome.violation, None);
    assert!(outcome.final_stats[0].expect("stats").parity_packets > 0, "parity never sent");
}

#[test]
fn window_probe_waits_when_an_ack_fills_the_packet() {
    let config = Config { max_packet_size: 17, send_window: 8, recv_window: 1, ..Config::default() };
    let mut sender = Connection::new(config.clone(), 0);
    let mut receiver = Connection::new(config.clone(), 0);
    assert!(sender.send(0, &[7u8; 64]) > 0);

    let data = packet_with(&config, &mut sender, 0);
    receiver.on_packet(1_000, &data).expect("valid data");
    receiver.tick(10_000);
    let ack = packet_with(&config, &mut receiver, 10_000);
    sender.on_packet(11_000, &ack).expect("valid ack");
    let mut out = vec![0u8; config.max_packet_size];
    while sender.poll_transmit(11_000, &mut out).is_some() {}
    sender.tick(12_000);
    sender.tick(config.probe_initial_us + 20_000);

    assert!(receiver.send(config.probe_initial_us, b"reply") > 0);
    let reply = packet_with(&config, &mut receiver, config.probe_initial_us + 20_000);
    sender.on_packet(config.probe_initial_us + 21_000, &reply).expect("valid data");

    let mut sent = 0;
    while sender.poll_transmit(config.probe_initial_us + 22_000, &mut out).is_some() {
        sent += 1;
        assert!(sent < 8, "packet loop did not stop");
    }
    assert!(sent >= 2, "the ack and the probe need a packet each, sent {sent}");
}

#[test]
fn parity_with_an_impossible_length_is_ignored() {
    for high_byte in [0xFF, 0x7F] {
        let config = Config::default();
        let mut sender = Connection::new(config.clone(), 0);
        let mut receiver = Connection::new(config.clone(), 0);
        assert_eq!(sender.send(0, b"payload"), 7);
        let data = packet_with(&config, &mut sender, 0);
        receiver.on_packet(1_000, &data).expect("valid data");

        let mut forged = vec![0xA0, 0, 1, 4, 0, 0, 2, 0, high_byte, 0xFF];
        forged.extend_from_slice(&[0x11; 32]);
        receiver.on_packet(2_000, &forged).expect("well-formed frame");
        assert_eq!(receiver.stats().recovered_segments, 0);
        let mut out = [0u8; 64];
        assert_eq!(receiver.recv(3_000, &mut out), 7, "stream gained bytes it never received");
    }
}

#[test]
fn forged_parity_never_panics_or_grows_memory() {
    let config = Config { recv_window: 64, send_window: 64, ..Config::default() };
    let bound = config.send_buffer_bytes + 2 * (config.recv_window as usize) * config.max_packet_size;
    let mut rng = Rng::new(0xFEC);
    let mut buffer = vec![0u8; config.max_packet_size];
    let mut drain = [0u8; 4096];
    let (mut parity_frames, mut recovered) = (0u64, 0u64);
    for episode in 0..seed_count() {
        let mut sender = Connection::new(config.clone(), 0);
        let mut victim = Connection::new(config.clone(), 0);
        let mut now = 0;
        let mut number = 1 << 16;
        let chunk = vec![episode as u8; 1 + rng.below(1300) as usize];
        for _ in 0..64 {
            sender.send(now, &chunk);
        }
        while let Some(size) = sender.poll_transmit(now, &mut buffer) {
            now += 100;
            if rng.below(5) != 0 {
                let _ = victim.on_packet(now, &buffer[..size]);
            }
        }
        for _ in 0..64 {
            now += 100;
            number += 1;
            let mut forged = packet_header(number as u32);
            forged.push(4);
            let first = match rng.below(4) {
                0 => rng.next_u64() as u16,
                _ => rng.below(96) as u16,
            };
            forged.extend_from_slice(&first.to_be_bytes());
            forged.push(2 + rng.below(63) as u8);
            forged.push(rng.below(128) as u8);
            let length: u16 = if rng.below(2) == 0 { rng.below(32) as u16 } else { rng.next_u64() as u16 };
            forged.extend_from_slice(&length.to_be_bytes());
            let size = 1 + rng.below(config.max_packet_size as u64 - forged.len() as u64 - 1) as usize;
            forged.extend((0..size).map(|_| rng.next_u64() as u8));
            parity_frames += victim.on_packet(now, &forged).is_ok() as u64;
            victim.check_invariants();
            victim.tick(now);
            if rng.below(4) == 0 {
                let _ = victim.recv(now, &mut drain);
            }
            while victim.poll_transmit(now, &mut buffer).is_some() {}
            assert!(victim.buffered_bytes() <= bound, "episode {episode}: {} over {bound}", victim.buffered_bytes());
        }
        recovered += victim.stats().recovered_segments;
    }
    assert!(parity_frames > seed_count() * 32, "only {parity_frames} frames were parsed");
    assert!(recovered > 0, "decoder never ran to completion");
}

#[test]
fn first_flight_measures_the_path() {
    let bytes = 4 << 20;
    let link = LinkProfile { jitter_us: 0, ..path(100_000_000, 20_000) };
    let outcome = bulk(&link, 1024, bytes, 24);
    assert!(outcome.finished, "{outcome:?}");
    assert!(outcome.finish_us < 440_000, "took {}us", outcome.finish_us);

    let link = LinkProfile { loss: 0.05, ..path(100_000_000, 150_000) };
    let finish = (1..=8).map(|seed| bulk(&link, 1024, 8 << 20, seed).finish_us).sum::<u64>() / 8;
    assert!(finish < 2_550_000, "long path took {finish}us");
}

fn packet_with(config: &Config, pump_from: &mut Connection, now: u64) -> Vec<u8> {
    let mut out = vec![0u8; config.max_packet_size];
    let size = pump_from.poll_transmit(now, &mut out).expect("a packet to send");
    out.truncate(size);
    out
}

#[test]
fn acknowledgement_of_unsent_data_is_rejected() {
    let config = Config::default();
    let mut victim = Connection::new(config.clone(), 0);
    let mut peer = Connection::new(config.clone(), 0);
    assert_eq!(victim.send(0, b"payload"), 7);
    let data = packet_with(&config, &mut victim, 0);
    peer.on_packet(1_000, &data).expect("valid data");
    let valid_ack = {
        peer.tick(10_000);
        packet_with(&config, &mut peer, 10_000)
    };

    let mut forged_packet = valid_ack.clone();
    forged_packet[4..7].copy_from_slice(&1000u32.to_be_bytes()[1..]);
    assert_eq!(victim.on_packet(11_000, &forged_packet), Err(PacketError::InvalidAck));
    assert!(victim.has_unacked_data(), "forged ack released data");

    let mut forged_una = valid_ack.clone();
    forged_una[9..12].copy_from_slice(&1000u32.to_be_bytes()[1..]);
    assert_eq!(victim.on_packet(11_000, &forged_una), Err(PacketError::InvalidAck));
    assert!(victim.has_unacked_data(), "forged una released data");

    let mut forged_range = valid_ack[..17].to_vec();
    forged_range[16] = 1;
    forged_range.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF]);
    assert_eq!(victim.on_packet(11_000, &forged_range), Err(PacketError::InvalidAck));
    assert!(victim.has_unacked_data(), "forged range released data");

    victim.on_packet(12_000, &valid_ack).expect("the real ack still works");
    assert!(!victim.has_unacked_data());
}

fn packet_header(packet_number: u32) -> Vec<u8> {
    let [_, high, middle, low] = packet_number.to_be_bytes();
    vec![0xA0 | (high & 0x0F), middle, low]
}

fn crafted_data_packet(packet_number: u32, sn: u32, payload: &[u8]) -> Vec<u8> {
    let mut packet = packet_header(packet_number);
    packet.push(1);
    packet.extend_from_slice(&sn.to_be_bytes());
    packet.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    packet.extend_from_slice(payload);
    packet
}

#[test]
fn packets_of_another_version_are_rejected() {
    let mut victim = Connection::new(Config::default(), 0);
    let mut packet = crafted_data_packet(0, 0, b"payload");
    victim.on_packet(0, &packet).expect("current version");
    packet[0] ^= 0x40;
    assert_eq!(victim.on_packet(0, &packet), Err(PacketError::Malformed));
}

#[test]
fn crafted_flood_cannot_grow_receive_buffers() {
    let config = Config { recv_window: 16, ..Config::default() };
    let mut victim = Connection::new(config.clone(), 0);
    let oversized = crafted_data_packet(0, 0, &vec![1u8; 30_000]);
    assert_eq!(victim.on_packet(0, &oversized), Err(PacketError::Malformed));
    assert_eq!(victim.buffered_bytes(), 0);

    let mut rng = Rng::new(0xF100D);
    let payload = vec![2u8; 1000];
    for number in 0..50_000u32 {
        let sn = rng.below(1 << 31) as u32;
        let _ = victim.on_packet(number as u64, &crafted_data_packet(number, sn, &payload));
        victim.check_invariants();
    }
    let bound = config.recv_window as usize * config.max_packet_size;
    assert!(victim.buffered_bytes() <= bound, "{} over {bound}", victim.buffered_bytes());
}

#[test]
fn hostile_packets_never_panic_or_grow_memory() {
    let config = Config { recv_window: 64, send_window: 64, ..Config::default() };
    let rounds = seed_count() * 20;
    let mut rng = Rng::new(0xF022);
    let mut victim = Connection::new(config.clone(), 0);
    let mut sender = Connection::new(config.clone(), 0);
    let mut buffer = vec![0u8; config.max_packet_size];
    let mut valid: Vec<Vec<u8>> = Vec::new();
    let bound = config.send_buffer_bytes + 2 * (config.recv_window as usize) * config.max_packet_size;
    let mut now = 0u64;

    for round in 0..rounds {
        now += 100;
        if round % 32 == 0 {
            sender.send(now, &[round as u8; 900]);
        }
        sender.tick(now);
        while let Some(size) = sender.poll_transmit(now, &mut buffer) {
            valid.push(buffer[..size].to_vec());
            if valid.len() > 64 {
                valid.remove(0);
            }
        }
        let packet = match rng.below(3) {
            0 => {
                let size = rng.below(1500) as usize;
                (0..size).map(|_| rng.next_u64() as u8).collect::<Vec<u8>>()
            }
            _ if valid.is_empty() => vec![0xA0],
            kind => {
                let mut mutated = valid[rng.below(valid.len() as u64) as usize].clone();
                for _ in 0..1 + rng.below(8) {
                    let index = rng.below(mutated.len() as u64) as usize;
                    mutated[index] = rng.next_u64() as u8;
                }
                if kind == 1 {
                    let keep = rng.below(mutated.len() as u64 + 1) as usize;
                    mutated.truncate(keep);
                }
                mutated
            }
        };
        let _ = victim.on_packet(now, &packet);
        victim.check_invariants();
        victim.tick(now);
        let mut drain = [0u8; 2048];
        let _ = victim.recv(now, &mut drain);
        while victim.poll_transmit(now, &mut buffer).is_some() {}
        assert!(victim.buffered_bytes() <= bound, "round {round}: {} over {bound}", victim.buffered_bytes());
    }
}

#[test]
#[ignore]
fn profile_slowest_seeds() {
    let mut rows: Vec<(u128, u64, u64, u64)> = (0..seed_count())
        .map(|seed| {
            let started = std::time::Instant::now();
            let outcome = run_case(&random_case(seed));
            (started.elapsed().as_millis(), seed, outcome.steps, outcome.finish_us)
        })
        .collect();
    rows.sort_unstable();
    for (ms, seed, steps, finish) in rows.iter().rev().take(5) {
        println!("seed {seed}: {ms}ms steps={steps} finish={}s", finish / 1_000_000);
    }
    println!("total {}ms", rows.iter().map(|row| row.0).sum::<u128>());
}

#[test]
fn recovery_policies_keep_streams_intact_and_make_progress() {
    for policy in [RecoveryPolicy::Lean, RecoveryPolicy::Auto, RecoveryPolicy::Fast] {
        for seed in HARD_SEEDS.into_iter().chain(seed_start()..seed_start() + seed_count().min(1000)) {
            let mut case = random_case(seed);
            case.config.recovery_policy = policy;
            case.config.ack_every = Config::for_policy(policy).ack_every;
            let result = run_case(&case);
            assert!(result.finished && result.violation.is_none() && result.spurious_wakes == 0,
                "policy {policy:?} seed {seed}: {result:?}");
        }
    }
}

#[test]
fn different_recovery_policies_interoperate() {
    for a in [RecoveryPolicy::Lean, RecoveryPolicy::Auto, RecoveryPolicy::Fast] {
        for b in [RecoveryPolicy::Lean, RecoveryPolicy::Auto, RecoveryPolicy::Fast] {
            if a == b { continue; }
            let link = LinkProfile { loss: 0.05, reorder: 0.03, reorder_extra_us: 30_000, ..path(20_000_000, 20_000) };
            let workload = Workload { a_to_b_bytes: 128 << 10, b_to_a_bytes: 96 << 10, ..Workload::default() };
            let result = run(CorePeer::new(Config::for_policy(a)), CorePeer::new(Config::for_policy(b)), link.clone(), link, &workload, 71);
            assert!(result.finished && result.violation.is_none() && result.spurious_wakes == 0,
                "policies {a:?}/{b:?}: {result:?}");
        }
    }
}

use agent_net_core::{BandwidthShare, Config, RecoveryPolicy};
use agent_net_sim::LinkProfile;
use agent_net_sim::share::{Flow, FlowKind, ShareResult, TcpVariant, jain_index, run_shared, run_shared_with_timer};

const WINDOW: u32 = 8192;

fn agent() -> FlowKind {
    FlowKind::AgentNet(Config { max_packet_size: 1400, send_window: WINDOW, recv_window: WINDOW, send_buffer_bytes: WINDOW as usize * 2800, ..Config::for_policy(RecoveryPolicy::Auto) })
}

fn agent_with(bandwidth_share: BandwidthShare) -> FlowKind {
    let FlowKind::AgentNet(config) = agent() else { unreachable!() };
    FlowKind::AgentNet(Config { bandwidth_share, ..config })
}

fn flow(kind: FlowKind, start_us: u64, extra_rtt_us: u64) -> Flow {
    Flow { kind, start_us, extra_rtt_us }
}

fn bottleneck(bits_per_second: u64, rtt_us: u64, bdps: f64) -> LinkProfile {
    LinkProfile { bits_per_second, delay_us: rtt_us / 2, jitter_us: 500, queue_us: (rtt_us as f64 * bdps) as u64, ..LinkProfile::default() }
}

fn share(link: &LinkProfile, flows: &[Flow], seconds: u64, measure_from: u64) -> ShareResult {
    run_shared(link, flows, seconds * 1_000_000, measure_from * 1_000_000, 1)
}

#[test]
fn several_connections_do_not_collapse_the_bottleneck() {
    for (bits, bdps) in [(20_000_000, 0.25), (20_000_000, 1.0), (100_000_000, 0.25)] {
        let flows: Vec<Flow> = (0..4).map(|index| flow(agent(), index * 200_000, 0)).collect();
        let result = share(&bottleneck(bits, 40_000, bdps), &flows, 20, 5);
        assert!(result.loss <= 0.15, "{bits} {bdps}: 丢包 {:.1}%", result.loss * 100.0);
        assert!(result.utilization >= 0.95, "{bits} {bdps}: 利用率 {:.2}", result.utilization);
        assert!(result.rates.iter().all(|&rate| rate >= bits as f64 / 400.0), "{bits} {bdps}: {:?}", result.rates);
    }
}

#[test]
fn late_joiners_do_not_keep_overshooting() {
    let link = bottleneck(100_000_000, 100_000, 0.25);
    let result = share(&link, &[flow(agent(), 0, 0), flow(agent(), 5_000_000, 0)], 25, 10);
    assert!(result.loss <= 0.03, "后来者：丢包 {:.1}%", result.loss * 100.0);
    assert!(jain_index(&result.rates) >= 0.9, "后来者：{:?}", result.rates);
    let flows: Vec<Flow> = (0..4).map(|index| flow(agent(), index * 200_000, 0)).collect();
    let result = share(&link, &flows, 20, 5);
    assert!(result.loss <= 0.05, "四条：丢包 {:.1}%", result.loss * 100.0);
}

#[test]
fn misread_loss_stays_bounded_on_shallow_queues() {
    let flows = [flow(agent(), 0, 0), flow(agent(), 0, 120_000)];
    let result = share(&bottleneck(100_000_000, 100_000, 0.25), &flows, 25, 10);
    assert!(result.loss <= 0.2, "丢包 {:.1}%", result.loss * 100.0);
    let result = share(&bottleneck(100_000_000, 12_000, 0.25), &[flow(agent(), 0, 0), flow(agent(), 0, 0)], 20, 5);
    assert!(result.loss <= 0.1, "往返 12ms：丢包 {:.1}%", result.loss * 100.0);
    let flows: Vec<Flow> = (0..4).map(|index| flow(agent(), index * 200_000, 0)).collect();
    let result = share(&bottleneck(20_000_000, 40_000, 0.1), &flows, 20, 5);
    assert!(result.loss <= 0.1, "四条挤 4 毫秒队列：丢包 {:.1}%", result.loss * 100.0);
    let result = share(&bottleneck(20_000_000, 12_000, 0.25), &flows, 20, 5);
    assert!(result.loss <= 0.1, "四条挤 20M 3 毫秒队列：丢包 {:.1}%", result.loss * 100.0);
}

#[test]
fn hidden_queue_is_not_read_as_random_loss() {
    let flows: Vec<Flow> = (0..4).map(|index| flow(agent(), index * 200_000, 0)).collect();
    let shallow = bottleneck(100_000_000, 12_000, 0.25);
    let rows = [
        ("100M 12ms 3 毫秒队列", shallow.clone(), 1, 0.10, 0.9, 0.0),
        ("100M 12ms 3 毫秒队列 1 毫秒定时器", shallow, 1_000, 0.06, 0.6, 0.0),
        ("20M 40ms 一倍队列 随机丢 10%", LinkProfile { loss: 0.10, ..bottleneck(20_000_000, 40_000, 1.0) }, 1, 1.0, 0.7, 0.85),
    ];
    for (name, link, timer_us, max_loss, min_fairness, min_utilization) in rows {
        let result = run_shared_with_timer(&link, &flows, 20_000_000, 5_000_000, 1, timer_us);
        assert!(result.loss <= max_loss, "{name}: 丢包 {:.1}%", result.loss * 100.0);
        assert!(jain_index(&result.rates) >= min_fairness, "{name}: {:?}", result.rates);
        assert!(result.utilization >= min_utilization, "{name}: 利用率 {:.2}", result.utilization);
    }
}

#[test]
fn bursty_limiter_is_not_read_as_a_hidden_queue() {
    let result = run_shared_with_timer(&limiter(708_000, 45_000, 600_000), &[flow(agent(), 0, 0)], 30_000_000, 10_000_000, 1, 1_000);
    assert!(result.loss <= 0.03, "丢包 {:.2}%", result.loss * 100.0);
}

#[test]
fn coarse_timers_do_not_cap_the_rate() {
    let bucket = LinkProfile { bits_per_second: 1_000_000_000, delay_us: 45_000, jitter_us: 500, queue_us: 20_000, bucket_bytes_per_second: 5_000_000, bucket_depth_bytes: 600_000, ..LinkProfile::default() };
    for (name, link, floor) in [("令牌桶 40M", bucket, 36_000_000.0), ("普通 100M", bottleneck(100_000_000, 40_000, 1.0), 90_000_000.0)] {
        for timer_us in [4_000, 16_000] {
            let rate = run_shared_with_timer(&link, &[flow(agent(), 0, 0)], 15_000_000, 5_000_000, 1, timer_us).rates[0];
            assert!(rate >= floor, "{name} 定时器 {timer_us}us: {:.1} Mbit/s", rate / 1e6);
        }
    }
}

#[test]
fn probing_does_not_get_stuck_on_a_rate_limiter() {
    let link = LinkProfile { bits_per_second: 1_000_000_000, delay_us: 45_000, jitter_us: 500, queue_us: 20_000, bucket_bytes_per_second: 5_000_000, bucket_depth_bytes: 600_000, ..LinkProfile::default() };
    let result = run_shared_with_timer(&link, &[flow(agent(), 0, 0)], 20_000_000, 8_000_000, 1, 1_000);
    assert!(result.loss <= 0.08, "丢包 {:.1}%", result.loss * 100.0);
    assert!(result.rates[0] >= 36_000_000.0, "{:.1} Mbit/s", result.rates[0] / 1e6);
}

#[test]
fn two_connections_share_evenly() {
    let link = bottleneck(100_000_000, 40_000, 1.0);
    let rows = [
        ("一起开始", vec![flow(agent(), 0, 0), flow(agent(), 0, 0)]),
        ("后来加入", vec![flow(agent(), 0, 0), flow(agent(), 5_000_000, 0)]),
        ("往返时间不同", vec![flow(agent(), 0, 0), flow(agent(), 0, 120_000)]),
    ];
    for (name, flows) in rows {
        let result = share(&link, &flows, 25, 10);
        assert!(jain_index(&result.rates) >= 0.9, "{name}: {:?}", result.rates);
        assert!(result.loss <= 0.03, "{name}: 丢包 {:.1}%", result.loss * 100.0);
    }
}

#[test]
fn tcp_and_agent_net_both_get_a_share() {
    for (variant, bits, rtt, bdps, agent_floor, tcp_floor) in [
        (TcpVariant::Cubic, 100_000_000, 40_000, 1.0, 0.3, 0.3),
        (TcpVariant::Reno, 100_000_000, 40_000, 1.0, 0.3, 0.3),
        (TcpVariant::Cubic, 20_000_000, 40_000, 1.0, 0.3, 0.3),
        (TcpVariant::Reno, 20_000_000, 40_000, 0.25, 0.3, 0.3),
        (TcpVariant::Cubic, 100_000_000, 100_000, 0.25, 0.3, 0.05),
        (TcpVariant::Reno, 100_000_000, 100_000, 0.25, 0.3, 0.05),
        (TcpVariant::Cubic, 20_000_000, 40_000, 4.0, 0.05, 0.3),
    ] {
        let flows = [flow(agent(), 0, 0), flow(FlowKind::Tcp(variant), 0, 0)];
        let result = share(&bottleneck(bits, rtt, bdps), &flows, 30, 10);
        let total: f64 = result.rates.iter().sum();
        let (ours, theirs) = (result.rates[0] / total, result.rates[1] / total);
        assert!(ours >= agent_floor && theirs >= tcp_floor, "{variant:?} {bits} {rtt} {bdps}: {:.1} / {:.1} Mbit/s", result.rates[0] / 1e6, result.rates[1] / 1e6);
        assert!(result.utilization >= 0.9, "{variant:?} {bits} {rtt} {bdps}: 利用率 {:.2}", result.utilization);
    }
}

fn limiter(bytes_per_second: u64, delay_us: u64, bucket_depth_bytes: u64) -> LinkProfile {
    LinkProfile { bits_per_second: 1_000_000_000, delay_us, jitter_us: 500, queue_us: 20_000, bucket_bytes_per_second: bytes_per_second, bucket_depth_bytes, ..LinkProfile::default() }
}

#[test]
fn fair_share_splits_the_line_with_tcp() {
    let rows = [
        ("20M 浅队列", bottleneck(20_000_000, 40_000, 0.25), 0.3),
        ("100M 浅队列", bottleneck(100_000_000, 40_000, 0.25), 0.3),
        ("100M 长往返浅队列", bottleneck(100_000_000, 100_000, 0.25), 0.3),
        ("100M 中等队列", bottleneck(100_000_000, 40_000, 1.0), 0.35),
        ("20M 深队列", bottleneck(20_000_000, 40_000, 4.0), 0.25),
        ("限速 5.6M", limiter(708_000, 45_000, 600_000), 0.3),
        ("限速 40M", limiter(5_000_000, 45_000, 600_000), 0.2),
        ("限速 5.6M 短往返", limiter(708_000, 6_000, 30_000), 0.45),
        ("限速 5.6M 短往返深桶", limiter(708_000, 6_000, 600_000), 0.45),
    ];
    for (name, link, least) in rows {
        let flows = [flow(agent_with(BandwidthShare::Fair), 0, 0), flow(FlowKind::TcpDelayedAck(TcpVariant::Cubic), 0, 0)];
        let result = run_shared_with_timer(&link, &flows, 30_000_000, 10_000_000, 1, 1_000);
        let total: f64 = result.rates.iter().sum();
        let (ours, theirs) = (result.rates[0] / total, result.rates[1] / total);
        assert!(ours >= 0.15 && theirs >= least, "{name}: {:.1} / {:.1} Mbit/s", result.rates[0] / 1e6, result.rates[1] / 1e6);
    }
}

#[test]
fn fair_share_fills_an_empty_line_and_full_is_the_default() {
    let alone = |link: &LinkProfile, kind: FlowKind| run_shared_with_timer(link, &[flow(kind, 0, 0)], 20_000_000, 8_000_000, 1, 1_000).rates[0];
    for (name, link) in [("100M", bottleneck(100_000_000, 40_000, 1.0)), ("限速 40M", limiter(5_000_000, 45_000, 600_000)), ("限速 5.6M 短往返", limiter(708_000, 6_000, 30_000))] {
        let (fair, tcp) = (alone(&link, agent_with(BandwidthShare::Fair)), alone(&link, FlowKind::TcpDelayedAck(TcpVariant::Cubic)));
        assert!(fair >= tcp * 0.85, "{name}: {:.1} / {:.1} Mbit/s", fair / 1e6, tcp / 1e6);
    }

    let link = limiter(5_000_000, 45_000, 600_000);
    let against_tcp = |kind: FlowKind| run_shared_with_timer(&link, &[flow(kind, 0, 0), flow(FlowKind::TcpDelayedAck(TcpVariant::Cubic), 0, 0)], 30_000_000, 10_000_000, 1, 1_000).rates[0];
    assert!(against_tcp(agent()) > against_tcp(agent_with(BandwidthShare::Fair)) * 1.3, "默认配置要是全速");
}

#[test]
fn fair_share_takes_an_empty_line_right_away() {
    for (name, link) in [("100M 40ms", bottleneck(100_000_000, 40_000, 1.0)), ("100M 100ms", bottleneck(100_000_000, 100_000, 1.0))] {
        let rate = run_shared_with_timer(&link, &[flow(agent_with(BandwidthShare::Fair), 0, 0)], 3_000_000, 1_000_000, 1, 1_000).rates[0];
        assert!(rate >= 90_000_000.0, "{name}: 第 2、3 秒 {:.1} Mbit/s", rate / 1e6);
    }
}

#[test]
fn fair_share_does_not_take_timeouts_for_congestion() {
    let outages = (1..60).map(|index| (index * 300_000, index * 300_000 + 40_000)).collect();
    let link = LinkProfile { outages, ..bottleneck(100_000_000, 12_000, 1.0) };
    let rate = |kind| run_shared_with_timer(&link, &[flow(kind, 0, 0)], 15_000_000, 5_000_000, 1, 1_000);
    let (fair, full) = (rate(agent_with(BandwidthShare::Fair)), rate(agent()));
    assert!(fair.stats[0].as_ref().expect("agent-net").timeout_losses > 0, "没有制造出超时，测的不是这件事");
    assert!(fair.rates[0] >= full.rates[0] * 0.8, "{:.1} / {:.1} Mbit/s", fair.rates[0] / 1e6, full.rates[0] / 1e6);
}

#[test]
fn fair_share_window_floor_does_not_shrink_with_the_packet() {
    let link = LinkProfile { loss: 0.2, ..bottleneck(10_000_000, 600_000, 0.33) };
    let FlowKind::AgentNet(config) = agent_with(BandwidthShare::Fair) else { unreachable!() };
    let kind = FlowKind::AgentNet(Config { max_packet_size: 64, ..config });
    let rate = run_shared_with_timer(&link, &[flow(kind, 0, 0)], 60_000_000, 10_000_000, 1, 1_000).rates[0];
    assert!(rate >= 15_000.0, "{:.1} kbit/s", rate / 1e3);
}

#[test]
fn fair_share_survives_beside_a_full_speed_connection() {
    let flows = [flow(agent_with(BandwidthShare::Fair), 0, 0), flow(agent(), 0, 0)];
    let result = share(&bottleneck(100_000_000, 40_000, 1.0), &flows, 25, 10);
    assert!(result.rates[0] >= 5_000_000.0 && result.utilization >= 0.95, "{:?}", result.rates);
}

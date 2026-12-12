use agent_net_sim::traversal::{Change, Nat, Report, Scenario, SimAddr, run, scenario};
use agent_net_sim::{LinkProfile, Rng};

const MIB: u64 = 1 << 20;
const PROBES_PER_ROUND: u64 = 4;

fn describe(report: &Report) -> String {
    let sides: Vec<String> = report
        .sides
        .iter()
        .map(|side| {
            format!(
                "direct={} switches={:?} relay={}K direct={}K unanswered={}K probes={} fallbacks={}",
                side.direct_at_end,
                side.switch_times.iter().map(|at| at / 1000).collect::<Vec<_>>(),
                side.relay_bytes / 1024,
                side.direct_bytes / 1024,
                side.unanswered_bytes / 1024,
                side.security.path_probes,
                side.security.fallback_probes
            )
        })
        .collect();
    format!(
        "finished={} at {}ms direct_after={:?} recoveries={:?} violation={:?} spurious={} | A {} | B {}",
        report.finished,
        report.finish_us / 1000,
        report.direct_after_us.map(|at| at / 1000),
        report.recoveries_us,
        report.violation,
        report.spurious_wakes,
        sides[0],
        sides[1]
    )
}

fn wasted_bounded(case: &Scenario, report: &Report) -> bool {
    let rounds = 1 + report.finish_us.checked_div(case.reprobe_us).unwrap_or(0);
    let candidates = 1 + case.same_lan as u64;
    let limit = (rounds * candidates + 1) * PROBES_PER_ROUND * case.config.max_packet_size as u64;
    report.sides.iter().all(|side| side.unanswered_bytes <= limit)
}

#[test]
fn nat_combinations_punch_through_or_stay_on_relay() {
    let cases = [
        ([Nat::Open, Nat::Open], true),
        ([Nat::FullCone, Nat::PortRestricted], true),
        ([Nat::Restricted, Nat::Restricted], true),
        ([Nat::PortRestricted, Nat::PortRestricted], true),
        ([Nat::Symmetric, Nat::FullCone], true),
        ([Nat::Symmetric, Nat::Restricted], true),
        ([Nat::Symmetric, Nat::PortRestricted], false),
        ([Nat::Symmetric, Nat::Symmetric], false),
        ([Nat::UdpBlocked, Nat::Open], false),
    ];
    for (nats, punches) in cases {
        let case = scenario(1, nats, 15_000, 20_000, [4 * MIB, 4 * MIB]);
        let report = run(&case);
        let label = format!("{nats:?}: {}", describe(&report));
        assert!(report.finished && report.spurious_wakes == 0, "{label}");
        assert!(wasted_bounded(&case, &report), "{label}");
        for side in &report.sides {
            assert_eq!(side.direct_at_end, punches, "{label}");
            assert_eq!(side.switches, punches as u32, "{label}");
            if punches {
                let mut seen = std::collections::BTreeSet::new();
                let mut reused = 0;
                for ids in side.connection_ids.values() {
                    reused += seen.intersection(ids).count();
                    seen.extend(ids);
                }
                assert!(reused as u64 <= side.security.connection_id_exhaustions, "unreported id reuse: {label}");
                assert!(side.relay_bytes * 10 < side.relay_bytes + side.direct_bytes, "{label}: more than 10% went over the relay");
            }
        }
        if punches {
            assert!(report.direct_after_us.is_some_and(|at| at <= 150_000), "{label}");
        }
    }
}

#[test]
fn udp_blocked_on_both_sides_carries_everything_over_the_relay() {
    let report = run(&scenario(2, [Nat::UdpBlocked, Nat::UdpBlocked], 15_000, 20_000, [4 * MIB, 4 * MIB]));
    let label = describe(&report);
    assert!(report.finished && report.spurious_wakes == 0, "{label}");
    for side in &report.sides {
        assert_eq!((side.direct_bytes, side.switches, side.direct_at_end), (0, 0, false), "{label}");
    }
}

#[test]
fn same_lan_goes_direct_over_the_local_address() {
    let mut case = scenario(3, [Nat::Symmetric, Nat::Symmetric], 1_000, 30_000, [4 * MIB, 4 * MIB]);
    case.same_lan = true;
    let report = run(&case);
    let label = describe(&report);
    assert!(report.finished && report.spurious_wakes == 0 && wasted_bounded(&case, &report), "{label}");
    assert!(report.sides.iter().all(|side| side.direct_at_end && side.switches == 1), "{label}");
}

#[test]
fn a_dead_direct_path_falls_back_to_the_relay_and_comes_back() {
    let mut case = scenario(4, [Nat::PortRestricted, Nat::PortRestricted], 15_000, 20_000, [32 * MIB, 32 * MIB]);
    case.changes = vec![Change { at_us: 3_000_000, side: 1, nat: Nat::UdpBlocked }, Change { at_us: 6_000_000, side: 1, nat: Nat::PortRestricted }];
    let report = run(&case);
    let label = describe(&report);
    assert!(report.finished && report.spurious_wakes == 0 && wasted_bounded(&case, &report), "{label}");
    assert!(report.recoveries_us.first().copied().flatten().is_some_and(|at| at <= 500_000), "{label}");
    for side in &report.sides {
        assert!(side.direct_at_end && side.switches == 3 && side.security.fallback_probes == 1, "{label}");
        assert!(side.security.connection_ids_retired >= 2 && side.security.connection_id_rotations >= 3, "{label}");
        let relay = side.connection_ids.get(&SimAddr::Relay).expect("relay ids");
        let overlap: usize = side.connection_ids.iter().filter(|(path, _)| **path != SimAddr::Relay).map(|(_, ids)| relay.intersection(ids).count()).sum();
        assert!(overlap as u64 <= side.security.connection_id_exhaustions, "unreported relay/direct id overlap: {label}");
    }
}

#[test]
fn brief_wireless_jitter_stall_stays_on_direct_without_relay_fallback() {
    let mut case = scenario(5, [Nat::PortRestricted, Nat::PortRestricted], 5_000, 40_000, [16 * MIB, 16 * MIB]);
    let outages = vec![(1_500_000, 1_650_000), (3_000_000, 3_150_000)];
    case.direct[0].outages = outages.clone();
    case.direct[1].outages = outages;
    let report = run(&case);
    let label = describe(&report);
    assert!(report.finished && report.spurious_wakes == 0 && wasted_bounded(&case, &report), "{label}");
    for side in &report.sides {
        assert_eq!((side.direct_at_end, side.switches, side.security.fallback_probes), (true, 1, 0), "{label}");
    }
}

fn random_scenario(seed: u64) -> Scenario {
    let mut rng = Rng::new(seed ^ 0x7A5E_0001);
    let kinds = [Nat::Open, Nat::FullCone, Nat::Restricted, Nat::PortRestricted, Nat::PortRestricted, Nat::Symmetric, Nat::UdpBlocked];
    let nats = [rng.pick(&kinds), rng.pick(&kinds)];
    let delay = 1_000 + rng.below(150_000);
    let loss = if rng.chance(0.3) { 0.0 } else { rng.below(60) as f64 / 1000.0 };
    let direct = LinkProfile {
        bits_per_second: 2_000_000 + rng.below(98_000_000),
        delay_us: delay,
        jitter_us: rng.below(20_000),
        loss,
        queue_us: 20_000 + rng.below(200_000),
        ..LinkProfile::default()
    };
    let relay = LinkProfile { bits_per_second: 2_000_000 + rng.below(48_000_000), delay_us: delay + rng.below(100_000), jitter_us: rng.below(5_000), queue_us: 2_000_000, ..LinkProfile::default() };
    let mut case = scenario(seed, nats, delay, 0, [rng.below(6 * MIB), rng.below(6 * MIB) + 1]);
    case.direct = [direct.clone(), direct];
    case.relay = [relay.clone(), relay];
    case.same_lan = rng.chance(0.1);
    case.mapping_timeout_us = 5_000_000 + rng.below(55_000_000);
    case.reprobe_us = if rng.chance(0.2) { 0 } else { 2_000_000 + rng.below(13_000_000) };
    let mut at = 0;
    for _ in 0..rng.below(3) {
        at += 500_000 + rng.below(15_000_000);
        let side = rng.below(2) as usize;
        let nat = if rng.chance(0.5) { Nat::UdpBlocked } else { nats[side] };
        case.changes.push(Change { at_us: at, side, nat });
    }
    case.time_limit_us = 900_000_000;
    case
}

fn flaps(case: &Scenario, report: &Report) -> bool {
    report.sides.iter().any(|side| {
        side.switch_times.windows(2).any(|pair| pair[1] - pair[0] < 1_000_000 && !case.changes.iter().any(|change| change.at_us + 2_000_000 >= pair[0] && change.at_us <= pair[1]))
    })
}

#[test]
fn random_paths_and_changes_deliver_without_flapping() {
    let seeds: Vec<u64> = match std::env::var("AGENT_NET_REPLAY") {
        Ok(value) => vec![value.parse().expect("replay seed")],
        Err(_) => (0..std::env::var("AGENT_NET_SEEDS").ok().and_then(|value| value.parse().ok()).unwrap_or(30)).collect(),
    };
    let mut failures = Vec::new();
    for seed in seeds {
        let case = random_scenario(seed);
        let report = run(&case);
        if !report.finished || report.spurious_wakes > 0 || flaps(&case, &report) || !wasted_bounded(&case, &report) {
            failures.push(format!("seed {seed}: {}\n  nats={:?} lan={} changes={:?}", describe(&report), case.nats, case.same_lan, case.changes));
            if failures.len() == 5 {
                break;
            }
        }
    }
    assert!(failures.is_empty(), "{} failing seeds:\n{}", failures.len(), failures.join("\n"));
}

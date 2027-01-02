use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use webrtc::rtcp::{
    packet::Packet,
    payload_feedbacks::receiver_estimated_maximum_bitrate::ReceiverEstimatedMaximumBitrate,
    receiver_report::ReceiverReport, reception_report::ReceptionReport,
};

use crate::protocol::{VideoSettings, VideoSourceConfig};
use crate::video_flight::VideoFlight;

const RATE_STEP: u32 = 100_000;
const PROBE_INTERVAL: Duration = Duration::from_secs(1);
const RECOVERY_DELAY: Duration = Duration::from_secs(2);
const FEEDBACK_EXPIRY: Duration = Duration::from_secs(5);
const RECENT_CAPACITY: Duration = Duration::from_secs(30);

struct ReportWindow {
    since: Instant,
    updated: Instant,
    first_sequence: u32,
    latest_sequence: u32,
    lost: i32,
}

pub struct VideoBitrate {
    ssrc: u32,
    flight: VideoFlight,
    next_brake: Instant,
    target: Arc<AtomicU32>,
    initial: u32,
    automatic: bool,
    floor: u32,
    ceiling: u32,
    estimate: Option<(u32, Instant)>,
    window: Option<ReportWindow>,
    next_probe: Instant,
    constrained_until: Instant,
    baseline_rtt_ms: Option<u32>,
    clean_peak: Option<(u32, Instant)>,
    last_queue_cut: Option<Instant>,
    pending_delay: Option<Instant>,
}

impl VideoBitrate {
    pub fn for_source(
        source: &VideoSourceConfig,
        settings: &VideoSettings,
        ssrc: u32,
        flight: VideoFlight,
        now: Instant,
    ) -> Option<Self> {
        let (native_4k, fps) = match source {
            VideoSourceConfig::WindowsDisplay {
                width,
                height,
                max_edge,
                fps,
                ..
            } => (*max_edge > 2560 && (*width).max(*height) > 2560, *fps),
            VideoSourceConfig::H264Command { .. } => (settings.quality == "hd", settings.fps),
            _ => return None,
        };
        let (floor, ceiling) = match settings.quality.as_str() {
            "saver" => (500_000, 1_800_000),
            "hd" if native_4k && fps > 30 => (1_000_000, 40_000_000),
            "hd" if native_4k => (1_000_000, 24_000_000),
            "hd" => (1_000_000, 20_000_000),
            _ => (800_000, 12_000_000),
        };
        let initial = settings.target_bitrate_bps(false);
        Some(Self {
            ssrc,
            flight,
            next_brake: now,
            target: Arc::new(AtomicU32::new(initial)),
            initial,
            automatic: settings.quality == "auto",
            floor,
            ceiling,
            estimate: None,
            window: None,
            next_probe: now + PROBE_INTERVAL,
            constrained_until: now,
            baseline_rtt_ms: None,
            clean_peak: None,
            last_queue_cut: None,
            pending_delay: None,
        })
    }

    pub fn target(&self) -> Arc<AtomicU32> {
        Arc::clone(&self.target)
    }

    pub fn reset_path(&mut self, now: Instant) {
        self.flight.reset();
        self.window = None;
        self.estimate = None;
        self.baseline_rtt_ms = None;
        self.clean_peak = None;
        self.last_queue_cut = None;
        self.pending_delay = None;
        self.next_probe = now + PROBE_INTERVAL;
        self.next_brake = now;
        self.constrained_until = now;
        if self.automatic {
            self.target.fetch_min(self.initial, Ordering::Relaxed);
        }
    }

    pub fn observe(&mut self, packet: &dyn Packet, now: Instant, background: bool) {
        if background {
            self.flight.reset();
            self.window = None;
            self.estimate = None;
            self.baseline_rtt_ms = None;
            self.clean_peak = None;
            self.last_queue_cut = None;
            self.pending_delay = None;
            self.next_probe = now + PROBE_INTERVAL;
            return;
        }
        if let Some(remb) = packet
            .as_any()
            .downcast_ref::<ReceiverEstimatedMaximumBitrate>()
        {
            if !remb.bitrate.is_finite() || remb.bitrate <= 0.0 || !remb.ssrcs.contains(&self.ssrc)
            {
                return;
            }
            let bound = (remb.bitrate as u32).clamp(self.floor, self.ceiling);
            self.estimate = Some((bound, now));
        } else if let Some(rr) = packet.as_any().downcast_ref::<ReceiverReport>() {
            if let Some(report) = rr.reports.iter().find(|r| r.ssrc == self.ssrc) {
                self.report(report, now, report_rtt_ms(report, SystemTime::now()));
            }
        }
    }

    pub fn on_queue_growth(&mut self, delivered_bps: u32, now: Instant) {
        let current = self.target.load(Ordering::Relaxed);
        let bound = delivered_bps / 100 * 75;
        if now < self.next_brake || bound >= current || current <= self.floor {
            return;
        }
        self.next_brake = now + Duration::from_millis(700);
        let repeated = self
            .last_queue_cut
            .is_some_and(|at| now.saturating_duration_since(at) < RECOVERY_DELAY);
        let established = self
            .clean_peak
            .is_some_and(|(_, at)| now.saturating_duration_since(at) < RECENT_CAPACITY);
        let minimum = if repeated {
            (current * 2).div_ceil(3)
        } else if established {
            current * 3 / 5
        } else {
            current * 3 / 10
        };
        self.last_queue_cut = Some(now);
        self.decrease(bound.max(minimum.div_ceil(RATE_STEP) * RATE_STEP), now);
    }

    fn decrease(&mut self, bound: u32, now: Instant) {
        self.next_probe = now + RECOVERY_DELAY;
        self.constrained_until = now + FEEDBACK_EXPIRY;
        let target = bound.min(self.receiver_limit(now));
        self.target.store(
            (target / RATE_STEP * RATE_STEP).max(self.floor),
            Ordering::Relaxed,
        );
    }

    fn receiver_limit(&self, now: Instant) -> u32 {
        self.estimate
            .filter(|(_, at)| {
                now.duration_since(*at) <= FEEDBACK_EXPIRY && now < self.constrained_until
            })
            .map_or(self.ceiling, |(bound, _)| bound)
    }

    fn report(&mut self, report: &ReceptionReport, now: Instant, rtt_ms: Option<u32>) {
        let sequence = report.last_sequence_number;
        let lost = ((report.total_lost << 8) as i32) >> 8;
        let fresh = ReportWindow {
            since: now,
            updated: now,
            first_sequence: sequence,
            latest_sequence: sequence,
            lost,
        };
        let queued_ms = rtt_ms.map_or(0, |rtt| {
            let base = self.baseline_rtt_ms.get_or_insert(rtt);
            *base = (*base).min(rtt);
            rtt - *base
        });
        let Some(window) = self.window.as_mut() else {
            self.window = Some(fresh);
            return;
        };
        let advance = sequence.wrapping_sub(window.latest_sequence);
        if advance == 0 || advance > i32::MAX as u32 {
            return;
        }
        window.latest_sequence = sequence;
        if self.flight.acknowledge(sequence as u16, now) {
            let clean = lost <= window.lost && queued_ms < 100 && report.jitter / 90 < 50;
            self.window = Some(fresh);
            let current = self.target.load(Ordering::Relaxed);
            let recently_supported = self.clean_peak.is_some_and(|(bps, at)| {
                bps >= current * 3 / 4 && now.saturating_duration_since(at) < FEEDBACK_EXPIRY
            });
            let repeated = self
                .pending_delay
                .replace(now)
                .is_some_and(|at| now.saturating_duration_since(at) <= PROBE_INTERVAL);
            if clean && recently_supported && !repeated && self.flight.fast_link(now) {
                self.next_probe = self.next_probe.max(now + PROBE_INTERVAL);
                return;
            }
            if now >= self.next_brake {
                self.next_brake = now + Duration::from_millis(700);
                let bound = (current / 4).max((current / 2).min(5_000_000));
                self.decrease(bound, now);
            }
            return;
        }
        self.pending_delay = None;
        let gap = now.saturating_duration_since(window.updated);
        if gap > FEEDBACK_EXPIRY {
            self.window = Some(fresh);
            return;
        }
        window.updated = now;
        let elapsed = now.saturating_duration_since(window.since);
        if elapsed < Duration::from_millis(500) {
            return;
        }
        let packets = sequence.wrapping_sub(window.first_sequence);
        let missing = (lost - window.lost).max(0) as u64;
        let current = self.target.load(Ordering::Relaxed);
        let recent = self
            .clean_peak
            .filter(|(_, at)| now.duration_since(*at) < RECENT_CAPACITY)
            .map_or(0, |(bps, _)| bps);
        let constrained = current < recent.max(self.initial);
        let jitter_ms = report.jitter / 90;
        if packets < 32 {
            if missing > 0 {
                if constrained && packets >= 8 && (jitter_ms >= 50 || queued_ms >= 100) {
                    self.window = Some(fresh);
                    let keep = if queued_ms >= 200 { 55 } else { 75 };
                    self.decrease(current / 100 * keep, now);
                    return;
                }
                if elapsed <= FEEDBACK_EXPIRY {
                    if jitter_ms >= 25 || queued_ms >= 45 {
                        self.next_probe = self.next_probe.max(now + PROBE_INTERVAL);
                    }
                    return;
                }
                self.window = Some(fresh);
                if packets < 8 {
                    self.next_probe = self.next_probe.max(now + RECOVERY_DELAY);
                    return;
                }
            } else {
                if self.automatic && constrained && packets < 8 && elapsed <= FEEDBACK_EXPIRY {
                    if jitter_ms >= 25 || queued_ms >= 45 {
                        self.next_probe = now + RECOVERY_DELAY;
                        self.window = Some(fresh);
                    }
                    return;
                }
                self.window = Some(fresh);
                if elapsed > FEEDBACK_EXPIRY || !constrained || packets < 8 {
                    return;
                }
            }
        } else {
            self.window = Some(fresh);
            if elapsed > FEEDBACK_EXPIRY && missing == 0 {
                return;
            }
        }
        let loss = missing * 256 / u64::from(packets);
        if loss >= 8 || jitter_ms >= 50 || queued_ms >= 100 {
            let keep = if loss >= 20 || queued_ms >= 200 {
                55
            } else {
                75
            };
            self.decrease(current / 100 * keep, now);
        } else if loss > 2 || jitter_ms >= 25 || queued_ms >= 45 {
            self.next_probe = now + PROBE_INTERVAL;
        } else if now >= self.next_probe {
            if packets >= 32 && current >= recent {
                self.clean_peak = Some((current, now));
            }
            let recovering = current < recent && now >= self.constrained_until;
            let restoring_auto = self.automatic
                && current < self.initial
                && packets >= 32
                && elapsed <= Duration::from_millis(1500)
                && missing == 0
                && jitter_ms < 15
                && queued_ms < 25
                && !self.flight.draining(now);
            let (cap, interval, step) = if restoring_auto {
                (
                    self.initial.min(self.receiver_limit(now)),
                    PROBE_INTERVAL / 2,
                    current / 2,
                )
            } else if recovering {
                (recent, PROBE_INTERVAL / 2, current / 2)
            } else {
                (self.receiver_limit(now), PROBE_INTERVAL, current / 3)
            };
            let ceiling = if packets < 32 {
                cap.min(recent.max(self.initial))
            } else {
                cap
            };
            let next = (current + step.max(300_000)).min(ceiling) / RATE_STEP * RATE_STEP;
            if next > current {
                self.target.store(next, Ordering::Relaxed);
            }
            self.next_probe = now + interval;
        }
    }
}

fn report_rtt_ms(report: &ReceptionReport, now: SystemTime) -> Option<u32> {
    if report.last_sender_report == 0 {
        return None;
    }
    let unix = now.duration_since(UNIX_EPOCH).ok()?;
    let seconds = unix.as_secs() + 2_208_988_800;
    let compact_ntp =
        ((seconds as u32) << 16) | ((u64::from(unix.subsec_nanos()) << 16) / 1_000_000_000) as u32;
    let elapsed = compact_ntp
        .wrapping_sub(report.last_sender_report)
        .wrapping_sub(report.delay);
    (elapsed < 10 * 65_536).then(|| elapsed * 1000 / 65_536)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn controller(now: Instant, quality: &str, fps: u32, max_edge: u32) -> VideoBitrate {
        let source = VideoSourceConfig::WindowsDisplay {
            x: 0,
            y: 0,
            width: 3840,
            height: 2160,
            scale_factor: 1.5,
            fps,
            max_edge,
            cursor_overlay: true,
        };
        VideoBitrate::for_source(
            &source,
            &VideoSettings {
                fps,
                quality: quality.into(),
                audio: false,
            },
            7,
            VideoFlight::default(),
            now,
        )
        .unwrap()
    }

    fn rr(last_sequence_number: u32, total_lost: u32, jitter: u32) -> ReceiverReport {
        ReceiverReport {
            reports: vec![ReceptionReport {
                ssrc: 7,
                last_sequence_number,
                total_lost,
                jitter,
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn mac_capture_adapts_without_enabling_feedback_for_external_sources() {
        let start = Instant::now();
        let source = VideoSourceConfig::H264Command {
            executable: "cindy-macos-h264-capture".into(),
            args: Vec::new(),
        };
        for (quality, fps, cap) in [
            ("hd", 60, 40_000_000),
            ("hd", 30, 24_000_000),
            ("auto", 30, 12_000_000),
            ("saver", 60, 1_800_000),
        ] {
            let settings = VideoSettings {
                quality: quality.into(),
                fps,
                audio: false,
            };
            let mut c =
                VideoBitrate::for_source(&source, &settings, 7, VideoFlight::default(), start)
                    .unwrap();
            for i in 0..=12 {
                c.observe(
                    &rr(i * 100, 0, 90),
                    start + Duration::from_secs(i.into()),
                    false,
                );
            }
            assert_eq!(c.target().load(Ordering::Relaxed), cap);
            c.observe(&rr(1400, 75, 90), start + Duration::from_secs(13), false);
            assert!(c.target().load(Ordering::Relaxed) < cap);
            assert!(VideoBitrate::for_source(
                &VideoSourceConfig::External,
                &settings,
                7,
                VideoFlight::default(),
                start
            )
            .is_none());
        }
    }

    #[test]
    fn ramp_is_bounded_by_quality_and_fps_and_requires_fresh_packets() {
        let start = Instant::now();
        for (quality, fps, edge, limit) in [
            ("auto", 30, 2560, 12_000_000),
            ("saver", 60, 1600, 1_800_000),
            ("hd", 60, 2560, 20_000_000),
            ("hd", 30, 3840, 24_000_000),
            ("hd", 60, 3840, 40_000_000),
        ] {
            let mut c = controller(start, quality, fps, edge);
            let target = c.target();
            let initial = target.load(Ordering::Relaxed);
            for i in 0..4 {
                c.observe(
                    &rr(10 + i, 0, 0),
                    start + Duration::from_secs(i.into()),
                    false,
                );
            }
            assert_eq!(target.load(Ordering::Relaxed), initial);
            for i in 4..20 {
                c.observe(
                    &rr(i * 150, 0, 90),
                    start + Duration::from_secs(i.into()),
                    false,
                );
            }
            assert_eq!(target.load(Ordering::Relaxed), limit);
            for i in 20..40 {
                c.observe(
                    &rr(i * 150, (i - 19) * 38, 0),
                    start + Duration::from_secs(i.into()),
                    false,
                );
            }
            assert_eq!(target.load(Ordering::Relaxed), c.floor);
        }
    }

    #[test]
    fn delivery_budget_cuts_once_then_leaves_recovery_to_clean_receiver_reports() {
        let now = Instant::now();
        let mut c = controller(now, "auto", 30, 1920);
        let target = c.target();
        c.on_queue_growth(8_000_000, now);
        assert_eq!(target.load(Ordering::Relaxed), 4_000_000);
        c.on_queue_growth(1_600_000, now);
        assert_eq!(target.load(Ordering::Relaxed), 1_200_000);
        c.on_queue_growth(600_000, now + Duration::from_millis(300));
        assert_eq!(target.load(Ordering::Relaxed), 1_200_000);
        c.on_queue_growth(600_000, now + Duration::from_millis(900));
        assert_eq!(target.load(Ordering::Relaxed), c.floor);
        c.observe(&rr(0, 0, 0), now + Duration::from_secs(1), false);
        c.observe(&rr(100, 0, 0), now + Duration::from_secs(2), false);
        assert_eq!(target.load(Ordering::Relaxed), c.floor);
        c.observe(&rr(200, 0, 0), now + Duration::from_secs(3), false);
        assert!(target.load(Ordering::Relaxed) > c.floor);
    }

    #[test]
    fn loss_cuts_fast_and_recovery_waits_for_clean_reports() {
        let start = Instant::now();
        let mut c = controller(start, "hd", 60, 3840);
        let target = c.target();
        c.observe(&rr(0, 0, 0), start, false);
        c.observe(&rr(50, 8, 0), start + Duration::from_millis(500), false);
        assert_eq!(target.load(Ordering::Relaxed), 4_400_000);
        c.observe(&rr(100, 12, 0), start + Duration::from_millis(600), false);
        c.observe(&rr(180, 8, 0), start + Duration::from_secs(1), false);
        c.observe(&rr(260, 8, 0), start + Duration::from_secs(2), false);
        assert_eq!(target.load(Ordering::Relaxed), 4_400_000);
        c.observe(&rr(330, 8, 0), start + Duration::from_secs(3), false);
        assert!(target.load(Ordering::Relaxed) > 4_400_000);
        c.observe(&rr(411, 8, 5400), start + Duration::from_secs(4), false);
        assert_eq!(target.load(Ordering::Relaxed), 4_300_000);
    }

    #[test]
    fn rejects_stale_wrong_stream_and_background_feedback_across_wrap() {
        let start = Instant::now();
        let mut c = controller(start, "auto", 30, 2560);
        let target = c.target();
        let mut other = rr(10, 100, 0);
        other.reports[0].ssrc = 8;
        c.observe(&other, start, false);
        c.observe(&rr(u32::MAX - 100, 0, 0), start, false);
        c.observe(&rr(u32::MAX - 100, 80, 0), start, false);
        c.observe(&rr(u32::MAX - 101, 80, 0), start, false);
        assert_eq!(target.load(Ordering::Relaxed), 4_000_000);
        c.observe(&rr(100, 0, 0), start + PROBE_INTERVAL, false);
        assert_eq!(target.load(Ordering::Relaxed), 5_300_000);
        c.observe(&rr(200, 200, 0), start + Duration::from_secs(2), true);
        c.observe(&rr(400, 0, 0), start + Duration::from_secs(3), false);
        assert_eq!(target.load(Ordering::Relaxed), 5_300_000);
    }

    #[test]
    fn receiver_cap_expires_and_does_not_authorize_an_increase_by_itself() {
        let start = Instant::now();
        let mut c = controller(start, "hd", 60, 3840);
        let target = c.target();
        let cap = |ssrc, bitrate| ReceiverEstimatedMaximumBitrate {
            ssrcs: vec![ssrc],
            bitrate,
            ..Default::default()
        };
        for invalid in [
            cap(8, 900_000.0),
            cap(7, f32::NAN),
            cap(7, 0.0),
            cap(7, f32::INFINITY),
        ] {
            c.observe(&invalid, start, false);
        }
        assert_eq!(target.load(Ordering::Relaxed), 8_000_000);
        c.observe(&cap(7, 3_580_000.0), start, false);
        c.observe(&rr(0, 0, 0), start, false);
        c.observe(&rr(100, 5, 0), start + Duration::from_millis(500), false);
        assert_eq!(target.load(Ordering::Relaxed), 3_500_000);
        for i in 1..=5 {
            c.observe(
                &rr(i * 200, 5, 90),
                start + Duration::from_secs(i.into()),
                false,
            );
        }
        assert_eq!(target.load(Ordering::Relaxed), 3_500_000);
        c.observe(&rr(1400, 5, 90), start + Duration::from_secs(6), false);
        assert_eq!(target.load(Ordering::Relaxed), 4_600_000);
        c.observe(&cap(7, 99_000_000.0), start + Duration::from_secs(7), false);
        assert_eq!(target.load(Ordering::Relaxed), 4_600_000);
    }

    #[test]
    fn frequent_short_reports_do_not_count_reordering_as_sustained_loss() {
        let start = Instant::now();
        let mut c = controller(start, "hd", 60, 3840);
        let target = c.target();
        for i in 0..=500_u32 {
            let mut report = rr(2 * i, i % 2, 90);
            report.reports[0].fraction_lost = if i % 2 == 1 { 127 } else { 0 };
            let t = start + Duration::from_millis(u64::from(i) * 10);
            c.observe(&report, t, false);
            c.observe(
                &ReceiverEstimatedMaximumBitrate {
                    ssrcs: vec![7],
                    bitrate: 3_344_192.0,
                    ..Default::default()
                },
                t,
                false,
            );
            assert!(target.load(Ordering::Relaxed) >= 8_000_000);
        }
        assert!(target.load(Ordering::Relaxed) > 30_000_000);
    }

    #[test]
    fn an_idle_tail_report_does_not_pause_a_new_drag_or_cut_its_bitrate() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut c = controller(start, "auto", 30, 1920);
        let target = c.target();
        target.store(9_300_000, Ordering::Relaxed);
        c.flight = VideoFlight::new(crate::video_feedback::VideoFeedback::with_sample_spacing(
            at(650),
            100,
        ));
        c.flight.sent(10, start);
        c.observe(&rr(5, 0, 0), at(40), false);
        c.observe(&rr(10, 0, 0), at(65), false);
        c.flight.sent(20, at(100));
        c.flight.sent(25, at(698));
        c.flight.sent(35, at(714));
        c.flight.sent(45, at(731));
        c.observe(&rr(20, 0, 0), at(746), false);
        assert!(!c.flight.draining(at(747)));
        assert_eq!(target.load(Ordering::Relaxed), 9_300_000);
        c.flight.sent(55, at(748));
        c.observe(&rr(25, 0, 0), at(840), false);
        assert!(c.flight.draining(at(841)));
        assert_eq!(target.load(Ordering::Relaxed), 4_600_000);
    }

    #[test]
    fn delayed_delivery_slows_capture_before_packet_loss_without_repeated_cuts() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut c = controller(start, "hd", 60, 3840);
        let target = c.target();
        target.store(40_000_000, Ordering::Relaxed);
        c.flight.sent(10, start);
        c.observe(&rr(5, 0, 0), at(5), false);
        c.observe(&rr(10, 0, 0), at(6), false);
        for n in 1..=7 {
            c.flight.sent(10 + n * 50, at(16 * u64::from(n)));
        }
        c.observe(&rr(30, 0, 0), at(115), false);
        assert!(c.flight.draining(at(116)));
        assert_eq!(target.load(Ordering::Relaxed), 10_000_000);
        c.observe(&rr(110, 0, 0), at(130), false);
        assert_eq!(target.load(Ordering::Relaxed), 10_000_000);
        c.observe(&rr(360, 0, 0), at(250), false);
        assert!(!c.flight.draining(at(251)));
        c.observe(&rr(480, 0, 0), at(1200), false);
        assert_eq!(target.load(Ordering::Relaxed), 10_000_000);
        c.observe(&rr(580, 0, 0), at(2300), false);
        assert!(target.load(Ordering::Relaxed) > 10_000_000);
    }

    #[test]
    fn faster_recovery_requires_a_recent_clean_rate_and_respects_the_cooldown() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut c = controller(start, "hd", 60, 3840);
        let target = c.target();
        target.store(20_000_000, Ordering::Relaxed);
        c.observe(&rr(0, 0, 0), start, false);
        c.observe(&rr(100, 0, 0), at(1000), false);
        assert!(target.load(Ordering::Relaxed) > 20_000_000);
        c.decrease(4_000_000, at(1500));
        c.observe(&rr(200, 0, 0), at(2500), false);
        assert_eq!(target.load(Ordering::Relaxed), 4_000_000);
        c.observe(&rr(300, 0, 0), at(3500), false);
        assert_eq!(target.load(Ordering::Relaxed), 5_300_000);
        c.observe(&rr(400, 0, 0), at(6500), false);
        assert_eq!(target.load(Ordering::Relaxed), 7_900_000);
        c.observe(&rr(500, 0, 0), at(7000), false);
        assert_eq!(target.load(Ordering::Relaxed), 11_800_000);
        c.observe(&rr(600, 0, 0), at(7500), false);
        c.observe(&rr(700, 0, 0), at(8000), false);
        assert_eq!(target.load(Ordering::Relaxed), 20_000_000);
        c.decrease(4_000_000, at(9000));
        c.observe(&rr(800, 0, 0), at(35000), false);
        c.observe(&rr(900, 0, 0), at(36000), false);
        assert_eq!(target.load(Ordering::Relaxed), 5_300_000);
    }

    #[test]
    fn delay_uses_compact_ntp_and_only_reacts_to_queue_growth() {
        let start = Instant::now();
        let mut c = controller(start, "auto", 60, 2560);
        let target = c.target();
        let mut sample = rr(200, 0, 0).reports.remove(0);
        assert_eq!(report_rtt_ms(&sample, UNIX_EPOCH), None);
        sample.last_sender_report = (2_208_988_800u32 << 16).wrapping_sub(32768);
        sample.delay = 24576;
        assert_eq!(report_rtt_ms(&sample, UNIX_EPOCH), Some(125));
        sample.delay = 65536;
        assert_eq!(report_rtt_ms(&sample, UNIX_EPOCH), None);
        c.report(&sample, start, Some(150));
        sample.last_sequence_number += 100;
        c.report(&sample, start + PROBE_INTERVAL, Some(151));
        assert_eq!(target.load(Ordering::Relaxed), 5_300_000);
        sample.last_sequence_number += 100;
        c.report(&sample, start + 2 * PROBE_INTERVAL, Some(300));
        assert_eq!(target.load(Ordering::Relaxed), 3_900_000);
    }

    #[test]
    fn confirmed_queue_cuts_are_bounded_and_repeated_pressure_can_reach_the_floor() {
        let now = Instant::now();
        let mut c = controller(now, "auto", 30, 2560);
        let target = c.target();
        target.store(12_000_000, Ordering::Relaxed);
        c.clean_peak = Some((12_000_000, now));
        c.on_queue_growth(3_241_714, now);
        assert_eq!(target.load(Ordering::Relaxed), 7_200_000);
        c.on_queue_growth(1_654_666, now + Duration::from_millis(769));
        assert_eq!(target.load(Ordering::Relaxed), 4_800_000);
        for i in 2..=9 {
            c.on_queue_growth(600_000, now + Duration::from_millis(i * 800));
        }
        assert_eq!(target.load(Ordering::Relaxed), c.floor);
    }

    #[test]
    fn short_delivery_delays_hold_frames_but_only_sustained_or_lossy_pressure_cuts_a_clean_rate() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        for (lost, age, spacing, first) in [
            (0, 0, 100, 12_000_000),
            (2, 0, 100, 5_000_000),
            (0, 6000, 100, 5_000_000),
            (0, 0, 2000, 5_000_000),
        ] {
            let mut c = controller(start, "auto", 30, 2560);
            c.target.store(12_000_000, Ordering::Relaxed);
            c.clean_peak = Some((12_000_000, start));
            c.flight = VideoFlight::new(crate::video_feedback::VideoFeedback::with_sample_spacing(
                at(age + 60),
                spacing,
            ));
            c.flight.sent(10, at(age));
            c.observe(&rr(5, 0, 0), at(age + 10), false);
            c.observe(&rr(10, 0, 0), at(age + 20), false);
            for n in 1..=7 {
                c.flight.sent(10 + n * 10, at(age + 16 * u64::from(n)));
            }
            c.observe(&rr(20, lost, 0), at(age + 116), false);
            assert!(c.flight.draining(at(age + 117)));
            assert_eq!(c.target.load(Ordering::Relaxed), first);
            c.observe(&rr(30, lost, 0), at(age + 153), false);
            assert_eq!(c.target.load(Ordering::Relaxed), 5_000_000);
        }
    }

    #[test]
    fn auto_recovers_on_dense_or_sparse_clean_reports_but_not_silence() {
        let start = Instant::now();
        for (packets, after_four, after_ten) in [
            (0, 1_200_000, 1_200_000),
            (4, 2_100_000, 4_000_000),
            (100, 4_000_000, 12_000_000),
        ] {
            let mut c = controller(start, "auto", 30, 2560);
            c.on_queue_growth(1_600_000, start);
            for second in 0..=10 {
                let at = start + Duration::from_secs(u64::from(second));
                c.observe(&rr(100 + packets * second, 0, 0), at, false);
                if second == 4 {
                    assert_eq!(c.target().load(Ordering::Relaxed), after_four);
                }
            }
            assert_eq!(c.target().load(Ordering::Relaxed), after_ten);
        }
    }

    #[test]
    fn automatic_recovery_respects_a_receiver_cap_and_relearns_rtt_after_network_change() {
        let start = Instant::now();
        let mut c = controller(start, "auto", 30, 2560);
        c.on_queue_growth(1_600_000, start);
        c.estimate = Some((1_500_000, start));
        let target = c.target();
        for second in 0..=3u32 {
            let at = start + Duration::from_secs(u64::from(second));
            c.report(&rr(100 + second * 100, 0, 0).reports[0], at, Some(12));
        }
        assert_eq!(target.load(Ordering::Relaxed), 1_500_000);
        let switched = start + Duration::from_secs(4);
        c.reset_path(switched);
        assert!(c.estimate.is_none());
        assert_eq!(target.load(Ordering::Relaxed), 1_500_000);
        c.report(&rr(600, 0, 0).reports[0], switched, Some(150));
        c.report(
            &rr(700, 0, 0).reports[0],
            switched + PROBE_INTERVAL,
            Some(151),
        );
        assert_eq!(c.baseline_rtt_ms, Some(150));
        assert!(target.load(Ordering::Relaxed) > 1_500_000);
        c.report(
            &rr(800, 10, 0).reports[0],
            switched + PROBE_INTERVAL * 2,
            Some(300),
        );
        assert!(target.load(Ordering::Relaxed) < 1_500_000);
    }

    #[test]
    fn constrained_stream_recovers_on_clean_low_packet_windows_without_over_probing() {
        let start = Instant::now();
        let mut c = controller(start, "auto", 30, 2560);
        let target = c.target();
        assert_eq!(target.load(Ordering::Relaxed), 4_000_000);
        c.on_queue_growth(1_600_000, start);
        assert_eq!(target.load(Ordering::Relaxed), 1_200_000);
        c.observe(&rr(100, 0, 0), start + Duration::from_secs(1), false);
        for i in 1..=8 {
            c.observe(
                &rr(100 + i * 12, 0, 0),
                start + Duration::from_secs(u64::from(i) + 1),
                false,
            );
        }
        assert_eq!(target.load(Ordering::Relaxed), 4_000_000);
        c.observe(&rr(220, 0, 0), start + Duration::from_secs(10), false);
        assert_eq!(target.load(Ordering::Relaxed), 4_000_000);
    }

    #[test]
    fn constrained_stream_accumulates_low_packet_loss_before_recovering() {
        let start = Instant::now();
        let mut c = controller(start, "auto", 30, 2560);
        let target = c.target();
        assert_eq!(target.load(Ordering::Relaxed), 4_000_000);
        c.on_queue_growth(1_600_000, start);
        assert_eq!(target.load(Ordering::Relaxed), 1_200_000);
        c.observe(&rr(100, 0, 0), start + Duration::from_secs(1), false);
        let mut lost = 0_u32;
        for i in 1..=8_u32 {
            if i % 2 == 1 {
                lost += 1;
            }
            c.observe(
                &rr(100 + i * 12, lost, 0),
                start + Duration::from_secs(u64::from(i) + 1),
                false,
            );
            assert!(target.load(Ordering::Relaxed) <= 1_200_000);
        }
        assert!(target.load(Ordering::Relaxed) < 1_200_000);
        for j in 1..=6_u32 {
            c.observe(
                &rr(196 + j * 12, lost, 0),
                start + Duration::from_secs(u64::from(j) + 9),
                false,
            );
        }
        assert_eq!(target.load(Ordering::Relaxed), 4_000_000);

        let mut slow = controller(start, "auto", 30, 2560);
        slow.on_queue_growth(1_600_000, start);
        slow.observe(&rr(100, 0, 0), start + Duration::from_secs(1), false);
        slow.observe(&rr(110, 1, 0), start + Duration::from_secs(3), false);
        assert_eq!(slow.target().load(Ordering::Relaxed), 1_200_000);
        slow.observe(&rr(120, 1, 0), start + Duration::from_secs(5), false);
        assert_eq!(slow.target().load(Ordering::Relaxed), 1_200_000);
        slow.observe(&rr(130, 2, 0), start + Duration::from_secs(7), false);
        assert_eq!(slow.target().load(Ordering::Relaxed), 900_000);

        let mut jittered = controller(start, "auto", 30, 2560);
        jittered.on_queue_growth(1_600_000, start);
        jittered.observe(&rr(100, 0, 0), start + Duration::from_secs(1), false);
        jittered.observe(&rr(112, 1, 5400), start + Duration::from_secs(2), false);
        assert_eq!(jittered.target().load(Ordering::Relaxed), 900_000);
    }
}

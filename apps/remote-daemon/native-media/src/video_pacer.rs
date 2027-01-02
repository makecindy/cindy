use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use tokio::sync::Mutex;
use webrtc::interceptor::{Attributes, Error, RTPWriter};
use webrtc::rtp::packet::Packet;
use webrtc::util::MarshalSize;

use crate::video_fec::Payloads;
use crate::video_feedback::VideoFeedback;

const CLOCK_PERIOD_US: i64 = (1 << 24) * 64_000;
const FRESH: Duration = Duration::from_millis(800);
const GROWTH_CONFIRMATION: Duration = Duration::from_millis(250);
const REPAIR_HISTORY: usize = 8192;
const SMALL_BURST_BYTES: usize = 2500;
const QUEUE_GROWTH_US: u64 = 17_000;
const PACKET_TRAIN_GAP: Duration = Duration::from_millis(8);
const TRANSPORT_OVERHEAD: usize = 36;
const FAST_WINDOW_US: u64 = 2_000;
const FAST_WINDOW_BYTES: u64 = 10_000;
const FAST_RATE: u32 = (FAST_WINDOW_BYTES * 8_000_000 / FAST_WINDOW_US) as u32;
const KEYFRAME_BURST_BYTES: usize = 64_000;
const LIMITED_MIN_BURST_BYTES: usize = 4_800;
const LIMITED_MAX_BURST_BYTES: usize = 24_000;
const LIMITED_BURST_WINDOW: Duration = Duration::from_millis(6);
const PACING_BATCH: Duration = Duration::from_millis(3);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Burst {
    Limited,
    Normal,
    Fast,
}

struct Window {
    first: Instant,
    latest: Instant,
    arrival_us: i64,
    span_us: u64,
    bytes: u64,
    packets: usize,
    growing: usize,
    train_growth_us: i64,
    batch_start_us: u64,
    batch_bytes: u64,
}

impl Window {
    fn start(sent: Instant, arrival_us: i64) -> Self {
        Self {
            first: sent,
            latest: sent,
            arrival_us,
            span_us: 0,
            bytes: 0,
            packets: 0,
            growing: 0,
            train_growth_us: 0,
            batch_start_us: 0,
            batch_bytes: 0,
        }
    }
}

#[derive(Default)]
pub struct Delivery {
    window: Option<Window>,
    limit: Option<(u32, Instant)>,
    last_feedback: Option<Instant>,
    fast_delivery: Option<Instant>,
    clear_windows: u8,
    last_growth: Option<Instant>,
    provisional: bool,
    pub growth_windows: u64,
}

impl Delivery {
    pub fn reset(&mut self) {
        self.window = None;
        self.last_growth = None;
        self.provisional = false;
        self.limit = None;
        self.last_feedback = None;
        self.fast_delivery = None;
        self.clear_windows = 0;
    }

    pub fn received(
        &mut self,
        sent: Instant,
        arrival_us: i64,
        bytes: usize,
        now: Instant,
    ) -> Option<u32> {
        if now.saturating_duration_since(sent) > FRESH {
            return None;
        }
        let Some(w) = &mut self.window else {
            self.window = Some(Window::start(sent, arrival_us));
            return None;
        };
        if sent < w.latest {
            return None;
        }
        let delta = (arrival_us - w.arrival_us + CLOCK_PERIOD_US / 2).rem_euclid(CLOCK_PERIOD_US)
            - CLOCK_PERIOD_US / 2;
        let sent_gap = sent.duration_since(w.latest);
        if delta > 400_000 || sent_gap > Duration::from_millis(400) {
            self.clear_windows = 0;
            self.last_growth = None;
            self.fast_delivery = None;
            *w = Window::start(sent, arrival_us);
            return None;
        }
        if delta < 0 {
            return None;
        }
        let growth = delta - sent_gap.as_micros() as i64;
        if sent_gap <= PACKET_TRAIN_GAP {
            w.train_growth_us += growth;
        }
        if growth > 500 {
            w.growing += 1;
        }
        self.last_feedback = Some(now);
        w.arrival_us = arrival_us;
        w.latest = sent;
        w.span_us += delta as u64;
        if w.span_us - w.batch_start_us > FAST_WINDOW_US {
            w.batch_start_us = w.span_us;
            w.batch_bytes = 0;
        } else {
            w.batch_bytes += bytes as u64;
            if w.batch_bytes >= FAST_WINDOW_BYTES {
                self.fast_delivery = Some(now);
            }
        }
        w.bytes += bytes as u64;
        w.packets += 1;
        if w.span_us < 42_000 && sent.duration_since(w.first) < Duration::from_millis(150) {
            return None;
        }
        let window = std::mem::replace(w, Window::start(sent, arrival_us));
        let send_us = sent.duration_since(window.first).as_micros() as u64;
        self.clear_windows = if window.packets >= 5 && window.span_us <= send_us + 4_000 {
            self.clear_windows.saturating_add(1)
        } else {
            0
        };
        let app_limited = window.bytes < LIMITED_MIN_BURST_BYTES as u64
            || (send_us > 0 && window.bytes * 8_000_000 < 600_000 * send_us);
        if window.packets < 5
            || window.growing < 3
            || app_limited
            || (self.recent_fast_delivery(now) && window.train_growth_us < QUEUE_GROWTH_US as i64)
            || window.span_us < send_us + QUEUE_GROWTH_US
            || window.span_us > 220_000
        {
            self.last_growth = None;
            return None;
        }
        let rate = (window.bytes * 8_000_000 / window.span_us).clamp(600_000, 60_000_000) as u32;
        self.record_growth(rate, sent, now);
        Some(rate)
    }

    fn record_growth(&mut self, rate: u32, sent: Instant, now: Instant) {
        self.provisional = !self.last_growth.is_some_and(|last| {
            sent.saturating_duration_since(last) <= GROWTH_CONFIRMATION
                && self
                    .limit
                    .is_some_and(|(_, at)| now.saturating_duration_since(at) <= GROWTH_CONFIRMATION)
        });
        self.last_growth = Some(sent);
        self.fast_delivery = None;
        self.limit = Some((rate, now));
        self.growth_windows += 1;
    }

    pub fn confirmed_rate(&self) -> Option<u32> {
        self.limit
            .filter(|_| !self.provisional)
            .map(|(rate, _)| rate)
    }

    pub fn limit(&self, now: Instant) -> Option<u32> {
        let (rate, at) = self.limit?;
        let last = self.last_feedback?;
        let hold = if self.provisional {
            if self.clear_windows >= 3 {
                return None;
            }
            GROWTH_CONFIRMATION
        } else {
            Duration::from_millis(2400)
        };
        (now.saturating_duration_since(at) < hold && now.saturating_duration_since(last) < FRESH)
            .then_some(rate)
    }

    pub fn permits_boost(&self, now: Instant) -> bool {
        self.limit(now)
            .is_none_or(|bps| bps / 100 * 92 >= SMALL_BURST_BYTES as u32 * 8 * 60)
    }

    pub fn frame_burst_allowed(&self, now: Instant) -> bool {
        (self.provisional && self.clear_windows >= 3 && self.recent_fast_delivery(now))
            || self
                .limit
                .is_none_or(|(_, at)| now.saturating_duration_since(at) >= Duration::from_secs(6))
    }

    fn recent_fast_delivery(&self, now: Instant) -> bool {
        self.fast_delivery
            .is_some_and(|at| now.saturating_duration_since(at) < FRESH)
    }

    pub fn burst(&self, now: Instant) -> Burst {
        if !self.frame_burst_allowed(now) {
            Burst::Limited
        } else if self.recent_fast_delivery(now) {
            Burst::Fast
        } else {
            Burst::Normal
        }
    }

    pub fn rate(&self, target: u32, now: Instant) -> Option<u32> {
        let normal = (target / 2 * 3).max(1_500_000);
        let last = self.last_feedback?;
        if now.saturating_duration_since(last) > FRESH {
            return None;
        }
        if let Some(bps) = self.limit(now) {
            return Some(normal.min(bps / 100 * 92));
        }
        if let Some((bps, _)) = self.limit {
            if self.clear_windows >= 3 && !self.frame_burst_allowed(now) {
                return Some(normal.max((bps * 2).min(3_000_000)));
            }
        }
        Some(normal)
    }
}

fn transmission_time(bytes: usize, rate: u32) -> Duration {
    Duration::from_nanos(bytes as u64 * 8_000_000_000 / u64::from(rate))
}

#[derive(Default)]
struct Budget {
    until: Option<Instant>,
}

impl Budget {
    fn reserve(
        &mut self,
        now: Instant,
        bytes: usize,
        bps: Option<u32>,
        frame_burst: bool,
    ) -> Duration {
        let Some(rate) = bps else {
            self.until = None;
            return Duration::ZERO;
        };
        let nanos = |size: usize| {
            Duration::from_nanos((size as u64 * 8_000_000_000).div_ceil(u64::from(rate)))
        };
        let burst = if rate < 3_000_000 {
            nanos(SMALL_BURST_BYTES)
        } else if frame_burst {
            Duration::from_micros(33_334).clamp(nanos(4800), nanos(48_000))
        } else {
            LIMITED_BURST_WINDOW.clamp(
                nanos(LIMITED_MIN_BURST_BYTES),
                nanos(LIMITED_MAX_BURST_BYTES),
            )
        };
        self.charge(now, nanos(bytes), burst)
    }

    fn charge(&mut self, now: Instant, cost: Duration, burst: Duration) -> Duration {
        let end = now.max(self.until.unwrap_or(now)) + cost;
        self.until = Some(end);
        end.duration_since(now).saturating_sub(burst)
    }
}

struct Original {
    sequence: u16,
    timestamp: u32,
    sent: Instant,
    repaired: Option<Instant>,
}

#[derive(Default)]
struct Schedule {
    budget: Budget,
    keyframes: Budget,
    originals: Vec<Option<Original>>,
    last_idr: Option<(u32, Instant)>,
    idr_timestamp: Option<u32>,
}

impl Schedule {
    fn allow(&mut self, packet: &Packet, now: Instant, cooldown: Duration) -> Option<bool> {
        let sequence = packet.header.sequence_number;
        let timestamp = packet.header.timestamp;
        if self.originals.is_empty() {
            self.originals.resize_with(REPAIR_HISTORY, || None);
        }
        let slot = &mut self.originals[usize::from(sequence) % REPAIR_HISTORY];
        if let Some(old) = slot
            .as_mut()
            .filter(|old| old.sequence == sequence && old.timestamp == timestamp)
        {
            if old
                .repaired
                .is_some_and(|last| now.saturating_duration_since(last) < cooldown)
                || (self
                    .last_idr
                    .is_some_and(|(ts, idr)| old.sent < idr && ts != timestamp)
                    && now.duration_since(old.sent) > Duration::from_millis(750))
            {
                return None;
            }
            return Some(true);
        }
        *slot = Some(Original {
            sequence,
            timestamp,
            sent: now,
            repaired: None,
        });
        Some(false)
    }

    fn reserve(
        &mut self,
        now: Instant,
        bytes: usize,
        rate: Option<u32>,
        burst: Burst,
        idr: bool,
    ) -> Duration {
        if rate.is_none() {
            self.keyframes = Budget::default();
        }
        let wait = if let (Some(rate), Burst::Fast) = (rate, burst) {
            let fast = rate.max(FAST_RATE);
            if idr {
                self.keyframes.charge(
                    now,
                    transmission_time(bytes, fast),
                    transmission_time(KEYFRAME_BURST_BYTES, fast),
                )
            } else {
                self.budget.reserve(now, bytes, Some(fast), true)
            }
        } else {
            self.budget
                .reserve(now, bytes, rate, burst != Burst::Limited)
        };
        if !wait.is_zero()
            && (burst == Burst::Fast || rate.is_some_and(|bps| bps >= 3_000_000))
        {
            wait.max(PACING_BATCH)
        } else {
            wait
        }
    }

    fn is_keyframe(&self, packet: &Packet, repair: bool, fec: Option<Payloads>) -> bool {
        !repair
            && !fec.is_some_and(|types| types.is_parity(packet))
            && (self.idr_timestamp == Some(packet.header.timestamp) || starts_idr(packet, fec))
    }

    fn written(&mut self, packet: &Packet, repair: bool, now: Instant, fec: Option<Payloads>) {
        if repair {
            let index = usize::from(packet.header.sequence_number) % REPAIR_HISTORY;
            if let Some(entry) = &mut self.originals[index] {
                entry.repaired = Some(now);
            }
            return;
        }
        if starts_idr(packet, fec) {
            self.idr_timestamp = Some(packet.header.timestamp);
        }
        if packet.header.marker && self.idr_timestamp == Some(packet.header.timestamp) {
            self.last_idr = Some((packet.header.timestamp, now));
            self.idr_timestamp = None;
        }
    }
}

fn starts_idr(packet: &Packet, fec: Option<Payloads>) -> bool {
    let payload = if let Some(types) = fec.filter(|types| types.red == packet.header.payload_type) {
        if types.is_parity(packet) {
            return false;
        }
        packet.payload.get(1..).unwrap_or_default()
    } else {
        &packet.payload
    };
    payload.first().is_some_and(|first| {
        let kind = first & 31;
        kind == 5 || (kind == 28 && payload.get(1).is_some_and(|b| b & 0x9f == 0x85))
    })
}

pub struct PacedWriter {
    writer: Arc<dyn RTPWriter + Send + Sync>,
    feedback: VideoFeedback,
    schedule: Mutex<Schedule>,
    fec: Option<Payloads>,
}

impl PacedWriter {
    pub fn new(writer: Arc<dyn RTPWriter + Send + Sync>, feedback: VideoFeedback) -> Self {
        Self {
            writer,
            fec: feedback.fec_payloads(),
            feedback,
            schedule: Mutex::default(),
        }
    }
}

#[async_trait]
impl RTPWriter for PacedWriter {
    async fn write(&self, packet: &Packet, attrs: &Attributes) -> Result<usize, Error> {
        let requested = Instant::now();
        if self.fec.is_some_and(|types| {
            packet.header.payload_type == types.red && !types.is_parity(packet)
        }) && self.feedback.avoid_repair(packet).await
        {
            return Ok(0);
        }
        let mut schedule = self.schedule.lock().await;
        let now = Instant::now();
        let (rate, cooldown, burst) = self.feedback.budget(now);
        let Some(repair) = schedule.allow(packet, requested, cooldown) else {
            self.feedback.suppressed();
            return Ok(0);
        };
        let idr = schedule.is_keyframe(packet, repair, self.fec);
        let wait = schedule.reserve(
            now,
            packet.marshal_size() + TRANSPORT_OVERHEAD,
            rate,
            burst,
            idr,
        );
        let elapsed = if wait.is_zero() {
            Duration::ZERO
        } else {
            let start = Instant::now();
            tokio::time::sleep_until((now + wait).into()).await;
            start.elapsed()
        };
        let n = self.writer.write(packet, attrs).await?;
        schedule.written(packet, repair, Instant::now(), self.fec);
        self.feedback.paced(wait, elapsed, repair);
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use webrtc::rtp::header::Header;

    fn packet(seq: u16, timestamp: u32, marker: bool, payload: &'static [u8]) -> Packet {
        Packet {
            header: Header {
                sequence_number: seq,
                timestamp,
                marker,
                ..Default::default()
            },
            payload: bytes::Bytes::from_static(payload),
        }
    }

    #[test]
    fn shared_budget_bounds_bursts_and_never_banks_idle_time() {
        let start = Instant::now();
        let mut b = Budget::default();
        let rate = Some(1_000_000);
        assert_eq!(b.reserve(start, 1250, rate, false), Duration::ZERO);
        assert_eq!(b.reserve(start, 1250, rate, false), Duration::ZERO);
        assert_eq!(
            b.reserve(start, 1250, rate, false),
            Duration::from_millis(10)
        );
        assert_eq!(
            b.reserve(start + Duration::from_millis(12), 1250, rate, false),
            Duration::from_millis(8)
        );
        let idle = start + Duration::from_secs(2);
        assert_eq!(b.reserve(idle, 2500, rate, false), Duration::ZERO);
        assert_eq!(
            b.reserve(idle, 1250, rate, false),
            Duration::from_millis(10)
        );
        assert_eq!(b.reserve(idle, 1250, None, false), Duration::ZERO);
        assert_eq!(b.reserve(idle, 1250, rate, false), Duration::ZERO);
    }

    #[test]
    fn reject_duplicate_repairs_but_preserve_the_idle_tail_and_the_latest_idr() {
        let mut s = Schedule::default();
        let now = Instant::now();
        let at = |ms| now + Duration::from_millis(ms);
        let request = |s: &mut Schedule, p: &Packet, at| s.allow(p, at, Duration::from_millis(35));
        let tail = packet(u16::MAX, 1, true, &[1]);
        assert_eq!(request(&mut s, &tail, now), Some(false));
        assert_eq!(request(&mut s, &tail, at(5)), Some(true));
        s.written(&tail, true, at(8), None);
        assert_eq!(request(&mut s, &tail, at(18)), None);
        assert_eq!(request(&mut s, &tail, at(1000)), Some(true));
        let first = packet(0, 2, false, &[28, 0x85]);
        assert_eq!(request(&mut s, &first, at(1100)), Some(false));
        s.written(&first, false, at(1101), None);
        assert_eq!(request(&mut s, &tail, at(1190)), Some(true));
        let last = packet(1, 2, true, &[28, 0x45]);
        assert_eq!(request(&mut s, &last, at(1200)), Some(false));
        s.written(&last, false, at(1201), None);
        assert_eq!(request(&mut s, &tail, at(2250)), None);
        assert_eq!(request(&mut s, &first, at(2250)), Some(true));
        assert_eq!(request(&mut s, &last, at(2250)), Some(true));
        assert_eq!(
            request(&mut s, &packet(0, 3, true, &[1]), at(2251)),
            Some(false)
        );
    }

    #[test]
    fn stable_latency_and_sparse_or_stale_samples_do_not_infer_queue_growth() {
        let now = Instant::now();
        let mut d = Delivery::default();
        for i in 0..=10 {
            let sent = now + Duration::from_millis(i * 10);
            assert_eq!(
                d.received(
                    sent,
                    i as i64 * 10000,
                    1200,
                    sent + Duration::from_millis(220)
                ),
                None
            );
        }
        assert_eq!(
            d.received(now, 999_999, 1200, now + Duration::from_secs(1)),
            None
        );
        assert_eq!(d.rate(4_000_000, now + Duration::from_secs(2)), None);
        assert_eq!(d.growth_windows, 0);
    }

    #[test]
    fn clean_delivery_keeps_one_frame_together_but_never_banks_an_unbounded_burst() {
        let now = Instant::now();
        let mut d = Delivery {
            last_feedback: Some(now),
            ..Default::default()
        };
        let rate = d.rate(4_000_000, now);
        assert!(d.frame_burst_allowed(now));
        let mut b = Budget::default();
        for _ in 0..20 {
            assert_eq!(b.reserve(now, 1250, rate, true), Duration::ZERO);
        }
        assert!(b.reserve(now, 1250, rate, true) > Duration::ZERO);
        let later = now + Duration::from_secs(1);
        assert!(b.reserve(later, 48_001, Some(60_000_000), true) > Duration::ZERO);
        d.limit = Some((16_000_000, now));
        assert!(!d.frame_burst_allowed(now));
        assert!(Budget::default().reserve(now, 5000, rate, false) > Duration::ZERO);
        assert!(!d.frame_burst_allowed(now + Duration::from_secs(3)));
        assert!(d.frame_burst_allowed(now + Duration::from_secs(6)));
    }

    #[test]
    fn fast_bursts_require_recent_dense_delivery_and_stop_on_queue_growth() {
        let t = Instant::now();
        let mut d = Delivery::default();
        for i in 0..=8 {
            let sent = t + Duration::from_micros(i * 200);
            assert_eq!(d.burst(sent), Burst::Normal);
            assert_eq!(d.received(sent, i as i64 * 250, 1250, sent), None);
        }
        let at = t + Duration::from_millis(2);
        assert_eq!(d.burst(at), Burst::Fast);
        assert_eq!(d.burst(at + FRESH), Burst::Normal);
        for i in 1..=5 {
            let sent = at + Duration::from_millis(i);
            d.received(
                sent,
                2000 + i as i64 * 8500,
                1200,
                sent + Duration::from_millis(55),
            );
        }
        assert_eq!(d.growth_windows, 1);
        assert_eq!(d.burst(at + Duration::from_millis(80)), Burst::Limited);
        assert_eq!(d.burst(at + Duration::from_secs(4)), Burst::Limited);
        assert_eq!(d.burst(at + Duration::from_secs(7)), Burst::Normal);
        d.reset();
        for i in 0..=32 {
            let sent = t + Duration::from_millis(i);
            d.received(sent, i as i64 * 1000, 1250, sent);
            assert_eq!(d.burst(sent), Burst::Normal);
        }
    }

    #[test]
    fn fast_keyframes_have_a_bounded_allowance_separate_from_subsequent_frames() {
        let now = Instant::now();
        let mut s = Schedule::default();
        let rate = Some(6_000_000);
        for _ in 0..50 {
            assert_eq!(
                s.reserve(now, 1280, rate, Burst::Fast, true),
                Duration::ZERO
            );
        }
        assert!(s.reserve(now, 1280, rate, Burst::Fast, true) > Duration::ZERO);
        let next = now + Duration::from_millis(16);
        assert_eq!(
            s.reserve(next, 40_000, rate, Burst::Fast, false),
            Duration::ZERO
        );
        assert!(s.reserve(next, 10_000, rate, Burst::Fast, false) > Duration::ZERO);
        let later = now + Duration::from_secs(1);
        assert_eq!(
            s.reserve(later, 64_000, rate, Burst::Fast, true),
            Duration::ZERO
        );
        assert!(s.reserve(later, 1280, rate, Burst::Fast, true) > Duration::ZERO);
        assert!(s.reserve(later, 5000, rate, Burst::Limited, true) > Duration::ZERO);
        assert!(s.reserve(later, 1250, rate, Burst::Limited, false) > Duration::ZERO);
        assert!(
            s.reserve(
                later + Duration::from_secs(1),
                180_000,
                rate,
                Burst::Fast,
                true
            ) > Duration::ZERO
        );
    }

    #[test]
    fn fast_keyframes_batch_timer_wakeups_without_borrowing_the_next_frame_budget() {
        let start = Instant::now();
        let mut now = start;
        let mut s = Schedule::default();
        let mut wakeups = 0;
        for _ in 0..364 {
            let wait = s.reserve(now, 1000, Some(6_000_000), Burst::Fast, true);
            if !wait.is_zero() {
                wakeups += 1;
                now += wait;
            }
        }
        assert_eq!(now.duration_since(start), Duration::from_millis(60));
        assert_eq!(wakeups, 20);
        assert_eq!(
            s.reserve(now, 40_000, Some(6_000_000), Burst::Fast, false),
            Duration::ZERO
        );
        assert!(s.reserve(now, 10_000, Some(6_000_000), Burst::Fast, false) > Duration::ZERO);
    }

    #[test]
    fn slow_and_congested_links_keep_one_shared_packet_budget_without_batching() {
        let now = Instant::now();
        for burst in [Burst::Normal, Burst::Limited] {
            let mut s = Schedule::default();
            let rate = Some(2_000_000);
            assert_eq!(s.reserve(now, 2500, rate, burst, true), Duration::ZERO);
            assert_eq!(
                s.reserve(now, 125, rate, burst, false),
                Duration::from_micros(500)
            );
            assert_eq!(
                s.reserve(now, 1250, rate, burst, true),
                Duration::from_micros(5500)
            );
        }
    }

    #[test]
    fn high_rate_limited_and_normal_pacing_batch_wakeups_without_losing_credit() {
        for overshoot_us in [0u64, 1500u64] {
            let start = Instant::now();
            let mut now = start;
            let mut s = Schedule::default();
            let mut wakeups = 0usize;
            for _ in 0..168 {
                let wait = s.reserve(now, 1250, Some(18_000_000), Burst::Limited, false);
                if !wait.is_zero() {
                    assert!(wait >= PACING_BATCH);
                    wakeups += 1;
                    now += wait + Duration::from_micros(overshoot_us);
                }
            }
            assert!(wakeups <= 32);
            let elapsed = now.duration_since(start);
            assert!(elapsed >= Duration::from_millis(84));
            assert!(elapsed <= Duration::from_millis(96));
        }

        let now = Instant::now();
        let mut capped = Budget::default();
        assert_eq!(
            capped.reserve(now, LIMITED_MAX_BURST_BYTES, Some(60_000_000), false),
            Duration::ZERO
        );
        assert!(capped.reserve(now, 1250, Some(60_000_000), false) > Duration::ZERO);

        let mut normal = Schedule::default();
        assert_eq!(
            normal.reserve(now, 48_000, Some(18_000_000), Burst::Normal, false),
            Duration::ZERO
        );
        assert_eq!(
            normal.reserve(now, 1250, Some(18_000_000), Burst::Normal, false),
            PACING_BATCH
        );
    }

    #[test]
    fn a_fast_observation_is_not_reused_after_reset_or_a_long_capture_gap() {
        let t = Instant::now();
        for reset in [false, true] {
            let mut d = Delivery::default();
            for i in 0..=10 {
                d.received(t, i * 100, 1000, t);
            }
            assert_eq!(d.burst(t), Burst::Fast);
            let resumed = t + Duration::from_millis(480);
            if reset {
                d.reset();
            } else {
                d.received(resumed, 481_000, 1000, resumed);
            }
            assert_eq!(d.burst(resumed), Burst::Normal);
        }
    }

    #[test]
    fn a_single_delay_spike_or_one_sparse_burst_does_not_limit_the_stream() {
        let start = Instant::now();
        let mut d = Delivery::default();
        for i in 0..=6 {
            let sent = start + Duration::from_millis(i * 3);
            let arrival = i as i64 * 3000 + if i == 6 { 35_000 } else { 0 };
            assert_eq!(
                d.received(sent, arrival, 1200, sent + Duration::from_millis(100)),
                None
            );
        }
        for i in 1..=3 {
            let sent = start + Duration::from_millis(18 + i * 3);
            assert_eq!(
                d.received(
                    sent,
                    53_000 + i as i64 * 16000,
                    1200,
                    sent + Duration::from_millis(120)
                ),
                None
            );
        }
        assert_eq!(d.growth_windows, 0);
        assert!(d.limit(start + Duration::from_millis(180)).is_none());
    }

    #[test]
    fn recovery_requires_fresh_clean_windows_and_stops_on_renewed_pressure() {
        let now = Instant::now();
        let mut d = Delivery {
            limit: Some((1_200_000, now)),
            ..Default::default()
        };
        let after = now + Duration::from_secs(3);
        for i in 0..=15 {
            let sent = after + Duration::from_millis(i * 9);
            assert_eq!(
                d.received(
                    sent,
                    i as i64 * 9_000,
                    1100,
                    sent + Duration::from_millis(40)
                ),
                None
            );
            if i == 10 {
                assert_eq!(
                    d.rate(800_000, sent + Duration::from_millis(40)),
                    Some(1_500_000)
                );
            }
        }
        assert_eq!(
            d.rate(800_000, after + Duration::from_millis(180)),
            Some(2_400_000)
        );
        for i in 1..=5 {
            let sent = after + Duration::from_millis(135 + i * 3);
            d.received(
                sent,
                135_000 + i as i64 * 9_000,
                1100,
                sent + Duration::from_millis(80),
            );
        }
        assert!(d.rate(800_000, after + Duration::from_millis(240)).unwrap() < 1_000_000);
        assert_eq!(
            d.rate(
                800_000,
                after + Duration::from_secs(1) + Duration::from_millis(240)
            ),
            None
        );
    }

    #[test]
    fn receiver_clock_wrap_and_reordering_keep_a_single_valid_delivery_window() {
        let mut d = Delivery::default();
        let start = Instant::now();
        let now = start + Duration::from_millis(200);
        let mut limit = None;
        for i in 0..=6 {
            let sent = start + Duration::from_millis(i * 4);
            let arrival = (CLOCK_PERIOD_US - 24000 + i as i64 * 8000) % CLOCK_PERIOD_US;
            limit = d.received(sent, arrival, 1000, now);
            if i == 5 {
                assert_eq!(d.received(start, arrival + 8200, 1000, now), None);
                assert_eq!(d.received(sent, arrival - 600, 1000, now), None);
            }
        }
        assert_eq!(limit, Some(1_000_000));
        assert_eq!(d.rate(4_000_000, now), Some(920_000));
        assert!(!d.permits_boost(now));
        assert!(d.permits_boost(now + Duration::from_secs(1)));
        assert_eq!(d.rate(4_000_000, now + Duration::from_secs(1)), None);
        d.reset();
        assert!(d.limit.is_none());
    }

    #[test]
    fn keyframe_credit_excludes_repairs_and_parity_even_with_the_same_timestamp() {
        let mut s = Schedule::default();
        let now = Instant::now();
        let types = Some(Payloads { red: 109, fec: 101 });
        let mut p = packet(1, 42, false, &[106, 28, 0x85]);
        p.header.payload_type = 109;
        assert!(s.is_keyframe(&p, false, types));
        assert!(!s.is_keyframe(&p, true, types));
        s.written(&p, false, now, types);
        p.payload = bytes::Bytes::from_static(&[101, 28, 0x85]);
        assert!(!s.is_keyframe(&p, false, types));
        p.payload = bytes::Bytes::from_static(&[106, 28, 0x45]);
        assert!(s.is_keyframe(&p, false, types));
        p.header.marker = true;
        s.written(&p, false, now, types);
        assert!(!s.is_keyframe(&packet(2, 43, true, &[1]), false, None));
        assert!(s.is_keyframe(&packet(3, 44, true, &[0x65]), false, None));
    }

    #[test]
    fn red_preserves_keyframe_detection_and_parity_is_not_a_nal_unit() {
        let mut schedule = Schedule::default();
        let types = Some(Payloads { red: 109, fec: 101 });
        let mut p = packet(1, 42, true, &[106, 28, 0x85]);
        p.header.payload_type = 109;
        let now = Instant::now();
        schedule.written(&p, false, now, types);
        assert_eq!(schedule.last_idr, Some((42, now)));
        p.payload = bytes::Bytes::from_static(&[101, 5]);
        p.header.timestamp = 43;
        schedule.written(&p, false, now, types);
        assert_eq!(schedule.last_idr, Some((42, now)));
    }

    #[test]
    fn frame_spacing_jitter_requires_fresh_fast_delivery_to_avoid_throttling() {
        let start = Instant::now();
        for (idle_ms, limited) in [(0, false), (900, true)] {
            let mut d = Delivery::default();
            for i in 0..=10 {
                let sent = start + Duration::from_micros(i * 100);
                d.received(sent, i as i64 * 100, 1150, sent);
            }
            let base = start + Duration::from_millis(idle_ms + 1);
            let now = base + Duration::from_millis(120);
            for i in 0..=12 {
                let sent_us = (i / 4) * 16_000 + (i % 4) * 200;
                let arrival_us = (i / 4) * 26_000 + (i % 4) * 1_100;
                let sent = base + Duration::from_micros(sent_us);
                d.received(sent, (idle_ms * 1000 + 1000 + arrival_us) as i64, 1150, now);
            }
            assert_eq!(d.limit(now).is_some(), limited);
        }
    }

    #[test]
    fn isolated_drag_windows_pace_without_reducing_the_encoder_target() {
        let start = Instant::now();
        let mut d = Delivery::default();
        for (ms, bps) in [
            (0, 9_359_763),
            (769, 3_241_714),
            (5515, 2_820_473),
            (6477, 1_654_666),
        ] {
            let now = start + Duration::from_millis(ms);
            d.last_feedback = Some(now);
            d.record_growth(bps, now, now);
            assert_eq!(d.limit(now), Some(bps));
            assert_eq!(d.confirmed_rate(), None);
            assert_eq!(d.limit(now + GROWTH_CONFIRMATION), None);
        }
        assert_eq!(d.growth_windows, 4);
    }

    #[test]
    fn consecutive_pressure_requires_fresh_send_and_feedback_times() {
        let t = Instant::now();
        for (sent_ms, feedback_ms, expected) in
            [(50, 50, Some(900_000)), (300, 0, None), (50, 300, None)]
        {
            let mut d = Delivery::default();
            let now = t + Duration::from_millis(350);
            d.record_growth(1_200_000, t, now);
            d.record_growth(
                900_000,
                t + Duration::from_millis(sent_ms),
                now + Duration::from_millis(feedback_ms),
            );
            assert_eq!(d.confirmed_rate(), expected);
            d.reset();
            d.record_growth(900_000, t, now);
            assert_eq!(d.confirmed_rate(), None);
        }
    }

    #[test]
    fn clean_windows_break_confirmation_and_release_temporary_pacing() {
        let t = Instant::now();
        let mut d = Delivery::default();
        let mut micros = 0;
        let mut arrival = 0;
        d.received(t, 0, 1000, t);
        for (step, pressure) in [true, false, true, false, false, false, true, true]
            .into_iter()
            .enumerate()
        {
            for _ in 0..6 {
                micros += if pressure { 4000 } else { 8000 };
                arrival += 8000;
                let sent = t + Duration::from_micros(micros);
                d.received(sent, arrival, 1000, sent + Duration::from_millis(100));
            }
            assert_eq!(d.confirmed_rate(), (step == 7).then_some(1_000_000));
            if step == 5 {
                let now = t + Duration::from_micros(micros) + Duration::from_millis(100);
                assert!(d.limit(now).is_none());
                assert_eq!(d.rate(800_000, now), Some(2_000_000));
                assert_eq!(d.burst(now), Burst::Limited);
                d.fast_delivery = Some(now);
                assert_eq!(d.burst(now), Burst::Fast);
                d.fast_delivery = None;
            }
        }
    }

    #[test]
    fn app_limited_sparse_windows_do_not_infer_queue_growth() {
        let start = Instant::now();
        let mut small = Delivery::default();
        for i in 0..=6 {
            let sent = start + Duration::from_millis(i * 4);
            let arrival = i as i64 * 9_000;
            assert_eq!(
                small.received(sent, arrival, 400, sent + Duration::from_millis(80)),
                None
            );
        }
        assert_eq!(small.growth_windows, 0);
        assert!(small.limit(start + Duration::from_millis(120)).is_none());

        let mut sparse = Delivery::default();
        let samples = [
            (0u64, 0i64),
            (6, 9_500),
            (12, 19_000),
            (18, 28_500),
            (24, 38_000),
            (100, 130_000),
        ];
        for (sent_ms, arrival_us) in samples {
            let sent = start + Duration::from_millis(sent_ms);
            assert_eq!(
                sparse.received(sent, arrival_us, 1000, sent + Duration::from_millis(80)),
                None
            );
        }
        assert_eq!(sparse.growth_windows, 0);
        assert!(sparse.limit(start + Duration::from_millis(240)).is_none());
    }
}

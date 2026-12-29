use std::time::{Duration, Instant};

use webrtc::rtcp::transport_feedbacks::transport_layer_nack::TransportLayerNack;
use webrtc::rtp::packet::Packet;

use crate::video_fec::Payloads;

const CAPACITY: usize = 1024;
const MAX_AGE: Duration = Duration::from_millis(400);
const MAX_WAIT: Duration = Duration::from_millis(40);
const STARTUP_WAIT: Duration = Duration::from_millis(10);
const MAX_REPORT_GAP: Duration = Duration::from_millis(200);
const SAMPLES: usize = 5;

#[derive(Default)]
struct FeedbackTiming {
    last: Option<(Instant, Instant)>,
    intervals: [Duration; SAMPLES],
    delays: [Duration; SAMPLES],
    count: usize,
}

impl FeedbackTiming {
    fn record(&mut self, newest_sent: Instant, now: Instant) {
        let delay = now.saturating_duration_since(newest_sent);
        if delay >= MAX_AGE {
            return;
        }
        if let Some((last, sent)) = self.last {
            if newest_sent <= sent || now <= last {
                return;
            }
            let gap = now.duration_since(last);
            if gap > MAX_REPORT_GAP {
                self.count = 0;
            } else {
                self.intervals.rotate_right(1);
                self.delays.rotate_right(1);
                self.intervals[0] = gap;
                self.delays[0] = delay;
                self.count = (self.count + 1).min(SAMPLES);
            }
        }
        self.last = Some((now, newest_sent));
    }

    fn deadline(&self, now: Instant, parity_sent: Instant, limit: Instant) -> Instant {
        let cold = limit.min(now + STARTUP_WAIT);
        let Some((last, sent)) = self.last else {
            return cold;
        };
        if sent >= parity_sent || now.saturating_duration_since(last) >= MAX_REPORT_GAP {
            return now;
        }
        if self.count < 3 {
            return cold;
        }
        let mut intervals = self.intervals;
        let recent = &mut intervals[..self.count];
        recent.sort_unstable();
        let period = recent[self.count / 2];
        for gap in recent.iter_mut() {
            *gap = gap.abs_diff(period);
        }
        recent.sort_unstable();
        let slack =
            (recent[self.count / 2] * 2 + Duration::from_millis(3)).min(Duration::from_millis(9));
        let next = last + period;
        let earliest = parity_sent
            + self.delays[..self.count]
                .iter()
                .copied()
                .min()
                .unwrap_or_default();
        if next > limit + slack || next + slack < earliest || next + slack <= now {
            return now;
        }
        limit.min(next + slack)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Group {
    base: u16,
    mask: u16,
    parity: u16,
}

impl Group {
    fn media(self) -> impl Iterator<Item = u16> {
        (0..16).filter_map(move |bit| {
            (self.mask & (0x8000 >> bit) != 0).then_some(self.base.wrapping_add(bit))
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Receipt {
    Unknown,
    Missing,
    Received,
}

struct Member {
    sequence: u16,
    timestamp: u32,
    ssrc: u32,
    transport: u16,
    sent: Instant,
    group: Option<Group>,
    receipt: Receipt,
    requested: bool,
    deadline: Option<Instant>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Send,
    Covered,
    Wait(Instant),
}

#[derive(Default)]
pub struct RepairWindow {
    members: Vec<Option<Member>>,
    timing: FeedbackTiming,
    pub deferred: u64,
    pub avoided: u64,
    pub fallback: u64,
    pub wait_us: u64,
    pub fallback_wait_us: u64,
}

impl RepairWindow {
    pub fn clear(&mut self) {
        self.members.clear();
        self.timing = FeedbackTiming::default();
    }

    pub fn feedback(&mut self, newest_sent: Instant, now: Instant) {
        self.timing.record(newest_sent, now);
    }

    pub fn finish_wait(&mut self, elapsed: Duration, fallback: bool) {
        let us = elapsed.as_micros() as u64;
        self.wait_us += us;
        if fallback {
            self.fallback += 1;
            self.fallback_wait_us += us;
        }
    }

    fn get(&self, seq: u16) -> Option<&Member> {
        self.members
            .get(usize::from(seq) % CAPACITY)?
            .as_ref()
            .filter(|m| m.sequence == seq)
    }

    fn get_mut(&mut self, seq: u16) -> Option<&mut Member> {
        self.members
            .get_mut(usize::from(seq) % CAPACITY)?
            .as_mut()
            .filter(|m| m.sequence == seq)
    }

    pub fn sent(&mut self, p: &Packet, types: Payloads, number: u16, now: Instant) -> Option<u16> {
        if p.header.payload_type != types.red {
            return None;
        }
        let seq = p.header.sequence_number;
        let ssrc = p.header.ssrc;
        let timestamp = p.header.timestamp;
        if self
            .get(seq)
            .is_some_and(|m| m.ssrc == ssrc && m.timestamp == timestamp)
        {
            return None;
        }
        if self.members.is_empty() {
            self.members.resize_with(CAPACITY, || None);
        }
        self.members[usize::from(seq) % CAPACITY] = Some(Member {
            sequence: seq,
            timestamp,
            ssrc,
            transport: number,
            sent: now,
            group: None,
            receipt: Receipt::Unknown,
            requested: false,
            deadline: None,
        });
        if let Some((base, mask)) = types.protected_sequences(p) {
            let group = Group {
                base,
                mask,
                parity: seq,
            };
            if group.media().all(|id| {
                self.get(id).is_some_and(|m| {
                    m.ssrc == ssrc
                        && m.group.is_none()
                        && now.saturating_duration_since(m.sent) < MAX_AGE
                })
            }) {
                for id in group.media().chain([seq]) {
                    if let Some(m) = self.get_mut(id) {
                        m.group = Some(group);
                    }
                }
            }
        }
        Some(seq)
    }

    pub fn report(&mut self, seq: u16, transport: u16, missing: bool) {
        if let Some(m) = self.get_mut(seq).filter(|m| m.transport == transport) {
            m.receipt = if missing {
                Receipt::Missing
            } else {
                Receipt::Received
            };
        }
    }

    pub fn nack(&mut self, nack: &TransportLayerNack, now: Instant) {
        if self.members.is_empty() {
            return;
        }
        let ids = || nack.nacks.iter().copied().flatten();
        let mut deadline = now + MAX_WAIT;
        let mut groups = [None; 3];
        let mut latest_parity = None;
        for (index, seq) in ids().enumerate() {
            let Some(m) = self.get(seq).filter(|m| m.ssrc == nack.media_ssrc) else {
                deadline = now;
                break;
            };
            let age = now.saturating_duration_since(m.sent);
            let Some(parity) = m.group.and_then(|g| self.get(g.parity)) else {
                deadline = now;
                break;
            };
            if index >= groups.len()
                || groups.contains(&m.group)
                || m.requested
                || age >= MAX_AGE
                || parity.sequence == seq
                || parity.requested
                || parity.receipt == Receipt::Missing
            {
                deadline = now;
                break;
            }
            groups[index] = m.group;
            latest_parity = Some(parity.sent.max(latest_parity.unwrap_or(parity.sent)));
            deadline = deadline.min(now + age / 2);
        }
        if let Some(sent) = latest_parity.filter(|_| deadline > now) {
            deadline = self.timing.deadline(now, sent, deadline);
        }
        for seq in ids() {
            if let Some(m) = self.get_mut(seq).filter(|m| m.ssrc == nack.media_ssrc) {
                m.deadline = (!m.requested).then_some(deadline);
                m.requested = true;
            }
        }
    }

    pub fn decide(&self, p: &Packet, now: Instant) -> Decision {
        let seq = p.header.sequence_number;
        let Some(m) = self.get(seq) else {
            return Decision::Send;
        };
        let (Some(group), Some(deadline)) = (m.group, m.deadline) else {
            return Decision::Send;
        };
        if m.timestamp != p.header.timestamp || m.ssrc != p.header.ssrc || group.parity == seq {
            return Decision::Send;
        }
        let mut pending = false;
        for id in group.media().chain([group.parity]) {
            let Some(other) = self.get(id) else {
                return Decision::Send;
            };
            if other.group != Some(group)
                || other.ssrc != m.ssrc
                || now.saturating_duration_since(other.sent) >= MAX_AGE
            {
                return Decision::Send;
            }
            if id != seq {
                if other.requested || other.receipt == Receipt::Missing {
                    return Decision::Send;
                }
                pending |= other.receipt == Receipt::Unknown;
            }
        }
        if !pending {
            Decision::Covered
        } else if now < deadline {
            Decision::Wait(deadline)
        } else {
            Decision::Send
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use webrtc::rtcp::transport_feedbacks::transport_layer_nack::NackPair;
    use webrtc::rtp::header::Header;

    const TYPES: Payloads = Payloads { red: 109, fec: 115 };

    fn media(seq: u16) -> Packet {
        Packet {
            header: Header {
                ssrc: 7,
                timestamp: 90,
                sequence_number: seq,
                payload_type: TYPES.red,
                ..Default::default()
            },
            payload: vec![106, 2].into(),
        }
    }

    fn nack(seq: u16, bits: u16) -> TransportLayerNack {
        TransportLayerNack {
            media_ssrc: 7,
            sender_ssrc: 5,
            nacks: vec![NackPair {
                packet_id: seq,
                lost_packets: bits,
            }],
        }
    }

    fn feedback_clock(last: Instant, period_ms: u64) -> FeedbackTiming {
        let mut timing = FeedbackTiming::default();
        for i in (0..=5).rev() {
            let at = last - Duration::from_millis(i * period_ms);
            timing.record(at - Duration::from_millis(90), at);
        }
        timing
    }

    #[test]
    fn deadline_follows_the_report_phase_and_the_parity_send_time() {
        let now = Instant::now();
        let ms = Duration::from_millis;
        let timing = feedback_clock(now - ms(52), 60);
        let limit = now + MAX_WAIT;
        assert_eq!(timing.deadline(now, now - ms(90), limit), now + ms(11));
        assert_eq!(timing.deadline(now, now - ms(72), limit), now);
        assert_eq!(timing.deadline(now, now - ms(145), limit), now);
        assert_eq!(timing.deadline(now, now - ms(90), now + ms(7)), now + ms(7));
        assert_eq!(timing.deadline(now, now - ms(90), now + ms(4)), now);
        let too_late = feedback_clock(now - ms(12), 60);
        assert_eq!(too_late.deadline(now, now - ms(90), limit), now);
    }

    #[test]
    fn a_stable_clock_preserves_all_reachable_reports_without_waiting_a_full_cycle() {
        let now = Instant::now();
        let ms = Duration::from_millis;
        for phase in 1..=60 {
            let timing = feedback_clock(now - ms(phase), 60);
            let due = 60 - phase;
            for skew in [0, 10, 25, 40, 55] {
                let sent = now - ms(90 - skew);
                let deadline = timing.deadline(now, sent, now + MAX_WAIT);
                assert!((now..=now + MAX_WAIT).contains(&deadline));
                if due >= skew && due <= 40 {
                    assert!(deadline >= now + ms(due));
                } else if due + 3 < skew || due > 43 {
                    assert_eq!(deadline, now);
                }
            }
        }
    }

    #[test]
    fn late_duplicate_and_isolated_slow_reports_do_not_move_the_next_deadline() {
        let now = Instant::now();
        let ms = Duration::from_millis;
        let mut timing = feedback_clock(now - ms(157), 60);
        timing.record(now - ms(120), now - ms(30));
        timing.record(now - ms(120), now - ms(25));
        timing.record(now - ms(140), now - ms(20));
        let limit = now + MAX_WAIT;
        assert_eq!(timing.deadline(now, now - ms(80), limit), now + ms(33));
        timing.record(now - MAX_AGE, now);
        assert_eq!(timing.deadline(now, now - ms(80), limit), now + ms(33));
        let late = now + ms(50);
        assert_eq!(timing.deadline(late, now - ms(80), late + MAX_WAIT), late);
    }

    #[test]
    fn missing_feedback_disables_waiting_and_restart_uses_a_short_budget() {
        let now = Instant::now();
        let ms = Duration::from_millis;
        let mut timing = FeedbackTiming::default();
        assert_eq!(
            timing.deadline(now, now - ms(50), now + MAX_WAIT),
            now + STARTUP_WAIT
        );
        assert_eq!(timing.deadline(now, now - ms(50), now + ms(3)), now + ms(3));
        timing = feedback_clock(now - ms(280), 60);
        assert_eq!(timing.deadline(now, now - ms(90), now + MAX_WAIT), now);
        timing.record(now - ms(100), now);
        assert_eq!(
            timing.deadline(now, now - ms(90), now + MAX_WAIT),
            now + STARTUP_WAIT
        );
        for i in 1..=5 {
            let at = now + ms(i * 20);
            timing.record(at - ms(90), at);
        }
        let at = now + ms(115);
        assert_eq!(timing.deadline(at, at - ms(90), at + MAX_WAIT), at + ms(8));
    }

    fn group(now: Instant) -> RepairWindow {
        let mut w = RepairWindow {
            timing: feedback_clock(now - Duration::from_millis(20), 60),
            ..Default::default()
        };
        let sent = now - Duration::from_millis(90);
        for i in 0..7u16 {
            let seq = 65533u16.wrapping_add(i);
            w.sent(&media(seq), TYPES, i, sent);
        }
        let mut parity = media(4);
        parity.payload = vec![
            TYPES.fec, 0, 0, 255, 253, 0, 0, 0, 0, 0, 0, 0, 1, 0x92, 0, 3,
        ]
        .into();
        w.sent(&parity, TYPES, 7, sent);
        w
    }

    #[test]
    fn interleaved_mask_across_wrap_requires_every_other_receipt_and_only_skips_once() {
        let now = Instant::now();
        let mut w = group(now);
        let packet = media(0);
        w.nack(&nack(0, 0), now);
        w.report(65533, 0, false);
        w.report(3, 6, false);
        w.report(0, 3, true);
        w.report(1, 4, true);
        w.report(4, 123, false);
        assert_eq!(w.decide(&packet, now), Decision::Wait(now + MAX_WAIT));
        w.report(4, 7, false);
        assert_eq!(w.decide(&packet, now), Decision::Covered);
        w.nack(&nack(0, 0), now);
        assert_eq!(w.decide(&packet, now), Decision::Send);
    }

    #[test]
    fn different_lanes_share_the_latest_parity_and_the_shortest_wait_bound() {
        let now = Instant::now();
        let ms = Duration::from_millis;
        let mut w = group(now);
        let mut parity = media(5);
        parity.payload = vec![
            TYPES.fec, 0, 0, 255, 254, 0, 0, 0, 0, 0, 0, 0, 1, 0x90, 0, 3,
        ]
        .into();
        w.sent(&parity, TYPES, 8, now - ms(75));
        w.timing = feedback_clock(now - ms(52), 60);
        w.nack(&nack(0, 1), now);
        assert_eq!(w.decide(&media(0), now), Decision::Send);
        assert_eq!(w.decide(&media(1), now), Decision::Send);
        let mut w = group(now);
        w.sent(&parity, TYPES, 8, now - ms(85));
        w.timing = feedback_clock(now - ms(52), 60);
        w.nack(&nack(0, 1), now);
        for seq in [0, 1] {
            assert_eq!(w.decide(&media(seq), now), Decision::Wait(now + ms(11)));
            assert_eq!(w.decide(&media(seq), now + ms(11)), Decision::Send);
        }
    }

    #[test]
    fn a_bad_forecast_only_bypasses_waiting_and_never_confirms_receipt() {
        let now = Instant::now();
        let mut w = group(now);
        w.timing = feedback_clock(now - Duration::from_millis(5), 60);
        w.nack(&nack(0, 0), now);
        assert_eq!(w.decide(&media(0), now), Decision::Send);
        for (seq, number) in [(4, 7), (65533, 0), (3, 6)] {
            w.report(seq, number, false);
        }
        assert_eq!(w.decide(&media(0), now), Decision::Covered);
        w.nack(&nack(0, 0), now);
        assert_eq!(w.decide(&media(0), now), Decision::Send);
    }

    #[test]
    fn missing_parity_second_loss_or_a_new_request_bypass_the_wait() {
        let now = Instant::now();
        for (seq, number) in [(4, 7), (3, 6)] {
            let mut w = group(now);
            w.nack(&nack(0, 0), now);
            w.report(seq, number, true);
            assert_eq!(w.decide(&media(0), now), Decision::Send);
        }
        for other in [0, 3, 4] {
            let mut w = group(now);
            w.nack(&nack(0, 0), now);
            w.nack(&nack(other, 0), now);
            assert_eq!(w.decide(&media(0), now), Decision::Send);
            assert_eq!(w.decide(&media(other), now), Decision::Send);
        }
    }

    #[test]
    fn batch_with_a_second_gap_or_unprotected_packet_does_not_block_the_responder() {
        let now = Instant::now();
        for other in [1, 3, 4, 5] {
            let mut w = group(now);
            w.nack(&nack(0, 1 << (other - 1)), now);
            assert_eq!(w.decide(&media(0), now), Decision::Send);
            assert_eq!(w.decide(&media(other), now), Decision::Send);
        }
    }

    #[test]
    fn timeouts_overwrites_wrong_stream_and_suspension_fail_open() {
        let now = Instant::now();
        let mut w = group(now);
        w.nack(&nack(0, 0), now);
        let mut other = media(0);
        other.header.ssrc += 1;
        assert_eq!(w.decide(&other, now), Decision::Send);
        other.header.ssrc = 7;
        other.header.timestamp += 1;
        assert_eq!(w.decide(&other, now), Decision::Send);
        assert_eq!(w.decide(&media(0), now + MAX_WAIT), Decision::Send);
        for (seq, number) in [(4, 7), (3, 6), (65533, 0)] {
            w.report(seq, number, false);
        }
        assert_eq!(w.decide(&media(0), now + MAX_AGE), Decision::Send);
        assert_eq!(w.sent(&media(3), TYPES, 8, now), None);
        assert_eq!(w.decide(&media(0), now), Decision::Covered);
        w.sent(&media(CAPACITY as u16 + 3), TYPES, 9, now);
        assert_eq!(w.decide(&media(0), now), Decision::Send);
        w.clear();
        assert_eq!(w.decide(&media(0), now), Decision::Send);
    }
}

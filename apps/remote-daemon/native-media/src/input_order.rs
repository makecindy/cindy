use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{mpsc, Mutex, Notify};
use webrtc::data_channel::RTCDataChannel;

use crate::protocol::{HostEvent, MAX_DATACHANNEL_MESSAGE_BYTES, MAX_INPUT_EVENTS_PER_BATCH};
use crate::video_flight::VideoFlight;

pub struct CaptureActivity {
    pub interacting: bool,
    pub draining: bool,
    pub refresh: bool,
}

const MAX_SEQUENCE: i64 = 9_007_199_254_740_991;
const MOVE_LIFETIME: Duration = Duration::from_millis(100);

struct PendingMove {
    after: i64,
    arrived: Instant,
    event: HostEvent,
}

#[derive(Default)]
pub struct InputOrder {
    reliable: i64,
    moved: Option<i64>,
    pending: Option<PendingMove>,
    move_channel: bool,
    last_interaction: Option<Instant>,
    refresh_after: Option<Instant>,
    auto_rate: Option<(Arc<AtomicU32>, u32)>,
    detail_after: Option<(Instant, u32)>,
    burst_probe: Option<Instant>,
    pub interaction_started: Arc<Notify>,
    #[cfg(target_os = "windows")]
    pub capture_wait: Option<Arc<crate::windows_capture_wait::CaptureWait>>,
}

fn sequence(value: &Value) -> Option<i64> {
    value.as_i64().filter(|n| (0..=MAX_SEQUENCE).contains(n))
}

fn pointer_move(value: &Value) -> bool {
    value["kind"] == "move"
        && ["x", "y"].iter().all(|key| {
            value[*key]
                .as_f64()
                .is_some_and(|n| (0.0..=1.0).contains(&n))
        })
}

impl InputOrder {
    pub fn track_auto_rate(&mut self, rate: Arc<AtomicU32>, initial: u32) {
        self.auto_rate = Some((rate, initial));
    }

    fn movement(&mut self, lease: &str, msg: Value, now: Instant) -> Result<Option<HostEvent>, ()> {
        let seq = sequence(&msg["sequence"]).ok_or(())?;
        let after = match msg.get("after") {
            Some(value) => sequence(value).ok_or(())?,
            None => self.reliable,
        };
        let events = msg["events"].as_array().ok_or(())?;
        if events.is_empty()
            || events.len() > MAX_INPUT_EVENTS_PER_BATCH
            || !events.iter().all(pointer_move)
        {
            return Err(());
        }
        if after < self.reliable || self.moved.is_some_and(|last| seq <= last) {
            return Ok(None);
        }
        self.moved = Some(seq);
        let event = HostEvent::PointerMove {
            lease: lease.to_owned(),
            sequence: seq,
            events: events.clone(),
        };
        self.pending = None;
        if after > self.reliable {
            self.pending = Some(PendingMove {
                after,
                arrived: now,
                event,
            });
            return Ok(None);
        }
        self.record_interaction(now);
        Ok(Some(event))
    }

    fn record_interaction(&mut self, now: Instant) {
        if !self.interacting(now) {
            self.interaction_started.notify_one();
            #[cfg(target_os = "windows")]
            if let Some(wait) = &self.capture_wait {
                wait.wake();
            }
        }
        self.last_interaction = Some(now);
        self.refresh_after = None;
        self.detail_after = None;
        self.burst_probe = None;
    }

    pub fn capture_activity(
        &mut self,
        now: Instant,
        flight: &VideoFlight,
        suspended: bool,
    ) -> CaptureActivity {
        let draining = flight.draining(now);
        let frame = if draining || (self.refresh_after.is_none() && self.burst_probe.is_none()) {
            None
        } else {
            flight.unconfirmed_frame()
        };
        let refresh = if self.take_tail_refresh(now, frame, suspended) {
            self.burst_probe = flight.burst_protection(now).then_some(now);
            true
        } else {
            self.take_burst_probe(now, frame, suspended || draining) && flight.burst_protection(now)
        };
        let detail = self.take_detail_refresh(now, suspended, draining);
        CaptureActivity {
            interacting: self.interacting(now),
            draining,
            refresh: refresh || detail,
        }
    }

    fn take_detail_refresh(&mut self, now: Instant, suspended: bool, draining: bool) -> bool {
        let Some((end, low)) = self.detail_after else {
            return false;
        };
        let age = now.saturating_duration_since(end);
        if suspended || age > Duration::from_secs(8) {
            self.detail_after = None;
            return false;
        }
        let Some((rate, initial)) = &self.auto_rate else {
            return false;
        };
        let current = rate.load(Ordering::Relaxed);
        if current < low {
            self.detail_after = Some((end, current));
        }
        if draining
            || low >= *initial
            || age < Duration::from_millis(350)
            || current <= low
            || current < (*initial).min(low + low / 2)
        {
            return false;
        }
        self.detail_after = None;
        true
    }

    fn take_burst_probe(&mut self, now: Instant, frame: Option<Instant>, blocked: bool) -> bool {
        let Some(first) = self.burst_probe else {
            return false;
        };
        let age = now.saturating_duration_since(first);
        if blocked || age > Duration::from_millis(350) {
            self.burst_probe = None;
            return false;
        }
        if age < Duration::from_millis(150) {
            return false;
        }
        self.burst_probe = None;
        frame.is_some_and(|sent| {
            sent >= first && now.saturating_duration_since(sent) >= Duration::from_millis(100)
        })
    }

    fn take_tail_refresh(
        &mut self,
        now: Instant,
        last_frame: Option<Instant>,
        suspended: bool,
    ) -> bool {
        let Some(end) = self.refresh_after else {
            return false;
        };
        let age = now.saturating_duration_since(end);
        if suspended || age > Duration::from_millis(350) {
            self.refresh_after = None;
            return false;
        }
        let Some(frame) = last_frame else {
            return false;
        };
        if end.saturating_duration_since(frame) > Duration::from_millis(150)
            || frame.saturating_duration_since(end) > Duration::from_millis(150)
            || age < Duration::from_millis(60)
            || now.saturating_duration_since(frame) < Duration::from_millis(75)
        {
            return false;
        }
        self.refresh_after = None;
        true
    }

    pub fn interacting(&self, now: Instant) -> bool {
        self.last_interaction
            .is_some_and(|last| now.saturating_duration_since(last) < Duration::from_secs(2))
    }

    pub fn reliable(&mut self, seq: i64, events: &[Value], now: Instant) -> Option<HostEvent> {
        if !(0..=MAX_SEQUENCE).contains(&seq) || seq <= self.reliable {
            return None;
        }
        self.reliable = seq;
        if let Some(event) = events.iter().rev().find(|e| {
            matches!(
                e["kind"].as_str(),
                Some("move" | "scroll" | "button" | "touch")
            )
        }) {
            self.record_interaction(now);
            let closing = match event["kind"].as_str() {
                Some("button") => event["down"] == false,
                Some("scroll") => true,
                Some("touch") => event["touches"].as_array().is_some_and(|touches| {
                    !touches.is_empty() && touches.iter().all(|t| t["phase"] == "ended")
                }),
                _ => false,
            };
            self.refresh_after = closing.then_some(now);
            if closing {
                if let Some((rate, initial)) = &self.auto_rate {
                    self.detail_after = Some((now, rate.load(Ordering::Relaxed).min(*initial)));
                }
            }
        }
        let pending = self.pending.as_ref()?;
        if pending.after > seq {
            return None;
        }
        let pending = self.pending.take()?;
        if pending.after != seq || now.duration_since(pending.arrived) >= MOVE_LIFETIME {
            return None;
        }
        self.record_interaction(now);
        Some(pending.event)
    }

    pub async fn attach(
        order: Arc<Mutex<Self>>,
        dc: Arc<RTCDataChannel>,
        stopped: Arc<AtomicBool>,
        lease: String,
        events: mpsc::UnboundedSender<HostEvent>,
    ) {
        if dc.ordered() || dc.max_retransmits() != Some(0) || {
            let mut state = order.lock().await;
            std::mem::replace(&mut state.move_channel, true)
        } {
            let _ = dc.close().await;
            return;
        }
        let closed = Arc::clone(&order);
        dc.on_close(Box::new(move || {
            let closed = Arc::clone(&closed);
            Box::pin(async move {
                let mut state = closed.lock().await;
                state.pending = None;
                state.move_channel = false;
            })
        }));
        let channel = Arc::downgrade(&dc);
        dc.on_message(Box::new(move |msg| {
            let order = Arc::clone(&order);
            let stopped = Arc::clone(&stopped);
            let events = events.clone();
            let lease = lease.clone();
            let channel = channel.clone();
            Box::pin(async move {
                let mut state = order.lock().await;
                if stopped.load(Ordering::SeqCst) || !state.move_channel {
                    return;
                }
                let result = if msg.is_string && msg.data.len() <= MAX_DATACHANNEL_MESSAGE_BYTES {
                    serde_json::from_slice(&msg.data)
                        .map_err(|_| ())
                        .and_then(|body| state.movement(&lease, body, Instant::now()))
                } else {
                    Err(())
                };
                match result {
                    Ok(Some(event)) => {
                        let _ = events.send(event);
                    }
                    Ok(None) => {}
                    Err(()) => {
                        state.pending = None;
                        drop(state);
                        if let Some(channel) = channel.upgrade() {
                            let _ = channel.close().await;
                        }
                    }
                }
            })
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn movement(seq: i64, after: i64) -> Value {
        json!({"sequence":seq,"after":after,"events":[{"kind":"move","x":0.4,"y":0.6}]})
    }

    #[test]
    fn latest_move_waits_for_button_down_but_never_overtakes_release() {
        let mut order = InputOrder::default();
        let now = Instant::now();
        assert!(order.movement("a", movement(1, 4), now).unwrap().is_none());
        assert!(order.movement("a", movement(3, 4), now).unwrap().is_none());
        assert!(order.movement("a", movement(2, 4), now).unwrap().is_none());
        assert!(order.reliable(3, &[], now).is_none());
        assert!(matches!(
            order.reliable(4, &[], now),
            Some(HostEvent::PointerMove { sequence: 3, .. })
        ));
        order.reliable(5, &[], now);
        assert!(order.movement("a", movement(4, 4), now).unwrap().is_none());
        assert!(order.movement("a", movement(5, 5), now).unwrap().is_some());
        assert!(order.movement("a", movement(5, 5), now).unwrap().is_none());
    }

    #[test]
    fn expired_or_superseded_moves_are_discarded() {
        let mut order = InputOrder::default();
        let now = Instant::now();
        order.movement("a", movement(1, 1), now).unwrap();
        assert!(order.reliable(1, &[], now + MOVE_LIFETIME).is_none());
        order.movement("a", movement(2, 2), now).unwrap();
        assert!(order.reliable(3, &[], now).is_none());
        assert!(order.pending.is_none());
    }

    #[tokio::test]
    async fn capture_wakes_once_per_burst_and_only_after_the_ordering_barrier() {
        let mut order = InputOrder::default();
        let start = Instant::now();
        let wake = order.interaction_started.clone();
        let notified = || async {
            tokio::select! {
                biased;
                _ = wake.notified() => true,
                _ = std::future::ready(()) => false,
            }
        };
        order.movement("a", movement(1, 1), start).unwrap();
        assert!(!notified().await);
        order.reliable(1, &[], start);
        assert!(notified().await);
        order.movement("a", movement(2, 1), start).unwrap();
        assert!(!notified().await);
        let later = start + Duration::from_secs(2);
        order.reliable(1, &[json!({"kind":"button"})], later);
        assert!(!notified().await);
        order.reliable(2, &[json!({"kind":"button"})], later);
        assert!(notified().await);
    }

    #[test]
    fn only_fresh_interactions_extend_the_fast_capture_window() {
        let mut order = InputOrder::default();
        let start = Instant::now();
        assert!(!order.interacting(start));
        order.reliable(1, &[json!({"kind":"scroll"})], start);
        assert!(order.interacting(start + Duration::from_millis(1999)));
        let later = start + Duration::from_secs(2);
        order.reliable(1, &[json!({"kind":"button"})], later);
        assert!(!order.interacting(later));
        order.movement("a", movement(1, 0), later).unwrap();
        assert!(!order.interacting(later));
        order.movement("a", movement(2, 1), later).unwrap();
        assert!(order.interacting(later));
        let idle = later + Duration::from_secs(2);
        order.reliable(2, &[json!({"kind":"release"})], idle);
        assert!(!order.interacting(idle));
    }

    #[test]
    fn tail_refresh_requires_a_recent_frame_and_a_quiet_input_boundary() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        for end in [
            json!({"kind":"scroll","dy":12}),
            json!({"kind":"button","down":false}),
            json!({"kind":"touch","touches":[{"phase":"ended"}]}),
        ] {
            let mut order = InputOrder::default();
            order.reliable(1, &[end], at(200));
            assert!(!order.take_tail_refresh(at(250), Some(at(160)), false));
            assert!(!order.take_tail_refresh(at(280), None, false));
            assert!(!order.take_tail_refresh(at(280), Some(start), false));
            assert!(!order.take_tail_refresh(at(280), Some(at(215)), false));
            assert!(order.take_tail_refresh(at(290), Some(at(215)), false));
            assert!(!order.take_tail_refresh(at(390), Some(at(300)), false));
        }
    }

    #[test]
    fn a_settled_desktop_gets_one_detail_frame_when_capacity_returns() {
        let now = Instant::now();
        let at = |ms| now + Duration::from_millis(ms);
        let rate = Arc::new(AtomicU32::new(1_200_000));
        let mut order = InputOrder::default();
        order.track_auto_rate(rate.clone(), 4_000_000);
        let scroll = serde_json::json!({"kind": "scroll", "dx": 0, "dy": 40});
        order.reliable(1, std::slice::from_ref(&scroll), now);
        assert!(!order.take_detail_refresh(at(500), false, false));
        rate.store(1_600_000, Ordering::Relaxed);
        assert!(!order.take_detail_refresh(at(1500), false, false));
        rate.store(2_000_000, Ordering::Relaxed);
        assert!(!order.take_detail_refresh(at(2000), false, true));
        assert!(order.take_detail_refresh(at(2200), false, false));
        assert!(!order.take_detail_refresh(at(2300), false, false));
        order.reliable(2, std::slice::from_ref(&scroll), at(2600));
        rate.store(4_000_000, Ordering::Relaxed);
        assert!(!order.take_detail_refresh(at(2850), false, false));
        assert!(!order.take_detail_refresh(at(3200), true, false));
        assert!(!order.take_detail_refresh(at(3300), false, false));
        order.reliable(3, std::slice::from_ref(&scroll), at(3500));
        rate.store(6_000_000, Ordering::Relaxed);
        assert!(!order.take_detail_refresh(at(3900), false, false));
        rate.store(1_000_000, Ordering::Relaxed);
        order.reliable(4, &[scroll], at(4000));
        order.record_interaction(at(4400));
        rate.store(3_000_000, Ordering::Relaxed);
        assert!(!order.take_detail_refresh(at(4500), false, false));
    }

    #[test]
    fn only_an_unconfirmed_refresh_can_trigger_one_more_probe_after_a_burst() {
        let first = Instant::now();
        let at = |ms| first + Duration::from_millis(ms);
        let mut order = InputOrder::default();
        for (frame, blocked) in [
            (None, false),
            (Some(first), true),
            (Some(first - Duration::from_millis(1)), false),
            (Some(at(100)), false),
        ] {
            order.burst_probe = Some(first);
            assert!(!order.take_burst_probe(at(150), frame, blocked));
            assert!(order.burst_probe.is_none());
        }
        order.burst_probe = Some(first);
        assert!(!order.take_burst_probe(at(149), Some(at(10)), false));
        assert!(order.take_burst_probe(at(150), Some(at(10)), false));
        assert!(!order.take_burst_probe(at(310), Some(at(160)), false));
        order.burst_probe = Some(first);
        order.record_interaction(at(90));
        assert!(!order.take_burst_probe(at(150), Some(at(10)), false));
        order.burst_probe = Some(first);
        assert!(!order.take_burst_probe(at(351), Some(at(10)), false));
    }

    #[test]
    fn a_brief_hold_defers_the_refresh_until_the_queue_has_drained() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut order = InputOrder::default();
        let flight = VideoFlight::default();
        flight.sent(10, start);
        flight.acknowledge(10, at(8));
        flight.sent(20, at(16));
        flight.sent(30, at(32));
        flight.sent(40, at(48));
        order.reliable(1, &[json!({"kind":"scroll","dy":12})], at(50));
        flight.acknowledge(20, at(90));
        let held = order.capture_activity(at(130), &flight, false);
        assert!(held.draining && !held.refresh);
        let resumed = order.capture_activity(at(170), &flight, false);
        assert!(!resumed.draining && resumed.refresh);
        assert!(!order.capture_activity(at(190), &flight, false).refresh);
    }

    #[test]
    fn suppression_and_new_input_cancel_a_tail_without_rearming_on_stale_events() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut order = InputOrder::default();
        let up = json!({"kind":"button","down":false});
        order.reliable(1, std::slice::from_ref(&up), start);
        assert!(!order.take_tail_refresh(at(10), Some(start), true));
        order.reliable(1, std::slice::from_ref(&up), at(10));
        assert!(!order.take_tail_refresh(at(100), Some(start), false));
        order.reliable(2, std::slice::from_ref(&up), at(110));
        order.movement("a", movement(3, 2), at(130)).unwrap();
        assert!(!order.take_tail_refresh(at(220), Some(at(140)), false));
        order.reliable(3, &[up], at(250));
        assert!(!order.take_tail_refresh(at(505), Some(at(420)), false));
        assert!(!order.take_tail_refresh(at(601), Some(at(300)), false));
    }

    #[test]
    fn unreliable_channel_cannot_inject_buttons_or_invalid_coordinates() {
        let mut order = InputOrder::default();
        for invalid in [
            json!([]),
            json!([{"kind":"release"}]),
            json!([{"kind":"button","down":true}]),
            json!([{"kind":"move","x":0.2,"y":1.1}]),
            json!([{"kind":"move","x":0.2,"y":0.3},{"kind":"key"}]),
            json!(vec![json!({"kind":"move","x":0.2,"y":0.3}); 65]),
        ] {
            let mut msg = movement(9, 0);
            msg["events"] = invalid;
            assert!(order.movement("a", msg, Instant::now()).is_err());
        }
        assert!(order
            .movement("a", movement(1, -1), Instant::now())
            .is_err());
        assert!(order
            .movement("a", movement(MAX_SEQUENCE + 1, 0), Instant::now())
            .is_err());
        assert!(order
            .movement("a", movement(1, 0), Instant::now())
            .unwrap()
            .is_some());
    }
}

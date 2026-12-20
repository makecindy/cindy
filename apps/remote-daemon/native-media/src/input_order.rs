use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{mpsc, Mutex};
use webrtc::data_channel::RTCDataChannel;

use crate::protocol::{HostEvent, MAX_DATACHANNEL_MESSAGE_BYTES, MAX_INPUT_EVENTS_PER_BATCH};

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
        self.last_interaction = Some(now);
        Ok(Some(event))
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
        if events.iter().any(|e| {
            matches!(
                e["kind"].as_str(),
                Some("move" | "scroll" | "button" | "touch")
            )
        }) {
            self.last_interaction = Some(now);
        }
        let pending = self.pending.as_ref()?;
        if pending.after > seq {
            return None;
        }
        let pending = self.pending.take()?;
        (pending.after == seq && now.duration_since(pending.arrived) < MOVE_LIFETIME)
            .then_some(pending.event)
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

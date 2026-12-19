use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use webrtc::interceptor::{
    stream_info::StreamInfo, Attributes, Error, Interceptor, InterceptorBuilder, RTCPReader,
    RTCPWriter, RTPReader, RTPWriter,
};
use webrtc::rtp::packet::Packet;

#[derive(Default)]
struct PendingFrames {
    markers: VecDeque<(u16, Instant)>,
    min_delay: Option<Duration>,
    hold_until: Option<Instant>,
}

#[derive(Clone, Default)]
pub struct VideoFlight(Arc<Mutex<PendingFrames>>);

impl VideoFlight {
    fn state(&self) -> MutexGuard<'_, PendingFrames> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn reset(&self) {
        *self.state() = PendingFrames::default();
    }

    pub(crate) fn sent(&self, sequence: u16, now: Instant) {
        let mut state = self.state();
        if state.markers.len() >= 120 {
            state.markers.pop_front();
        }
        state.markers.push_back((sequence, now));
    }

    pub fn acknowledge(&self, sequence: u16, now: Instant) -> bool {
        let mut state = self.state();
        while let Some(&(end, sent)) = state.markers.front() {
            if sequence != end && sequence.wrapping_sub(end) < 0x8000 {
                state.markers.pop_front();
                continue;
            }
            let age = now.saturating_duration_since(sent);
            let base = state.min_delay.get_or_insert(age);
            *base = (*base).min(age);
            let extra = age - *base;
            let pending = state.markers.len() - usize::from(sequence == end);
            if pending >= 2 && extra >= Duration::from_millis(40) {
                state.hold_until = Some(now + Duration::from_millis(75));
                return extra >= Duration::from_millis(60);
            }
            if pending <= 1 || extra < Duration::from_millis(25) {
                state.hold_until = None;
            }
            return false;
        }
        state.hold_until = None;
        false
    }

    pub fn draining(&self, now: Instant) -> bool {
        self.state().hold_until.is_some_and(|t| t > now)
    }
}

impl InterceptorBuilder for VideoFlight {
    fn build(&self, _: &str) -> Result<Arc<dyn Interceptor + Send + Sync>, Error> {
        Ok(Arc::new(self.clone()))
    }
}

struct MarkerWriter {
    writer: Arc<dyn RTPWriter + Send + Sync>,
    flight: VideoFlight,
}

#[async_trait]
impl RTPWriter for MarkerWriter {
    async fn write(&self, packet: &Packet, attrs: &Attributes) -> Result<usize, Error> {
        let bytes = self.writer.write(packet, attrs).await?;
        if packet.header.marker {
            self.flight
                .sent(packet.header.sequence_number, Instant::now());
        }
        Ok(bytes)
    }
}

#[async_trait]
impl Interceptor for VideoFlight {
    async fn bind_local_stream(
        &self,
        info: &StreamInfo,
        writer: Arc<dyn RTPWriter + Send + Sync>,
    ) -> Arc<dyn RTPWriter + Send + Sync> {
        if info.mime_type.eq_ignore_ascii_case("video/h264") {
            Arc::new(MarkerWriter {
                writer,
                flight: self.clone(),
            })
        } else {
            writer
        }
    }

    async fn unbind_local_stream(&self, _: &StreamInfo) {
        self.reset();
    }

    async fn bind_rtcp_reader(
        &self,
        reader: Arc<dyn RTCPReader + Send + Sync>,
    ) -> Arc<dyn RTCPReader + Send + Sync> {
        reader
    }

    async fn bind_rtcp_writer(
        &self,
        writer: Arc<dyn RTCPWriter + Send + Sync>,
    ) -> Arc<dyn RTCPWriter + Send + Sync> {
        writer
    }

    async fn bind_remote_stream(
        &self,
        _: &StreamInfo,
        reader: Arc<dyn RTPReader + Send + Sync>,
    ) -> Arc<dyn RTPReader + Send + Sync> {
        reader
    }

    async fn unbind_remote_stream(&self, _: &StreamInfo) {}

    async fn close(&self) -> Result<(), Error> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_queue_growth_across_wrap_and_resumes_on_ack_or_timeout() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let flight = VideoFlight::default();
        flight.sent(65500, start);
        assert!(!flight.acknowledge(65500, at(8)));
        for n in 1..=6 {
            flight.sent(65500_u16.wrapping_add(n * 30), at(16 * u64::from(n)));
        }
        assert!(flight.acknowledge(65520, at(100)));
        assert!(flight.draining(at(101)));
        assert!(!flight.draining(at(351)));
        assert!(flight.acknowledge(10, at(120)));
        assert!(!flight.acknowledge(144, at(132)));
        assert!(!flight.draining(at(133)));
    }

    #[test]
    fn a_short_queue_pauses_work_without_reducing_quality_or_waiting_for_another_report() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let flight = VideoFlight::default();
        flight.sent(10, start);
        assert!(!flight.acknowledge(10, at(8)));
        flight.sent(20, at(16));
        flight.sent(30, at(32));
        flight.sent(40, at(48));
        assert!(!flight.acknowledge(20, at(69)));
        assert!(flight.draining(at(70)));
        assert!(!flight.draining(at(145)));
        assert!(flight.acknowledge(25, at(150)));
        assert!(!flight.acknowledge(40, at(155)));
        assert!(!flight.draining(at(156)));
    }

    #[test]
    fn stable_high_latency_and_a_single_idle_frame_do_not_stall_capture() {
        let start = Instant::now();
        let flight = VideoFlight::default();
        for n in 0..=200_u16 {
            let now = start + Duration::from_millis(16 * u64::from(n));
            flight.sent(n, now);
            if n >= 10 {
                assert!(!flight.acknowledge(n - 10, now));
            }
        }
        assert!(!flight.acknowledge(200, start + Duration::from_secs(10)));
        assert!(!flight.draining(start + Duration::from_secs(10)));
    }
}

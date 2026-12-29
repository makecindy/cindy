use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use webrtc::interceptor::{
    stream_info::StreamInfo, Attributes, Error, Interceptor, InterceptorBuilder, RTCPReader,
    RTCPWriter, RTPReader, RTPWriter,
};
use webrtc::rtp::packet::Packet;

use crate::video_fec::{FecWriter, Payloads, Protection};
use crate::video_feedback::VideoFeedback;
use crate::video_pacer::Burst;

const FRAGMENT_HISTORY: usize = 2048;
const IDLE_GAP: Duration = Duration::from_millis(200);

#[derive(Clone, Copy)]
struct FrameEnd {
    marker: u16,
    last: u16,
    sent: Instant,
}

#[derive(Default)]
struct PendingFrames {
    markers: VecDeque<FrameEnd>,
    fragments: Vec<Option<(u16, Instant)>>,
    min_delay: Option<Duration>,
    unconfirmed: Option<Instant>,
    hold_until: Option<Instant>,
}

#[derive(Clone, Default)]
pub struct VideoFlight {
    frames: Arc<Mutex<PendingFrames>>,
    feedback: VideoFeedback,
}

impl VideoFlight {
    pub fn new(feedback: VideoFeedback) -> Self {
        Self {
            feedback,
            ..Default::default()
        }
    }

    fn state(&self) -> MutexGuard<'_, PendingFrames> {
        self.frames.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn reset(&self) {
        *self.state() = PendingFrames::default();
    }

    fn sent_fragment(&self, sequence: u16, now: Instant, parity: bool) {
        let mut state = self.state();
        if let Some(end) = state
            .markers
            .back_mut()
            .filter(|end| parity && end.last.wrapping_add(1) == sequence)
        {
            end.last = sequence;
        }
        if state.fragments.is_empty() {
            state.fragments.resize(FRAGMENT_HISTORY, None);
        }
        state.fragments[usize::from(sequence) % FRAGMENT_HISTORY] = Some((sequence, now));
    }

    pub(crate) fn sent(&self, sequence: u16, now: Instant) {
        let mut state = self.state();
        if state.markers.len() >= 120 {
            state.markers.pop_front();
        }
        state.markers.push_back(FrameEnd {
            marker: sequence,
            last: sequence,
            sent: now,
        });
        state.unconfirmed = Some(now);
    }

    pub fn unconfirmed_frame(&self) -> Option<Instant> {
        self.state().unconfirmed
    }

    pub fn burst_protection(&self, now: Instant) -> bool {
        self.feedback.protection(now) == Some(Protection::Burst)
    }

    pub fn confirm_tail(&self, sequence: u16) {
        let mut state = self.state();
        if state
            .markers
            .back()
            .is_some_and(|end| end.marker == sequence)
        {
            state.unconfirmed = None;
        }
    }

    pub fn fast_link(&self, now: Instant) -> bool {
        self.feedback.budget(now).2 == Burst::Fast
    }

    pub fn acknowledge(&self, sequence: u16, now: Instant) -> bool {
        let fast_link = self.fast_link(now);
        let mut state = self.state();
        while let Some(&end) = state.markers.front() {
            let distance = sequence.wrapping_sub(end.marker);
            let completed = distance <= end.last.wrapping_sub(end.marker);
            if !completed && distance < 0x8000 {
                state.markers.pop_front();
                continue;
            }
            let packet = if sequence == end.marker {
                Some(end.sent)
            } else {
                state
                    .fragments
                    .get(usize::from(sequence) % FRAGMENT_HISTORY)
                    .copied()
                    .flatten()
                    .filter(|&(seq, at)| {
                        seq == sequence
                            && if completed {
                                at >= end.sent
                            } else {
                                at <= end.sent
                            }
                    })
                    .map(|(_, at)| at)
            };
            let sent = packet.unwrap_or(end.sent);
            let age = now.saturating_duration_since(sent);
            if packet.is_some() {
                state.min_delay = Some(state.min_delay.map_or(age, |base| base.min(age)));
            }
            let pending = state.markers.len() - usize::from(completed);
            let queue_age = match state.markers.get(1) {
                Some(next)
                    if fast_link && completed && next.sent.duration_since(sent) > IDLE_GAP =>
                {
                    now.saturating_duration_since(next.sent)
                }
                _ => age,
            };
            let extra = queue_age.saturating_sub(state.min_delay.unwrap_or(age));
            if pending == 0 {
                state.unconfirmed = None;
            }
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
        state.unconfirmed = None;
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
    fec: Option<Payloads>,
}

#[async_trait]
impl RTPWriter for MarkerWriter {
    async fn write(&self, packet: &Packet, attrs: &Attributes) -> Result<usize, Error> {
        let bytes = self.writer.write(packet, attrs).await?;
        if packet.header.marker {
            self.flight
                .sent(packet.header.sequence_number, Instant::now());
        } else {
            let parity = self.fec.is_some_and(|types| types.is_parity(packet));
            self.flight
                .sent_fragment(packet.header.sequence_number, Instant::now(), parity);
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
            let marked = Arc::new(MarkerWriter {
                writer,
                flight: self.clone(),
                fec: self.feedback.fec_payloads(),
            });
            FecWriter::bind(marked, &self.feedback, info)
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
    fn only_an_unconfirmed_tail_needs_an_extra_frame() {
        let now = Instant::now();
        let flight = VideoFlight::default();
        flight.sent(65535, now);
        flight.sent(1, now + Duration::from_millis(10));
        flight.acknowledge(65535, now + Duration::from_millis(20));
        assert_eq!(
            flight.unconfirmed_frame(),
            Some(now + Duration::from_millis(10))
        );
        flight.acknowledge(1, now + Duration::from_millis(30));
        assert_eq!(flight.unconfirmed_frame(), None);
        flight.sent(2, now + Duration::from_millis(40));
        flight.reset();
        assert_eq!(flight.unconfirmed_frame(), None);
    }

    #[test]
    fn each_parity_lane_keeps_its_send_time_without_replacing_the_media_marker() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        for (seq, sent_ms) in [(65535, 2), (0, 4), (1, 6)] {
            let flight = VideoFlight::default();
            flight.sent(65534, start);
            flight.sent_fragment(65535, at(2), true);
            flight.sent_fragment(0, at(4), true);
            flight.sent_fragment(1, at(6), true);
            flight.confirm_tail(65534);
            assert!(flight.unconfirmed_frame().is_none());
            flight.sent(7, at(16));
            assert!(!flight.acknowledge(seq, at(60)));
            assert_eq!(
                flight.state().min_delay,
                Some(Duration::from_millis(60 - sent_ms))
            );
            assert_eq!(flight.unconfirmed_frame(), Some(at(16)));
        }
    }

    #[test]
    fn slow_media_fragment_is_not_treated_as_an_idle_frame_tail_on_a_fast_link() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let flight = VideoFlight::new(VideoFeedback::with_sample_spacing(at(650), 100));
        flight.sent(10, start);
        assert!(!flight.acknowledge(10, at(65)));
        flight.sent(20, at(100));
        flight.sent_fragment(21, at(101), false);
        flight.sent(25, at(698));
        flight.sent(35, at(714));
        flight.sent(45, at(731));
        assert!(flight.acknowledge(21, at(746)));
        assert!(flight.draining(at(747)));
    }

    #[test]
    fn paced_fragments_use_the_reported_packet_time_instead_of_the_later_marker() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let flight = VideoFlight::default();
        flight.sent_fragment(65534, start, false);
        flight.sent(1, at(70));
        flight.sent(5, at(85));
        assert!(!flight.acknowledge(65534, at(90)));
        flight.sent(8, at(105));
        flight.sent(12, at(125));
        assert!(!flight.acknowledge(1, at(160)));
        assert!(!flight.draining(at(161)));
        flight.sent_fragment(13, at(165), false);
        flight.sent(17, at(230));
        flight.sent(19, at(248));
        assert!(flight.acknowledge(13, at(320)));
        assert!(flight.draining(at(321)));
    }

    #[test]
    fn overwritten_fragment_does_not_lower_the_delay_baseline() {
        let start = Instant::now();
        let flight = VideoFlight::default();
        flight.sent_fragment(1, start, false);
        flight.sent(5, start + Duration::from_millis(60));
        flight.sent_fragment(
            1 + FRAGMENT_HISTORY as u16,
            start + Duration::from_millis(70),
            false,
        );
        assert!(!flight.acknowledge(1, start + Duration::from_millis(90)));
        assert_eq!(flight.state().min_delay, None);
    }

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

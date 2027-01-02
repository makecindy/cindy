use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{json, Value};
use webrtc::interceptor::{
    stream_info::StreamInfo, twcc::sender::Sender, Attributes, Error, Interceptor,
    InterceptorBuilder, RTCPReader, RTCPWriter, RTPReader, RTPWriter,
};
use webrtc::rtcp::transport_feedbacks::transport_layer_cc::{
    PacketStatusChunk, SymbolTypeTcc, TransportLayerCc,
};
use webrtc::rtcp::transport_feedbacks::transport_layer_nack::TransportLayerNack;
use webrtc::rtp::packet::Packet;
use webrtc::rtp_transceiver::TYPE_RTCP_FB_TRANSPORT_CC;
use webrtc::sdp::extmap::TRANSPORT_CC_URI;

use crate::video_fec::{LossWindow, Payloads, Protection};
use crate::video_flight::VideoFlight;
use crate::video_pacer::{Burst, Delivery, PacedWriter};
use crate::video_repair::{Decision, RepairWindow};

const HISTORY: usize = 4096;
const MAX_AGE: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
struct Transmission {
    number: u16,
    sent: Instant,
    bytes: usize,
    marker: Option<u16>,
    red_sequence: Option<u16>,
    missing: bool,
}

#[derive(Default)]
struct History {
    packets: Vec<Option<Transmission>>,
    sent: u64,
    reports: u64,
    received: u64,
    received_bytes: u64,
    reported_missing: u64,
    feedback_age_ms: u64,
    delivery: Delivery,
    fec: Option<Payloads>,
    loss: LossWindow,
    repairs: RepairWindow,
    parity_packets: u64,
    parity_bytes: u64,
    target: Option<Arc<AtomicU32>>,
    paced_packets: u64,
    repair_packets: u64,
    suppressed: u64,
    wait_us: u64,
    elapsed_wait_us: u64,
}

impl History {
    fn permits_fec(&self, now: Instant) -> bool {
        let Some(target) = self.target.as_ref() else {
            return false;
        };
        let target = target.load(Ordering::Relaxed);
        target >= 1_500_000
            && self.delivery.limit(now).is_none()
            && self.delivery.rate(target, now).is_some()
    }

    fn sent(
        &mut self,
        number: u16,
        bytes: usize,
        sent: Instant,
        marker: Option<u16>,
    ) -> &mut Transmission {
        if self.packets.is_empty() {
            self.packets.resize(HISTORY, None);
        }
        self.sent += 1;
        self.packets[usize::from(number) % HISTORY].insert(Transmission {
            number,
            sent,
            bytes,
            marker,
            missing: false,
            red_sequence: None,
        })
    }

    fn observe(
        &mut self,
        report: &TransportLayerCc,
        now: Instant,
        flight: &VideoFlight,
    ) -> Option<u32> {
        let total = usize::from(report.packet_status_count);
        if self.packets.is_empty() || total == 0 || total > HISTORY {
            return None;
        }
        let mut limit = None;
        let mut deltas = report.recv_deltas.iter();
        let mut arrival = Some(i64::from(report.reference_time) * 64_000);
        let mut offset = 0;
        let mut matched = false;
        let mut newest_sent = None;
        for chunk in &report.packet_chunks {
            let length = match chunk {
                PacketStatusChunk::RunLengthChunk(run) => usize::from(run.run_length),
                PacketStatusChunk::StatusVectorChunk(vector) => vector.symbol_list.len(),
            };
            for i in 0..length.min(total - offset) {
                let number = report.base_sequence_number.wrapping_add(offset as u16);
                offset += 1;
                let status = match chunk {
                    PacketStatusChunk::RunLengthChunk(run) => run.packet_status_symbol,
                    PacketStatusChunk::StatusVectorChunk(vector) => vector.symbol_list[i],
                };
                let timestamp = match status {
                    SymbolTypeTcc::PacketReceivedSmallDelta
                    | SymbolTypeTcc::PacketReceivedLargeDelta => {
                        arrival = arrival.and_then(|us| us.checked_add(deltas.next()?.delta));
                        arrival
                    }
                    _ => None,
                };
                let slot = &mut self.packets[usize::from(number) % HISTORY];
                let Some(packet) = slot else { continue };
                let age = now.saturating_duration_since(packet.sent);
                if packet.number != number || age > MAX_AGE {
                    continue;
                }
                let missing = status == SymbolTypeTcc::PacketNotReceived;
                if let Some(seq) = packet.red_sequence {
                    self.repairs.report(seq, number, missing);
                }
                if self.fec.is_some()
                    && age < Duration::from_millis(800)
                    && !(missing && packet.missing)
                {
                    self.loss.record(now, number, missing, packet.missing);
                }
                if missing {
                    if !packet.missing {
                        packet.missing = true;
                        self.reported_missing += 1;
                        matched = true;
                    }
                } else {
                    if self.fec.is_some() {
                        newest_sent = Some(packet.sent.max(newest_sent.unwrap_or(packet.sent)));
                    }
                    if let Some(us) = timestamp {
                        if let Some(bps) = self
                            .delivery
                            .received(packet.sent, us, packet.bytes, now)
                            .and_then(|_| self.delivery.confirmed_rate())
                        {
                            limit = Some(limit.map_or(bps, |old: u32| old.min(bps)));
                        }
                    }
                    if let Some(sequence) = packet.marker {
                        flight.confirm_tail(sequence);
                    }
                    self.received += 1;
                    self.received_bytes += packet.bytes as u64;
                    self.feedback_age_ms += age.as_millis() as u64;
                    matched = true;
                    *slot = None;
                }
            }
            if offset == total {
                break;
            }
        }
        if let Some(sent) = newest_sent {
            self.repairs.feedback(sent, now);
        }
        self.reports += u64::from(matched);
        limit
    }
}

#[derive(Clone, Default)]
pub struct VideoFeedback {
    history: Arc<Mutex<History>>,
    updates: Arc<tokio::sync::Notify>,
}

impl VideoFeedback {
    fn state(&self) -> MutexGuard<'_, History> {
        self.history.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn observe(
        &self,
        report: &TransportLayerCc,
        now: Instant,
        flight: &VideoFlight,
        suspended: bool,
    ) -> Option<u32> {
        let mut state = self.state();
        let limit = state.observe(report, now, flight);
        if suspended {
            state.delivery.reset();
            state.loss = LossWindow::default();
            state.repairs.clear();
        }
        drop(state);
        self.updates.notify_waiters();
        if suspended {
            None
        } else {
            limit
        }
    }

    pub fn enable_fec(&self, types: Payloads) {
        let mut state = self.state();
        if state.target.is_some() {
            state.fec = Some(types);
        }
    }

    pub fn fec_payloads(&self) -> Option<Payloads> {
        self.state().fec
    }

    pub fn protection(&self, now: Instant) -> Option<Protection> {
        let mut state = self.state();
        if !state.permits_fec(now) {
            return None;
        }
        state.loss.protection(now)
    }

    pub fn parity_sent(&self, bytes: usize) {
        let mut state = self.state();
        state.parity_packets += 1;
        state.parity_bytes += bytes as u64;
    }

    pub fn enable_pacing(&self, target: Arc<AtomicU32>) {
        self.state().target = Some(target);
    }

    pub fn reset_path(&self) {
        let mut state = self.state();
        state.packets.clear();
        state.delivery.reset();
        state.loss = LossWindow::default();
        state.repairs.clear();
        drop(state);
        self.updates.notify_waiters();
    }

    pub fn limit(&self, now: Instant) -> Option<u32> {
        self.state().delivery.limit(now)
    }

    pub fn permits_boost(&self, now: Instant) -> bool {
        let state = self.state();
        state
            .target
            .as_ref()
            .is_none_or(|target| target.load(Ordering::Relaxed) >= 2_000_000)
            && state.delivery.permits_boost(now)
    }

    pub fn budget(&self, now: Instant) -> (Option<u32>, Duration, Burst) {
        let h = self.state();
        let rate = h
            .target
            .as_ref()
            .and_then(|t| h.delivery.rate(t.load(Ordering::Relaxed), now));
        let cooldown = if h.delivery.limit(now).is_some() {
            150
        } else {
            30
        };
        (rate, Duration::from_millis(cooldown), h.delivery.burst(now))
    }

    pub async fn avoid_repair(&self, packet: &Packet) -> bool {
        let mut started = None;
        loop {
            let update = self.updates.notified();
            let deadline = {
                let mut state = self.state();
                let now = Instant::now();
                let decision = if !state.permits_fec(now) {
                    Decision::Send
                } else {
                    state.repairs.decide(packet, now)
                };
                match decision {
                    Decision::Send => {
                        if let Some(start) = started {
                            state.repairs.finish_wait(now.duration_since(start), true);
                        }
                        return false;
                    }
                    Decision::Covered => {
                        if let Some(start) = started {
                            state.repairs.finish_wait(now.duration_since(start), false);
                        }
                        state.repairs.avoided += 1;
                        return true;
                    }
                    Decision::Wait(deadline) => {
                        if started.is_none() {
                            state.repairs.deferred += 1;
                            started = Some(now);
                        }
                        deadline
                    }
                }
            };
            if tokio::time::timeout_at(deadline.into(), update)
                .await
                .is_err()
            {
                if let Some(start) = started {
                    self.state().repairs.finish_wait(start.elapsed(), true);
                }
                return false;
            }
        }
    }

    pub fn suppressed(&self) {
        self.state().suppressed += 1;
    }

    pub fn paced(&self, wait: Duration, elapsed: Duration, repair: bool) {
        let mut h = self.state();
        h.paced_packets += u64::from(!wait.is_zero());
        h.wait_us += wait.as_micros() as u64;
        h.elapsed_wait_us += elapsed.as_micros() as u64;
        h.repair_packets += u64::from(repair);
    }

    pub fn stats(&self) -> Value {
        let h = self.state();
        json!({
            "fec": {
                "negotiated": h.fec.is_some(),
                "packets": h.parity_packets,
                "bytes": h.parity_bytes,
                "deferred": h.repairs.deferred,
                "avoided": h.repairs.avoided,
                "fallback": h.repairs.fallback,
                "waitUs": h.repairs.wait_us,
                "fallbackWaitUs": h.repairs.fallback_wait_us,
            },
            "pacer": {
                "delaySamples": h.delivery.growth_windows,
                "waitUs": h.wait_us,
                "elapsedWaitUs": h.elapsed_wait_us,
                "delayed": h.paced_packets,
                "repairs": h.repair_packets,
                "suppressed": h.suppressed,
            },
            "sent": h.sent,
            "reports": h.reports,
            "received": h.received,
            "receivedBytes": h.received_bytes,
            "reportedMissing": h.reported_missing,
            "meanFeedbackAgeMs": h.feedback_age_ms.checked_div(h.received),
        })
    }
}

impl InterceptorBuilder for VideoFeedback {
    fn build(&self, id: &str) -> Result<Arc<dyn Interceptor + Send + Sync>, Error> {
        Ok(Arc::new(TransportSender {
            feedback: self.clone(),
            sender: Sender::builder().build(id)?,
        }))
    }
}

struct TransportSender {
    feedback: VideoFeedback,
    sender: Arc<dyn Interceptor + Send + Sync>,
}

struct TransmissionWriter {
    feedback: VideoFeedback,
    writer: Arc<dyn RTPWriter + Send + Sync>,
    extension: u8,
}

#[async_trait]
impl RTPWriter for TransmissionWriter {
    async fn write(&self, packet: &Packet, attrs: &Attributes) -> Result<usize, Error> {
        let sent = Instant::now();
        let bytes = self.writer.write(packet, attrs).await?;
        if let Some(payload) = packet.header.get_extension(self.extension) {
            if let [hi, lo] = payload.as_ref() {
                let number = u16::from_be_bytes([*hi, *lo]);
                let mut state = self.feedback.state();
                let red_sequence = state
                    .fec
                    .filter(|_| bytes > 0)
                    .and_then(|types| state.repairs.sent(packet, types, number, sent));
                state
                    .sent(
                        number,
                        bytes,
                        sent,
                        packet
                            .header
                            .marker
                            .then_some(packet.header.sequence_number),
                    )
                    .red_sequence = red_sequence;
            }
        }
        Ok(bytes)
    }
}

struct NackReader {
    reader: Arc<dyn RTCPReader + Send + Sync>,
    feedback: VideoFeedback,
}

#[async_trait]
impl RTCPReader for NackReader {
    async fn read(
        &self,
        buf: &mut [u8],
        attrs: &Attributes,
    ) -> Result<
        (
            Vec<Box<dyn webrtc::rtcp::packet::Packet + Send + Sync>>,
            Attributes,
        ),
        Error,
    > {
        let (packets, attrs) = self.reader.read(buf, attrs).await?;
        for packet in &packets {
            if let Some(nack) = packet.as_any().downcast_ref::<TransportLayerNack>() {
                self.feedback.state().repairs.nack(nack, Instant::now());
                self.feedback.updates.notify_waiters();
            }
        }
        Ok((packets, attrs))
    }
}

pub fn transport_extension(info: &StreamInfo) -> Option<u8> {
    let ext = info
        .rtp_header_extensions
        .iter()
        .find(|e| e.uri == TRANSPORT_CC_URI)?;
    (info.mime_type.eq_ignore_ascii_case("video/h264")
        && (1..=14).contains(&ext.id)
        && info
            .rtcp_feedback
            .iter()
            .any(|fb| fb.typ == TYPE_RTCP_FB_TRANSPORT_CC))
    .then_some(ext.id as u8)
}

#[async_trait]
impl Interceptor for TransportSender {
    async fn bind_local_stream(
        &self,
        info: &StreamInfo,
        writer: Arc<dyn RTPWriter + Send + Sync>,
    ) -> Arc<dyn RTPWriter + Send + Sync> {
        let Some(extension) = transport_extension(info) else {
            return writer;
        };
        let observed = TransmissionWriter {
            feedback: self.feedback.clone(),
            writer,
            extension,
        };
        let numbered = self
            .sender
            .bind_local_stream(info, Arc::new(observed))
            .await;
        if self.feedback.state().target.is_some() {
            Arc::new(PacedWriter::new(numbered, self.feedback.clone()))
        } else {
            numbered
        }
    }

    async fn unbind_local_stream(&self, info: &StreamInfo) {
        self.sender.unbind_local_stream(info).await;
    }

    async fn bind_rtcp_reader(
        &self,
        reader: Arc<dyn RTCPReader + Send + Sync>,
    ) -> Arc<dyn RTCPReader + Send + Sync> {
        Arc::new(NackReader {
            reader,
            feedback: self.feedback.clone(),
        })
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
        self.sender.close().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use webrtc::interceptor::{
        mock::{
            mock_builder::MockBuilder, mock_interceptor::MockInterceptor, mock_stream::MockStream,
        },
        nack::responder::Responder,
        registry::Registry,
        stream_info::{RTCPFeedback, RTPHeaderExtension},
    };
    use webrtc::rtcp::transport_feedbacks::{
        transport_layer_cc::{RecvDelta, RunLengthChunk, StatusVectorChunk},
        transport_layer_nack::{NackPair, TransportLayerNack},
    };
    use webrtc::rtp::header::Header;

    impl VideoFeedback {
        pub(crate) fn with_sample_spacing(now: Instant, micros: i64) -> Self {
            let feedback = Self::default();
            feedback.enable_pacing(Arc::new(AtomicU32::new(4_000_000)));
            for i in 0..=10 {
                let sent = now - Duration::from_millis(60 - i);
                feedback
                    .state()
                    .delivery
                    .received(sent, i as i64 * micros, 1100, now);
            }
            feedback
        }
    }

    #[test]
    fn constrained_delivery_keeps_backpressure_when_a_tail_report_arrives_after_idle() {
        let t = Instant::now();
        let at = |ms| t + Duration::from_millis(ms);
        let feedback = VideoFeedback::with_sample_spacing(at(650), 2000);
        let flight = VideoFlight::new(feedback);
        flight.sent(10, t);
        assert!(!flight.acknowledge(10, at(65)));
        flight.sent(20, at(100));
        flight.sent(25, at(698));
        flight.sent(35, at(714));
        flight.sent(45, at(731));
        assert!(flight.acknowledge(20, at(746)));
        assert!(flight.draining(at(747)));
    }

    fn received(number: u16) -> TransportLayerCc {
        TransportLayerCc {
            base_sequence_number: number,
            packet_status_count: 1,
            packet_chunks: vec![PacketStatusChunk::RunLengthChunk(RunLengthChunk {
                run_length: 1,
                packet_status_symbol: SymbolTypeTcc::PacketReceivedSmallDelta,
                ..Default::default()
            })],
            ..Default::default()
        }
    }

    #[test]
    fn a_new_path_ignores_old_feedback_and_waits_for_capacity_before_boosting() {
        let feedback = VideoFeedback::default();
        let flight = VideoFlight::default();
        let rate = Arc::new(AtomicU32::new(1_200_000));
        feedback.enable_pacing(rate.clone());
        let now = Instant::now();
        feedback.state().sent(5, 1000, now, None);
        feedback.reset_path();
        feedback.observe(&received(5), now, &flight, false);
        assert_eq!(feedback.stats()["received"], 0);
        assert!(!feedback.permits_boost(now));
        rate.store(4_000_000, Ordering::Relaxed);
        assert!(feedback.permits_boost(now));
        feedback.state().sent(6, 1000, now, None);
        feedback.observe(&received(6), now, &flight, false);
        assert_eq!(feedback.stats()["received"], 1);
    }

    #[test]
    fn pacing_stats_distinguish_scheduled_and_elapsed_wait() {
        let feedback = VideoFeedback::default();
        feedback.paced(
            Duration::from_micros(425),
            Duration::from_micros(1675),
            false,
        );
        feedback.paced(Duration::ZERO, Duration::ZERO, true);
        let stats = feedback.stats();
        assert_eq!(stats["pacer"]["waitUs"], 425);
        assert_eq!(stats["pacer"]["elapsedWaitUs"], 1675);
        assert_eq!(stats["pacer"]["delayed"], 1);
        assert_eq!(stats["pacer"]["repairs"], 1);
    }

    #[test]
    fn feedback_survives_wrap_padding_duplicates_and_late_recovery() {
        let now = Instant::now();
        let mut h = History::default();
        let flight = VideoFlight::default();
        flight.sent(10, now);
        flight.sent(11, now);
        h.sent(u16::MAX, 100, now, Some(10));
        h.sent(0, 200, now, Some(11));
        h.sent(1, 400, now, None);
        let mut report = received(u16::MAX);
        report.packet_status_count = 2;
        report
            .packet_chunks
            .push(PacketStatusChunk::StatusVectorChunk(StatusVectorChunk {
                symbol_list: vec![
                    SymbolTypeTcc::PacketNotReceived,
                    SymbolTypeTcc::PacketReceivedLargeDelta,
                ],
                ..Default::default()
            }));
        let later = now + Duration::from_millis(35);
        h.observe(&report, later, &flight);
        h.observe(&report, later, &flight);
        assert_eq!((h.reports, h.received, h.reported_missing), (1, 1, 1));
        assert_eq!(flight.unconfirmed_frame(), Some(now));
        h.observe(&received(0), later, &flight);
        assert_eq!(flight.unconfirmed_frame(), None);
        assert_eq!(
            (h.received, h.received_bytes, h.feedback_age_ms),
            (2, 300, 70)
        );
        h.observe(&received(1), later, &flight);
        assert_eq!(h.received_bytes, 700);
    }

    #[test]
    fn expired_overwritten_and_oversized_reports_cannot_ack_a_new_frame() {
        let now = Instant::now();
        let mut h = History::default();
        let flight = VideoFlight::default();
        flight.sent(1, now);
        let current = HISTORY as u16;
        h.sent(0, 20, now, None);
        h.sent(current, 30, now, Some(1));
        h.observe(&received(0), now, &flight);
        let mut oversized = received(current);
        oversized.packet_status_count = current + 1;
        h.observe(&oversized, now, &flight);
        h.observe(
            &received(current),
            now + MAX_AGE + Duration::from_secs(1),
            &flight,
        );
        assert_eq!((h.received, h.reports), (0, 0));
        assert_eq!(flight.unconfirmed_frame(), Some(now));
    }

    #[test]
    fn unmatched_and_missing_packets_preserve_the_receiver_timeline() {
        let start = Instant::now();
        let now = start + Duration::from_millis(130);
        let feedback = VideoFeedback::default();
        feedback.enable_pacing(Arc::new(AtomicU32::new(4_000_000)));
        let flight = VideoFlight::default();
        for i in 0..=6u16 {
            feedback.state().sent(
                100 + i,
                1000,
                start + Duration::from_millis(u64::from(i) * 3),
                None,
            );
        }
        let symbol = SymbolTypeTcc::PacketReceivedSmallDelta;
        let mut statuses = vec![symbol; 9];
        statuses[2] = SymbolTypeTcc::PacketNotReceived;
        let report = TransportLayerCc {
            base_sequence_number: 98,
            packet_status_count: 9,
            packet_chunks: vec![PacketStatusChunk::StatusVectorChunk(StatusVectorChunk {
                symbol_list: statuses,
                ..Default::default()
            })],
            recv_deltas: [1000, 2000, 3000, 9000, 9000, 9000, 9000, 9000]
                .map(|delta| RecvDelta {
                    type_tcc_packet: symbol,
                    delta,
                })
                .into(),
            ..Default::default()
        };
        assert_eq!(feedback.observe(&report, now, &flight, false), None);
        assert_eq!(feedback.state().delivery.limit(now), Some(888_888));
        assert_eq!(feedback.stats()["received"], 6);
        assert_eq!(feedback.stats()["reportedMissing"], 1);
        assert_eq!(feedback.observe(&report, now, &flight, false), None);
        assert_eq!(feedback.budget(now).1, Duration::from_millis(150));
        assert!(!feedback.permits_boost(now));
        assert_eq!(feedback.observe(&report, now, &flight, true), None);
        assert!(feedback.permits_boost(now));
        assert_eq!(feedback.budget(now).0, None);
    }

    #[test]
    fn only_a_second_consecutive_delivery_window_reaches_the_encoder() {
        let t = Instant::now();
        let now = t + Duration::from_millis(120);
        let feedback = VideoFeedback::default();
        let flight = VideoFlight::default();
        feedback.enable_pacing(Arc::new(AtomicU32::new(4_000_000)));
        for i in 0..=12u16 {
            feedback
                .state()
                .sent(i, 1000, t + Duration::from_millis(u64::from(i) * 4), None);
        }
        let symbol = SymbolTypeTcc::PacketReceivedSmallDelta;
        for (base, count, reference_time, expected) in [(0, 7, 0, None), (7, 6, 1, Some(1_000_000))]
        {
            let mut report = received(base);
            report.reference_time = reference_time;
            report.packet_status_count = count;
            report.packet_chunks = vec![PacketStatusChunk::RunLengthChunk(RunLengthChunk {
                run_length: count,
                packet_status_symbol: symbol,
                ..Default::default()
            })];
            report.recv_deltas = (0..count)
                .map(|i| RecvDelta {
                    type_tcc_packet: symbol,
                    delta: if base == 7 && i == 0 { 0 } else { 8000 },
                })
                .collect();
            assert_eq!(feedback.observe(&report, now, &flight, false), expected);
            assert_eq!(feedback.state().delivery.limit(now), Some(1_000_000));
        }
    }

    #[tokio::test]
    async fn nack_keeps_the_rtp_number_but_uses_a_fresh_transport_number_when_negotiated() {
        for (id, with_feedback, enabled) in [(4, true, true), (4, false, false), (15, true, false)]
        {
            let transport = VideoFeedback::default();
            transport.enable_pacing(Arc::new(AtomicU32::new(4_000_000)));
            let mut registry = Registry::new();
            registry.add(Box::new(transport.clone()));
            registry.add(Box::new(Responder::builder()));
            let mut info = StreamInfo {
                ssrc: 1,
                mime_type: "video/H264".into(),
                rtcp_feedback: vec![RTCPFeedback {
                    typ: "nack".into(),
                    ..Default::default()
                }],
                rtp_header_extensions: vec![RTPHeaderExtension {
                    uri: TRANSPORT_CC_URI.into(),
                    id,
                }],
                ..Default::default()
            };
            if with_feedback {
                info.rtcp_feedback.push(RTCPFeedback {
                    typ: TYPE_RTCP_FB_TRANSPORT_CC.into(),
                    ..Default::default()
                });
            }
            let stream = MockStream::new(&info, registry.build("").unwrap()).await;
            stream
                .write_rtp(&Packet {
                    header: Header {
                        sequence_number: 10,
                        ssrc: 1,
                        marker: true,
                        ..Default::default()
                    },
                    ..Default::default()
                })
                .await
                .unwrap();
            for attempt in 0..2u16 {
                if attempt == 1 {
                    stream
                        .receive_rtcp(vec![Box::new(TransportLayerNack {
                            media_ssrc: 1,
                            sender_ssrc: 2,
                            nacks: vec![NackPair {
                                packet_id: 10,
                                lost_packets: 0,
                            }],
                        })])
                        .await;
                }
                let packet = tokio::time::timeout(Duration::from_secs(1), stream.written_rtp())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(packet.header.sequence_number, 10);
                assert_eq!(
                    packet.header.get_extension(id as u8).as_deref(),
                    enabled.then_some(attempt.to_be_bytes().as_slice())
                );
            }
            stream.close().await.unwrap();
            assert_eq!(transport.stats()["sent"], if enabled { 2 } else { 0 });
            assert_eq!(transport.stats()["pacer"]["repairs"], u64::from(enabled));
        }
    }

    fn lossy_feedback() -> VideoFeedback {
        let feedback = VideoFeedback::default();
        feedback.enable_pacing(Arc::new(AtomicU32::new(8_000_000)));
        feedback.enable_fec(Payloads { red: 109, fec: 115 });
        let now = Instant::now();
        let mut h = feedback.state();
        for i in 0..50u16 {
            let stamp = now - Duration::from_millis(150 - u64::from(i) * 2);
            h.delivery.received(stamp, i64::from(i) * 2000, 800, now);
            h.loss.record(now, i, matches!(i, 10 | 35), false);
        }
        drop(h);
        feedback
    }

    #[test]
    fn parity_stops_on_queue_growth_low_bitrate_stale_feedback_or_suspension() {
        let feedback = lossy_feedback();
        let now = Instant::now();
        assert_eq!(feedback.protection(now), Some(Protection::Regular));
        let target = feedback.state().target.clone().unwrap();
        target.store(800_000, Ordering::Relaxed);
        assert_eq!(feedback.protection(now), None);
        target.store(8_000_000, Ordering::Relaxed);
        assert_eq!(feedback.protection(now + Duration::from_secs(1)), None);
        feedback.state().delivery.reset();
        for i in 0..=8 {
            let sent = now - Duration::from_millis(40 - i * 3);
            feedback
                .state()
                .delivery
                .received(sent, 160_000 + i as i64 * 8_000, 800, now);
        }
        assert!(feedback.limit(now).is_some());
        assert_eq!(feedback.protection(now), None);
        let suspended = lossy_feedback();
        suspended.observe(&received(1), now, &VideoFlight::default(), true);
        assert_eq!(suspended.protection(now), None);
    }

    #[test]
    fn a_second_tail_probe_requires_a_burst_and_stops_after_confirmation() {
        use crate::input_order::InputOrder;
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        for (burst, confirmed) in [(true, false), (true, true), (false, false)] {
            let feedback = lossy_feedback();
            if burst {
                for number in [50, 51] {
                    feedback.state().loss.record(start, number, true, false);
                }
            }
            let flight = VideoFlight::new(feedback);
            let mut order = InputOrder::default();
            order.reliable(1, &[json!({"kind":"button","down":false})], start);
            flight.sent(1, start);
            assert!(order.capture_activity(at(80), &flight, false).refresh);
            flight.sent(2, at(90));
            if confirmed {
                flight.confirm_tail(2);
            }
            assert_eq!(
                order.capture_activity(at(230), &flight, false).refresh,
                burst && !confirmed
            );
            flight.sent(3, at(240));
            assert!(!order.capture_activity(at(400), &flight, false).refresh);
        }
    }

    struct CountingWriter(Arc<dyn RTPWriter + Send + Sync>);

    #[async_trait]
    impl RTPWriter for CountingWriter {
        async fn write(&self, packet: &Packet, attrs: &Attributes) -> Result<usize, Error> {
            use webrtc::util::MarshalSize;
            self.0.write(packet, attrs).await?;
            Ok(packet.marshal_size())
        }
    }

    async fn fec_stream() -> (VideoFeedback, VideoFlight, Arc<MockStream>, Packet) {
        let feedback = lossy_feedback();
        let flight = VideoFlight::new(feedback.clone());
        let mut registry = Registry::new();
        registry.add(Box::new(MockBuilder::new(|_| {
            Ok(Arc::new(MockInterceptor {
                bind_local_stream_fn: Some(Box::new(|_, writer| {
                    let counted: Arc<dyn RTPWriter + Send + Sync> =
                        Arc::new(CountingWriter(writer));
                    Box::pin(std::future::ready(counted))
                })),
                ..Default::default()
            }))
        })));
        registry.add(Box::new(feedback.clone()));
        registry.add(Box::new(Responder::builder()));
        registry.add(Box::new(flight.clone()));
        let info = StreamInfo {
            ssrc: 1,
            mime_type: "video/H264".into(),
            payload_type: 106,
            rtcp_feedback: ["nack", TYPE_RTCP_FB_TRANSPORT_CC]
                .map(|typ| RTCPFeedback {
                    typ: typ.into(),
                    ..Default::default()
                })
                .into(),
            rtp_header_extensions: vec![RTPHeaderExtension {
                uri: TRANSPORT_CC_URI.into(),
                id: 4,
            }],
            ..Default::default()
        };
        let stream = MockStream::new(&info, registry.build("").unwrap()).await;
        let packet = Packet {
            header: Header {
                version: 2,
                ssrc: 1,
                payload_type: 106,
                timestamp: 123,
                ..Default::default()
            },
            payload: vec![1; 800].into(),
        };
        (feedback, flight, stream, packet)
    }

    fn request(seq: u16, bits: u16) -> TransportLayerNack {
        TransportLayerNack {
            media_ssrc: 1,
            sender_ssrc: 2,
            nacks: vec![NackPair {
                packet_id: seq,
                lost_packets: bits,
            }],
        }
    }

    #[tokio::test]
    async fn first_nack_uses_confirmed_parity_but_a_second_request_gets_a_fresh_transport_id() {
        let (feedback, flight, stream, mut packet) = fec_stream().await;
        for i in 0..8u16 {
            packet.header.sequence_number = i;
            packet.header.marker = i == 7;
            stream.write_rtp(&packet).await.unwrap();
        }
        let receive = || async {
            tokio::time::timeout(Duration::from_secs(1), stream.written_rtp())
                .await
                .unwrap()
                .unwrap()
        };
        for i in 0..=8 {
            let out = receive().await;
            assert_eq!(out.header.sequence_number, i);
            if i != 7 {
                feedback.observe(&received(i), Instant::now(), &flight, false);
            }
        }
        feedback.state().loss = LossWindow::default();
        packet.header.sequence_number = 8;
        packet.header.timestamp += 1500;
        stream.write_rtp(&packet).await.unwrap();
        assert_eq!(receive().await.header.sequence_number, 9);
        stream.receive_rtcp(vec![Box::new(request(7, 2))]).await;
        let unprotected = receive().await;
        assert_eq!(unprotected.header.sequence_number, 9);
        assert_eq!(
            unprotected.header.get_extension(4).unwrap().as_ref(),
            &[0, 10]
        );
        assert_eq!(feedback.stats()["fec"]["avoided"], 1);
        assert_eq!(feedback.stats()["pacer"]["repairs"], 1);
        assert!(flight.unconfirmed_frame().is_some());
        stream.receive_rtcp(vec![Box::new(request(7, 0))]).await;
        let retry = receive().await;
        assert_eq!(retry.header.sequence_number, 7);
        assert_eq!(retry.header.get_extension(4).unwrap().as_ref(), &[0, 11]);
        assert_eq!(feedback.stats()["pacer"]["repairs"], 2);
        stream.close().await.unwrap();
    }

    fn pending_repair() -> (VideoFeedback, Packet) {
        let feedback = lossy_feedback();
        let now = Instant::now();
        let sent = now - Duration::from_millis(100);
        let types = feedback.fec_payloads().unwrap();
        let mut packets = [Packet::default(), Packet::default(), Packet::default()];
        let mut h = feedback.state();
        for (i, p) in packets.iter_mut().enumerate() {
            p.header.ssrc = 1;
            p.header.sequence_number = i as u16;
            p.header.payload_type = types.red;
            p.payload = if i == 2 {
                vec![types.fec, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0xc0, 0, 3].into()
            } else {
                vec![106, 1].into()
            };
            let red = h.repairs.sent(p, types, i as u16, sent);
            h.sent(i as u16, 800, sent, None).red_sequence = red;
        }
        h.repairs.nack(&request(0, 0), now);
        drop(h);
        feedback.observe(&received(1), now, &VideoFlight::default(), false);
        (feedback, packets[0].clone())
    }

    #[tokio::test]
    async fn pending_nack_wakes_on_feedback_and_falls_back_on_suspension_or_timeout() {
        for suspended in [false, true] {
            let (feedback, packet) = pending_repair();
            let pending = feedback.avoid_repair(&packet);
            tokio::pin!(pending);
            tokio::select! {
                biased;
                _ = &mut pending => panic!("expected the repair to wait for parity"),
                _ = std::future::ready(()) => {}
            }
            assert_eq!(feedback.stats()["fec"]["deferred"], 1);
            feedback.observe(
                &received(2),
                Instant::now(),
                &VideoFlight::default(),
                suspended,
            );
            assert_eq!(pending.await, !suspended);
            assert_eq!(feedback.stats()["fec"]["fallback"], u64::from(suspended));
        }
        let (feedback, packet) = pending_repair();
        let avoided = tokio::time::timeout(Duration::from_secs(1), feedback.avoid_repair(&packet))
            .await
            .unwrap();
        assert!(!avoided);
        assert_eq!(feedback.stats()["fec"]["deferred"], 1);
        assert_eq!(feedback.stats()["fec"]["fallback"], 1);
        assert_eq!(feedback.stats()["fec"]["avoided"], 0);
        let stats = feedback.stats();
        assert!(stats["fec"]["waitUs"].as_u64().unwrap() > 0);
        assert_eq!(stats["fec"]["fallbackWaitUs"], stats["fec"]["waitUs"]);
    }

    #[tokio::test]
    async fn delayed_parity_report_across_wrap_does_not_pause_a_new_drag() {
        let (feedback, flight, stream, mut packet) = fec_stream().await;
        let start = Instant::now() - Duration::from_millis(100);
        flight.sent(65510, start);
        assert!(!flight.acknowledge(65510, start + Duration::from_millis(65)));
        for seq in 65528..=65535 {
            packet.header.sequence_number = seq;
            packet.header.marker = seq == 65535;
            stream.write_rtp(&packet).await.unwrap();
        }
        assert_eq!(feedback.stats()["fec"]["packets"], 1);
        let end = Instant::now();
        let at = |ms| end + Duration::from_millis(ms);
        let fast = VideoFeedback::with_sample_spacing(at(550), 100);
        feedback.state().delivery = std::mem::take(&mut fast.state().delivery);
        flight.sent(5, at(598));
        flight.sent(15, at(614));
        flight.sent(25, at(631));
        assert!(!flight.acknowledge(0, at(646)));
        assert!(!flight.draining(at(647)));
        assert!(flight.acknowledge(5, at(750)));
        stream.close().await.unwrap();
    }

    #[tokio::test]
    async fn parity_follows_frame_end_and_nack_uses_the_translated_sequence_after_wrap() {
        let (feedback, flight, stream, mut packet) = fec_stream().await;
        let receive = || async {
            tokio::time::timeout(Duration::from_secs(1), stream.written_rtp())
                .await
                .unwrap()
                .unwrap()
        };
        for i in 0..8u16 {
            packet.header.sequence_number = 65530u16.wrapping_add(i);
            packet.header.marker = i == 7;
            stream.write_rtp(&packet).await.unwrap();
            let out = receive().await;
            assert_eq!(out.header.sequence_number, packet.header.sequence_number);
            assert_eq!(out.header.marker, i == 7);
            assert_eq!(out.header.payload_type, 109);
            assert_eq!(out.payload[0], 106);
            assert_eq!(
                out.header.get_extension(4).unwrap().as_ref(),
                &i.to_be_bytes()
            );
        }
        let parity = receive().await;
        assert_eq!(parity.header.sequence_number, 2);
        assert!(!parity.header.marker);
        assert_eq!(parity.payload[0], 115);
        assert_eq!(parity.header.get_extension(4).unwrap().as_ref(), &[0, 8]);
        assert_eq!(feedback.stats()["fec"]["packets"], 1);
        flight.confirm_tail(1);
        assert!(flight.unconfirmed_frame().is_none());
        feedback.state().loss = LossWindow::default();
        packet.header.sequence_number = 2;
        packet.header.timestamp += 1500;
        stream.write_rtp(&packet).await.unwrap();
        let next = receive().await;
        assert_eq!(next.header.sequence_number, 3);
        assert_eq!(next.header.payload_type, 106);
        assert_eq!(next.payload, packet.payload);
        stream.receive_rtcp(vec![Box::new(request(2, 1))]).await;
        for (index, original) in [parity, next].into_iter().enumerate() {
            let repaired = receive().await;
            assert_eq!(
                repaired.header.sequence_number,
                original.header.sequence_number
            );
            assert_eq!(repaired.payload, original.payload);
            assert_eq!(
                repaired.header.get_extension(4).unwrap().as_ref(),
                &[0, 10 + index as u8]
            );
        }
        assert_eq!(feedback.stats()["pacer"]["repairs"], 2);
        assert_eq!(feedback.stats()["fec"]["packets"], 1);
        stream.close().await.unwrap();
    }
}

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bytes::Bytes;
use tokio::sync::Mutex;
use webrtc::api::media_engine::MediaEngine;
use webrtc::interceptor::{stream_info::StreamInfo, Attributes, Error, RTPWriter};
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::rtp::packet::Packet;
use webrtc::rtp_transceiver::rtp_codec::{
    RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType,
};
use webrtc::util::{Marshal, MarshalSize};

use crate::video_feedback::{transport_extension, VideoFeedback};

const MAX_AGE: Duration = Duration::from_millis(800);
const BLOCK_AGE: Duration = Duration::from_millis(65);
const RTP_HEADER: usize = 12;
const FEC_HEADER: usize = 14;
const MAX_RTP: usize = 1280;
const SHORT_MASK_BITS: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Payloads {
    pub red: u8,
    pub fec: u8,
}

impl Payloads {
    pub fn from_sdp(description: &RTCSessionDescription) -> Option<Self> {
        let sdp = description.unmarshal().ok()?;
        let mut videos = sdp
            .media_descriptions
            .iter()
            .filter(|m| m.media_name.media == "video" && m.media_name.port.value > 0);
        let video = videos.next()?;
        if videos.next().is_some() || video.attributes.iter().any(|a| a.key == "inactive") {
            return None;
        }
        let mut red = None;
        let mut fec = None;
        let mut used = [false; 128];
        for attr in video.attributes.iter().filter(|a| a.key == "rtpmap") {
            let mut fields = attr.value.as_deref()?.split_whitespace();
            let pt = fields.next()?;
            if !video.media_name.formats.iter().any(|fmt| fmt == pt) {
                continue;
            }
            let id = pt.parse::<u8>().ok()?;
            if id > 127 || std::mem::replace(&mut used[id as usize], true) {
                return None;
            }
            let codec = fields.next()?;
            let slot = if codec.eq_ignore_ascii_case("red/90000") {
                &mut red
            } else if codec.eq_ignore_ascii_case("ulpfec/90000") {
                &mut fec
            } else {
                continue;
            };
            if !matches!(id, 35..=63 | 96..=127) || slot.replace(id).is_some() {
                return None;
            }
        }
        let types = Self {
            red: red?,
            fec: fec?,
        };
        if video
            .attributes
            .iter()
            .filter(|a| a.key == "fmtp")
            .any(|attr| {
                attr.value
                    .as_deref()
                    .and_then(|s| s.split_whitespace().next())
                    .and_then(|s| s.parse::<u8>().ok())
                    .is_some_and(|id| id == types.red || id == types.fec)
            })
        {
            return None;
        }
        Some(types)
    }

    pub fn register(engine: &mut MediaEngine) -> webrtc::error::Result<()> {
        engine.register_codec(
            RTCRtpCodecParameters {
                capability: RTCRtpCodecCapability {
                    mime_type: "video/red".into(),
                    clock_rate: 90_000,
                    ..Default::default()
                },
                payload_type: 117,
                ..Default::default()
            },
            RTPCodecType::Video,
        )
    }

    pub fn protected_sequences(self, p: &Packet) -> Option<(u16, u16)> {
        if !self.is_parity(p) {
            return None;
        }
        let header = p.payload.get(1..=FEC_HEADER)?;
        let base = u16::from_be_bytes([header[2], header[3]]);
        let mask = u16::from_be_bytes([header[12], header[13]]);
        (header[0] & 0xc0 == 0 && mask & 0x8000 != 0).then_some((base, mask))
    }

    pub fn is_parity(self, p: &Packet) -> bool {
        p.header.payload_type == self.red && p.payload.first() == Some(&self.fec)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Protection {
    Light,
    Regular,
    Burst,
}

impl Protection {
    fn lanes(self) -> usize {
        if self == Self::Burst {
            3
        } else {
            1
        }
    }

    fn percent(self) -> usize {
        match self {
            Self::Light => 12,
            Self::Regular => 19,
            Self::Burst => 24,
        }
    }
}

#[derive(Default)]
pub struct LossWindow {
    samples: VecDeque<(Instant, u16, bool)>,
    missing: usize,
}

impl LossWindow {
    pub fn record(&mut self, now: Instant, sequence: u16, missing: bool, late: bool) {
        if late {
            if let Some(sample) = self.samples.iter_mut().find(|s| s.1 == sequence && s.2) {
                sample.2 = false;
                self.missing -= 1;
            }
            return;
        }
        if self.samples.len() == 160 {
            self.pop();
        }
        self.missing += usize::from(missing);
        self.samples.push_back((now, sequence, missing));
    }

    fn pop(&mut self) {
        if let Some((_, _, missing)) = self.samples.pop_front() {
            self.missing -= usize::from(missing);
        }
    }

    pub fn protection(&mut self, now: Instant) -> Option<Protection> {
        while self
            .samples
            .front()
            .is_some_and(|s| now.saturating_duration_since(s.0) >= MAX_AGE)
        {
            self.pop();
        }
        let count = self.samples.len();
        if count < 32 || self.missing < 2 || self.missing * 100 < count || self.missing * 5 > count
        {
            return None;
        }
        let mut previous = None;
        for &(_, seq, lost) in &self.samples {
            if lost {
                if previous == Some(seq.wrapping_sub(1)) {
                    return Some(Protection::Burst);
                }
                previous = Some(seq);
            }
        }
        Some(if self.missing * 100 < count * 3 {
            Protection::Light
        } else {
            Protection::Regular
        })
    }
}

#[derive(Default)]
struct Parity {
    bytes: Vec<u8>,
}

impl Parity {
    fn add(&mut self, rtp: &[u8], sequence: u16) {
        let length = rtp.len() - RTP_HEADER;
        if self.bytes.is_empty() {
            self.bytes.resize(FEC_HEADER, 0);
            self.bytes[2..4].copy_from_slice(&sequence.to_be_bytes());
        }
        let base = u16::from_be_bytes([self.bytes[2], self.bytes[3]]);
        let position = usize::from(sequence.wrapping_sub(base));
        let protected = (self.bytes.len() - FEC_HEADER).max(length);
        self.bytes.resize(FEC_HEADER + protected, 0);
        self.bytes[0] ^= rtp[0] & 0x3f;
        self.bytes[1] ^= rtp[1];
        for (dst, src) in self.bytes[4..8].iter_mut().zip(&rtp[4..8]) {
            *dst ^= src;
        }
        let [hi, lo] = (length as u16).to_be_bytes();
        self.bytes[8] ^= hi;
        self.bytes[9] ^= lo;
        self.bytes[10..12].copy_from_slice(&(protected as u16).to_be_bytes());
        self.bytes[12 + position / 8] |= 0x80 >> (position % 8);
        for (dst, src) in self.bytes[FEC_HEADER..].iter_mut().zip(&rtp[RTP_HEADER..]) {
            *dst ^= src;
        }
    }
}

struct Block {
    started: Instant,
    level: Protection,
    next: u16,
    count: usize,
    media_bytes: usize,
    parity: [Parity; 3],
}

impl Block {
    fn new(started: Instant, level: Protection, next: u16) -> Self {
        Self {
            started,
            level,
            next,
            count: 0,
            media_bytes: 0,
            parity: Default::default(),
        }
    }

    fn add(&mut self, rtp: &[u8], sequence: u16, outer: usize) -> bool {
        let lanes = self.level.lanes();
        self.parity[self.count % lanes].add(rtp, sequence);
        self.next = sequence.wrapping_add(1);
        self.count += 1;
        self.media_bytes += rtp.len();
        let cost: usize = self.parity[..lanes]
            .iter()
            .map(|p| p.bytes.len() + outer + 1)
            .sum();
        self.count >= lanes * 4
            && (cost + self.count) * 100 <= self.media_bytes * self.level.percent()
    }
}

fn wrap(packet: &mut Packet, red: u8) {
    let mut payload = Vec::with_capacity(packet.payload.len() + 1);
    payload.push(packet.header.payload_type);
    payload.extend_from_slice(&packet.payload);
    packet.header.payload_type = red;
    packet.payload = payload.into();
}

#[derive(Default)]
struct Encoder {
    offset: u16,
    block: Option<Block>,
}

impl Encoder {
    fn protect(
        &mut self,
        packet: &mut Packet,
        level: Option<Protection>,
        now: Instant,
        types: Payloads,
        extension: u8,
    ) -> Option<Block> {
        let seq = packet.header.sequence_number.wrapping_add(self.offset);
        packet.header.sequence_number = seq;
        let Some(level) = level else {
            self.block = None;
            return None;
        };
        if packet.header.padding
            || !packet.header.csrc.is_empty()
            || packet.payload.is_empty()
            || packet.marshal_size() > MAX_RTP
            || packet
                .header
                .set_extension(extension, Bytes::from_static(&[0, 0]))
                .is_err()
        {
            self.block = None;
            return None;
        }
        let header = packet.header.marshal_size();
        let repair_size = header + 1 + FEC_HEADER + packet.marshal_size() - RTP_HEADER;
        if repair_size > MAX_RTP {
            self.block = None;
            return None;
        }
        let Ok(raw) = packet.marshal() else {
            self.block = None;
            return None;
        };
        if self.block.as_ref().is_some_and(|b| {
            b.next != seq
                || now.saturating_duration_since(b.started) > BLOCK_AGE
                || b.count >= SHORT_MASK_BITS + b.level.lanes() - 1
        }) {
            self.block = None;
        }
        let block = self
            .block
            .get_or_insert_with(|| Block::new(now, level, seq));
        let ready = block.add(&raw, seq, header);
        wrap(packet, types.red);
        if ready && packet.header.marker {
            self.block.take()
        } else {
            None
        }
    }
}

pub struct FecWriter {
    writer: Arc<dyn RTPWriter + Send + Sync>,
    feedback: VideoFeedback,
    extension: u8,
    types: Payloads,
    encoder: Mutex<Encoder>,
}

impl FecWriter {
    pub fn bind(
        writer: Arc<dyn RTPWriter + Send + Sync>,
        feedback: &VideoFeedback,
        info: &StreamInfo,
    ) -> Arc<dyn RTPWriter + Send + Sync> {
        let (Some(types), Some(extension)) = (feedback.fec_payloads(), transport_extension(info))
        else {
            return writer;
        };
        Arc::new(Self {
            writer,
            feedback: feedback.clone(),
            extension,
            types,
            encoder: Mutex::default(),
        })
    }
}

#[async_trait]
impl RTPWriter for FecWriter {
    async fn write(&self, packet: &Packet, attrs: &Attributes) -> Result<usize, Error> {
        let mut state = self.encoder.lock().await;
        let now = Instant::now();
        let level = self.feedback.protection(now);
        if level.is_none() && state.offset == 0 {
            state.block = None;
            return self.writer.write(packet, attrs).await;
        }
        let mut media = packet.clone();
        let block = state.protect(&mut media, level, now, self.types, self.extension);
        let n = self.writer.write(&media, attrs).await?;
        if let Some(block) = block {
            for parity in block.parity.into_iter().take(block.level.lanes()) {
                let now = Instant::now();
                if now.saturating_duration_since(block.started) > BLOCK_AGE
                    || self.feedback.protection(now).is_none()
                {
                    break;
                }
                state.offset = state.offset.wrapping_add(1);
                media.header.sequence_number = media.header.sequence_number.wrapping_add(1);
                media.header.marker = false;
                media.header.payload_type = self.types.fec;
                media.payload = parity.bytes.into();
                wrap(&mut media, self.types.red);
                let bytes = self.writer.write(&media, attrs).await?;
                self.feedback.parity_sent(bytes);
            }
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use webrtc::rtp::header::Header;

    const TYPES: Payloads = Payloads { red: 109, fec: 115 };

    fn formats(video: &str) -> Option<Payloads> {
        let sdp = format!(
            "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 63\r\na=rtpmap:63 red/48000/2\r\nm=video 9 UDP/TLS/RTP/SAVPF 106 109 115\r\na=rtpmap:106 H264/90000\r\n{video}\r\n"
        );
        Payloads::from_sdp(&RTCSessionDescription::offer(sdp).unwrap())
    }

    #[test]
    fn require_both_unique_formats_on_the_same_active_video_section() {
        let pair = "a=rtpmap:109 RED/90000\r\na=rtpmap:115 ulpfec/90000";
        assert_eq!(formats(pair), Some(TYPES));
        for s in [
            "a=rtpmap:115 ulpfec/90000",
            "a=rtpmap:109 red/90000",
            "a=rtpmap:109 red/90000\r\na=rtpmap:117 ulpfec/90000",
            "a=rtpmap:109 red/90000\r\na=rtpmap:109 ulpfec/90000",
            &format!("{pair}\r\na=inactive"),
            &format!("{pair}\r\na=fmtp:109 107/107"),
            &format!("{pair}\r\nm=video 9 UDP/TLS/RTP/SAVPF 106"),
        ] {
            assert_eq!(formats(s), None);
        }
    }

    #[test]
    fn adaptation_ignores_isolated_late_stale_and_overwhelming_loss() {
        let now = Instant::now();
        let mut w = LossWindow::default();
        for n in 0..100 {
            w.record(now, n, n == 10, false);
        }
        assert_eq!(w.protection(now), None);
        w.record(now, 100, true, false);
        assert_eq!(w.protection(now), Some(Protection::Light));
        w.record(now, 101, true, false);
        assert_eq!(w.protection(now), Some(Protection::Burst));
        w.record(now, 101, false, true);
        assert_eq!(w.protection(now), Some(Protection::Light));
        for n in 102..130 {
            w.record(now, n, n % 10 == 0, false);
        }
        assert_eq!(w.protection(now), Some(Protection::Regular));
        for n in 130..169 {
            w.record(now, n, true, false);
        }
        assert_eq!(w.protection(now), None);
        assert_eq!(w.samples.len(), 160);
        assert_eq!(w.protection(now + MAX_AGE), None);
        assert!(w.samples.is_empty());
        assert_eq!(w.missing, 0);
    }

    fn media(n: u16, size: usize) -> Packet {
        let mut p = Packet {
            header: Header {
                version: 2,
                payload_type: 106,
                sequence_number: n,
                timestamp: u32::from(n / 3) * 1500,
                ssrc: 42,
                marker: n % 3 == 2,
                ..Default::default()
            },
            payload: vec![n as u8; size].into(),
        };
        p.header
            .set_extension(5, Bytes::from_static(&[0, 0, 0]))
            .unwrap();
        p
    }

    fn recover(fec: &[u8], packets: &[Bytes], lost: u16) -> Vec<u8> {
        let base = u16::from_be_bytes([fec[2], fec[3]]);
        let mask = u16::from_be_bytes([fec[12], fec[13]]);
        assert_eq!(
            u16::from_be_bytes([fec[10], fec[11]]) as usize,
            fec.len() - 14
        );
        assert_ne!(mask & (0x8000 >> lost.wrapping_sub(base)), 0);
        let mut recovered = vec![0u8; 12];
        recovered[0] = fec[0] | 0x80;
        recovered[1] = fec[1];
        recovered[2..4].copy_from_slice(&lost.to_be_bytes());
        recovered[4..8].copy_from_slice(&fec[4..8]);
        recovered[8..12].copy_from_slice(&42u32.to_be_bytes());
        recovered.extend_from_slice(&fec[14..]);
        let mut length = u16::from_be_bytes([fec[8], fec[9]]) as usize;
        for packet in packets {
            let n = u16::from_be_bytes([packet[2], packet[3]]);
            let i = n.wrapping_sub(base);
            if n == lost || i >= 16 || mask & (0x8000 >> i) == 0 {
                continue;
            }
            length ^= packet.len() - 12;
            recovered[0] ^= packet[0] & 0x3f;
            recovered[1] ^= packet[1];
            for j in (4..8).chain(12..packet.len()) {
                recovered[j] ^= packet[j];
            }
        }
        recovered.truncate(12 + length);
        recovered
    }

    #[test]
    fn red_protects_headers_extensions_lengths_and_three_consecutive_packets_across_wrap() {
        for level in [Protection::Regular, Protection::Light, Protection::Burst] {
            let mut packets = Vec::new();
            let mut e = Encoder::default();
            let now = Instant::now();
            let mut done = None;
            for i in 0..16u16 {
                let mut p = media(65530u16.wrapping_add(i), 1080 + (i as usize % 3) * 35);
                let mut original = p.clone();
                original
                    .header
                    .set_extension(4, Bytes::from_static(&[0, 0]))
                    .unwrap();
                packets.push(original.marshal().unwrap());
                done = e.protect(&mut p, Some(level), now, TYPES, 4);
                assert_eq!(p.header.payload_type, TYPES.red);
                assert_eq!(p.payload[0], 106);
                assert_eq!(&p.payload[1..], original.payload.as_ref());
                if done.is_some() {
                    break;
                }
            }
            let completed = done.unwrap();
            let cost: usize = completed.parity[..level.lanes()]
                .iter()
                .map(|p| p.bytes.len() + 25)
                .sum();
            assert!((cost + packets.len()) * 100 <= completed.media_bytes * level.percent());
            for start in 0..=packets.len() - level.lanes() {
                let mut received = packets.clone();
                let missing = received
                    .drain(start..start + level.lanes())
                    .collect::<Vec<_>>();
                for (offset, raw) in missing.iter().enumerate() {
                    let lane = (start + offset) % level.lanes();
                    let lost = u16::from_be_bytes([raw[2], raw[3]]);
                    assert_eq!(
                        recover(&completed.parity[lane].bytes, &received, lost),
                        raw.as_ref()
                    );
                }
            }
        }
    }

    #[test]
    fn expired_discontinuous_and_unprotected_groups_cannot_mix_or_reuse_a_sequence() {
        let mut e = Encoder {
            offset: 3,
            ..Default::default()
        };
        let start = Instant::now();
        let active = Some(Protection::Regular);
        for (n, ms) in [(65533, 0), (65535, 5), (0, 85)] {
            let mut p = media(n, 1000);
            assert!(e
                .protect(&mut p, active, start + Duration::from_millis(ms), TYPES, 4)
                .is_none());
            assert_eq!(p.header.sequence_number, n.wrapping_add(3));
            assert_eq!(e.block.as_ref().unwrap().count, 1);
        }
        let mut p = media(1, 1000);
        assert!(e.protect(&mut p, None, start, TYPES, 4).is_none());
        assert_eq!(p.header.payload_type, 106);
        assert_eq!(p.header.sequence_number, 4);
        assert!(e.block.is_none());
        let mut large = media(2, 1400);
        assert!(e.protect(&mut large, active, start, TYPES, 4).is_none());
        assert_eq!(large.header.payload_type, 106);
    }

    #[test]
    fn short_masks_keep_all_three_lanes_valid_through_packet_eighteen() {
        let mut e = Encoder::default();
        let now = Instant::now();
        for i in 0..18 {
            let mut p = media(i, 1080);
            p.header.marker = i == 17;
            let done = e.protect(&mut p, Some(Protection::Burst), now, TYPES, 4);
            if i < 17 {
                assert!(done.is_none());
            } else {
                let block = done.unwrap();
                for (lane, parity) in block.parity.iter().enumerate() {
                    assert_eq!(&parity.bytes[2..4], &(lane as u16).to_be_bytes());
                    assert_eq!(&parity.bytes[12..14], &[0x92, 0x49]);
                }
            }
        }
        for i in 0..20 {
            let mut p = media(i, 1000);
            p.header.marker = false;
            assert!(e
                .protect(&mut p, Some(Protection::Burst), now, TYPES, 4)
                .is_none());
        }
        assert_eq!(e.block.unwrap().count, 2);
    }
}

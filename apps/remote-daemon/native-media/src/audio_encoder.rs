use std::time::Duration;

use anyhow::{anyhow, Result};
use bytes::Bytes;
use rusty_opus::{Application, OpusEncoder};

pub const AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const AUDIO_CHANNELS: usize = 2;
pub const AUDIO_FRAME_SAMPLES: usize = 960;
pub const AUDIO_FRAME_FLOATS: usize = AUDIO_FRAME_SAMPLES * AUDIO_CHANNELS;
pub const AUDIO_FRAME_DURATION: Duration = Duration::from_millis(20);
pub const AUDIO_BITRATE_BPS: i32 = 128_000;
const AUDIO_MAX_BUFFERED_FLOATS: usize = AUDIO_FRAME_FLOATS * 10;
const MAX_OPUS_PACKET_BYTES: usize = 4000;

pub struct OpusAudioFramer {
    encoder: OpusEncoder,
    pending: Vec<f32>,
    packet_buf: Vec<u8>,
}

impl OpusAudioFramer {
    pub fn new() -> Result<Self> {
        let mut encoder = OpusEncoder::new(
            AUDIO_SAMPLE_RATE as i32,
            AUDIO_CHANNELS,
            Application::Audio,
        )
        .map_err(|err| anyhow!("opus encoder init failed: {err:?}"))?;
        encoder.bitrate_bps = AUDIO_BITRATE_BPS;
        encoder.complexity = 5;
        encoder.use_inband_fec = true;
        Ok(Self {
            encoder,
            pending: Vec::with_capacity(AUDIO_FRAME_FLOATS * 4),
            packet_buf: vec![0u8; MAX_OPUS_PACKET_BYTES],
        })
    }

    pub fn push_interleaved_f32(&mut self, samples: &[f32]) -> Result<Vec<Bytes>> {
        let aligned = samples.len() - (samples.len() % AUDIO_CHANNELS);
        if aligned == 0 {
            return Ok(Vec::new());
        }
        self.pending.reserve(aligned);
        for &sample in &samples[..aligned] {
            self.pending.push(if sample.is_finite() {
                sample.clamp(-1.0, 1.0)
            } else {
                0.0
            });
        }
        if self.pending.len() > AUDIO_MAX_BUFFERED_FLOATS {
            let overflow = self.pending.len() - AUDIO_MAX_BUFFERED_FLOATS;
            let drop_frames = overflow.div_ceil(AUDIO_FRAME_FLOATS);
            let drop_count = (drop_frames * AUDIO_FRAME_FLOATS).min(self.pending.len());
            self.pending.drain(..drop_count);
        }
        self.drain_packets()
    }

    pub fn push_f32_le_bytes(&mut self, bytes: &[u8]) -> Result<Vec<Bytes>> {
        let stride = AUDIO_CHANNELS * std::mem::size_of::<f32>();
        let aligned = bytes.len() - (bytes.len() % stride);
        if aligned == 0 {
            return Ok(Vec::new());
        }
        let float_count = aligned / std::mem::size_of::<f32>();
        let mut samples = Vec::with_capacity(float_count);
        for chunk in bytes[..aligned].chunks_exact(4) {
            samples.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        self.push_interleaved_f32(&samples)
    }

    pub fn clear_pending(&mut self) {
        self.pending.clear();
    }

    pub fn encode_silence_frame(&mut self) -> Result<Bytes> {
        let silence = [0.0_f32; AUDIO_FRAME_FLOATS];
        let written = self
            .encoder
            .encode(&silence, AUDIO_FRAME_SAMPLES, &mut self.packet_buf)
            .map_err(|err| anyhow!("opus silence encode failed: {err:?}"))?;
        Ok(Bytes::copy_from_slice(&self.packet_buf[..written]))
    }

    fn drain_packets(&mut self) -> Result<Vec<Bytes>> {
        let mut packets = Vec::new();
        while self.pending.len() >= AUDIO_FRAME_FLOATS {
            let written = self
                .encoder
                .encode(
                    &self.pending[..AUDIO_FRAME_FLOATS],
                    AUDIO_FRAME_SAMPLES,
                    &mut self.packet_buf,
                )
                .map_err(|err| anyhow!("opus encode failed: {err:?}"))?;
            self.pending.drain(..AUDIO_FRAME_FLOATS);
            packets.push(Bytes::copy_from_slice(&self.packet_buf[..written]));
        }
        Ok(packets)
    }
}

pub fn convert_to_stereo_48k_f32(
    interleaved: &[f32],
    src_rate: u32,
    src_channels: usize,
    out: &mut Vec<f32>,
) {
    out.clear();
    if src_rate == 0 || src_channels == 0 {
        return;
    }
    let src_frames = interleaved.len() / src_channels;
    if src_frames == 0 {
        return;
    }

    let mut stereo = Vec::with_capacity(src_frames * AUDIO_CHANNELS);
    for frame in interleaved.chunks_exact(src_channels) {
        let (left, right) = match src_channels {
            1 => (frame[0], frame[0]),
            2 => (frame[0], frame[1]),
            4 => (frame[0] + frame[2] * 0.5, frame[1] + frame[3] * 0.5),
            ch => {
                let mut l = frame[0];
                let mut r = frame[1];
                if ch >= 3 {
                    let center = frame[2] * 0.707_106_77;
                    l += center;
                    r += center;
                }
                if ch >= 6 {
                    l += frame[4] * 0.5;
                    r += frame[5] * 0.5;
                }
                if ch >= 8 {
                    l += frame[6] * 0.5;
                    r += frame[7] * 0.5;
                }
                (l, r)
            }
        };
        stereo.push(if left.is_finite() {
            left.clamp(-1.0, 1.0)
        } else {
            0.0
        });
        stereo.push(if right.is_finite() {
            right.clamp(-1.0, 1.0)
        } else {
            0.0
        });
    }

    if src_rate == AUDIO_SAMPLE_RATE {
        out.extend_from_slice(&stereo);
        return;
    }

    let dst_frames = (((src_frames as u64) * u64::from(AUDIO_SAMPLE_RATE))
        + (u64::from(src_rate) / 2))
        / u64::from(src_rate);
    let dst_frames = (dst_frames as usize).max(1);
    out.reserve(dst_frames * AUDIO_CHANNELS);
    let step = f64::from(src_rate) / f64::from(AUDIO_SAMPLE_RATE);
    for dst_idx in 0..dst_frames {
        let pos = dst_idx as f64 * step;
        let idx0 = (pos.floor() as usize).min(src_frames - 1);
        let idx1 = (idx0 + 1).min(src_frames - 1);
        let frac = (pos - idx0 as f64) as f32;
        let l0 = stereo[idx0 * 2];
        let r0 = stereo[idx0 * 2 + 1];
        let l1 = stereo[idx1 * 2];
        let r1 = stereo[idx1 * 2 + 1];
        out.push(l0 + (l1 - l0) * frac);
        out.push(r0 + (r1 - r0) * frac);
    }
}

pub struct SyntheticToneGenerator {
    phase: f64,
    freq_hz: f64,
    amplitude: f32,
}

impl SyntheticToneGenerator {
    pub fn new(freq_hz: f64, amplitude: f32) -> Self {
        Self {
            phase: 0.0,
            freq_hz,
            amplitude,
        }
    }

    pub fn next_frame(&mut self) -> Vec<f32> {
        let mut out = Vec::with_capacity(AUDIO_FRAME_FLOATS);
        let step = std::f64::consts::TAU * self.freq_hz / f64::from(AUDIO_SAMPLE_RATE);
        for _ in 0..AUDIO_FRAME_SAMPLES {
            let sample = (self.phase.sin() as f32) * self.amplitude;
            out.push(sample);
            out.push(sample);
            self.phase = (self.phase + step) % std::f64::consts::TAU;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusty_opus::OpusDecoder;

    #[test]
    fn encodes_chunked_stereo_pcm_and_roundtrips_through_opus_decoder() {
        let mut framer = OpusAudioFramer::new().expect("init opus framer");
        let mut tone = SyntheticToneGenerator::new(440.0, 0.35);
        let mut raw_bytes = Vec::new();
        for _ in 0..5 {
            for sample in tone.next_frame() {
                raw_bytes.extend_from_slice(&sample.to_le_bytes());
            }
        }

        let mut packets = Vec::new();
        for chunk in raw_bytes.chunks(512 * 8) {
            packets.extend(framer.push_f32_le_bytes(chunk).expect("encode chunk"));
        }
        assert_eq!(packets.len(), 5);

        let mut decoder =
            OpusDecoder::new(AUDIO_SAMPLE_RATE as i32, AUDIO_CHANNELS).expect("init decoder");
        let mut decoded = vec![0.0_f32; AUDIO_FRAME_FLOATS];
        let mut max_rms = 0.0_f32;
        for packet in &packets {
            assert!(!packet.is_empty());
            let samples = decoder
                .decode(packet, AUDIO_FRAME_SAMPLES, &mut decoded)
                .expect("decode opus packet");
            assert_eq!(samples, AUDIO_FRAME_SAMPLES);
            let energy: f32 = decoded.iter().map(|s| s * s).sum();
            let rms = (energy / decoded.len() as f32).sqrt();
            max_rms = max_rms.max(rms);
        }
        assert!(max_rms > 0.15, "expected audible decoded tone, got rms={max_rms}");
    }

    #[test]
    fn encodes_compact_silence_and_caps_backlogged_audio_buffer() {
        let mut framer = OpusAudioFramer::new().expect("init opus framer");
        let silence = framer.encode_silence_frame().expect("encode silence");
        assert!(!silence.is_empty());
        assert!(silence.len() < 32, "silence packet should be compact, got {}", silence.len());

        let huge = vec![0.1_f32; AUDIO_FRAME_FLOATS * 25];
        let packets = framer.push_interleaved_f32(&huge).expect("encode huge burst");
        assert_eq!(packets.len(), 10);
    }

    #[test]
    fn converts_mono_multichannel_and_non_48k_audio_to_stereo_48k() {
        let mut out = Vec::new();
        convert_to_stereo_48k_f32(&[0.5; 441], 44_100, 1, &mut out);
        assert_eq!(out.len(), 480 * 2);
        assert!((out[0] - 0.5).abs() < 1e-4);
        assert!((out[1] - 0.5).abs() < 1e-4);

        let quad = [0.2_f32, 0.4, 0.3, 0.5];
        convert_to_stereo_48k_f32(&quad, 48_000, 4, &mut out);
        assert_eq!(out.len(), 2);
        assert!((out[0] - 0.35).abs() < 1e-5);
        assert!((out[1] - 0.65).abs() < 1e-5);

        let surround = [0.2_f32, 0.4, 0.2, 0.0, 0.1, 0.1];
        convert_to_stereo_48k_f32(&surround, 48_000, 6, &mut out);
        assert_eq!(out.len(), 2);
        assert!(out[0] > 0.3 && out[1] > 0.5);
    }

    #[test]
    fn clear_pending_discards_partial_audio_samples() {
        let mut framer = OpusAudioFramer::new().expect("init opus framer");
        let half = vec![0.25_f32; AUDIO_FRAME_FLOATS / 2];
        assert!(framer.push_interleaved_f32(&half).unwrap().is_empty());
        framer.clear_pending();
        assert!(framer.push_interleaved_f32(&half).unwrap().is_empty());
        assert_eq!(framer.push_interleaved_f32(&half).unwrap().len(), 1);
    }
}

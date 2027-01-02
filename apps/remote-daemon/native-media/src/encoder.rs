use anyhow::{anyhow, Context, Result};
use openh264::encoder::{
    BitRate, Complexity, Encoder, EncoderConfig, FrameRate, IntraFramePeriod, Profile,
    RateControlMode, SpsPpsStrategy, UsageType,
};
use openh264::formats::{RgbSliceU8, YUVBuffer, YUVSource};
use openh264::OpenH264API;

fn rgb_to_yuv(rgb: &[u8], dimensions: (usize, usize)) -> YUVBuffer {
    YUVBuffer::from_rgb8_source(RgbSliceU8::new(rgb, dimensions))
}

pub struct H264Encoder {
    encoder: Option<Encoder>,
    width: usize,
    height: usize,
    bitrate_bps: u32,
    fps: u32,
    keyframe_requested: bool,
    frame_count: u64,
}

impl H264Encoder {
    pub fn new(bitrate_bps: u32, fps: u32) -> Self {
        Self {
            encoder: None,
            width: 0,
            height: 0,
            bitrate_bps: bitrate_bps.max(250_000),
            fps: fps.clamp(5, 60),
            keyframe_requested: true,
            frame_count: 0,
        }
    }

    pub fn reconfigure(&mut self, bitrate_bps: u32, fps: u32) {
        let next_bps = bitrate_bps.max(250_000);
        let next_fps = fps.clamp(5, 60);
        if self.bitrate_bps != next_bps || self.fps != next_fps {
            self.bitrate_bps = next_bps;
            self.fps = next_fps;
            self.encoder = None;
            self.keyframe_requested = true;
        }
    }

    pub fn request_keyframe(&mut self) {
        self.keyframe_requested = true;
    }

    fn ensure_encoder(&mut self, width: usize, height: usize) -> Result<&mut Encoder> {
        let even_w = (width & !1).max(2);
        let even_h = (height & !1).max(2);
        if self.encoder.is_none() || self.width != even_w || self.height != even_h {
            let api = OpenH264API::from_source();
            let config = EncoderConfig::new()
                .debug(false)
                .bitrate(BitRate::from_bps(self.bitrate_bps))
                .max_frame_rate(FrameRate::from_hz(self.fps as f32))
                .rate_control_mode(RateControlMode::Bitrate)
                .usage_type(UsageType::ScreenContentRealTime)
                .profile(Profile::Baseline)
                .complexity(Complexity::Low)
                .sps_pps_strategy(SpsPpsStrategy::ConstantId)
                .adaptive_quantization(false)
                .background_detection(false)
                .skip_frames(true)
                .intra_frame_period(IntraFramePeriod::from_num_frames(self.fps.saturating_mul(2)));
            let encoder = Encoder::with_api_config(api, config)
                .map_err(|err| anyhow!("openh264 encoder init failed: {err}"))?;
            self.encoder = Some(encoder);
            self.width = even_w;
            self.height = even_h;
            self.keyframe_requested = true;
        }
        Ok(self.encoder.as_mut().expect("encoder initialized"))
    }

    pub fn encode_rgb(&mut self, rgb: &[u8], width: usize, height: usize) -> Result<Vec<u8>> {
        if width < 2 || height < 2 {
            return Err(anyhow!(
                "invalid frame dimensions: {}x{} (minimum 2x2)",
                width,
                height
            ));
        }
        let even_w = width & !1;
        let even_h = height & !1;
        let required = width
            .checked_mul(height)
            .and_then(|n| n.checked_mul(3))
            .ok_or_else(|| anyhow!("frame dimensions overflow: {}x{}", width, height))?;
        if rgb.len() < required {
            return Err(anyhow!(
                "RGB buffer too small: got {}, expected at least {}",
                rgb.len(),
                required
            ));
        }

        let cropped;
        let slice_data: &[u8] = if even_w == width && even_h == height {
            &rgb[..even_w * even_h * 3]
        } else {
            let mut buf = Vec::with_capacity(even_w * even_h * 3);
            for y in 0..even_h {
                let row_start = y * width * 3;
                buf.extend_from_slice(&rgb[row_start..row_start + even_w * 3]);
            }
            cropped = buf;
            &cropped
        };

        let yuv = rgb_to_yuv(slice_data, (even_w, even_h));
        self.encode_yuv(&yuv)
    }

    pub fn encode_yuv(&mut self, yuv: &YUVBuffer) -> Result<Vec<u8>> {
        let (even_w, even_h) = yuv.dimensions();
        let force_idr = self.keyframe_requested || self.frame_count % 60 == 0;
        let encoder = self.ensure_encoder(even_w, even_h)?;
        if force_idr {
            encoder.force_intra_frame();
        }
        let bitstream = encoder
            .encode(yuv)
            .map_err(|err| anyhow!("openh264 encode failed: {err}"))?;
        let out = bitstream.to_vec();
        self.keyframe_requested = false;
        self.frame_count = self.frame_count.wrapping_add(1);
        Ok(out)
    }

    pub fn encode_jpeg(&mut self, jpeg_bytes: &[u8]) -> Result<Vec<u8>> {
        let mut decoder = jpeg_decoder::Decoder::new(jpeg_bytes);
        let pixels = decoder.decode().context("JPEG decode failed")?;
        let info = decoder
            .info()
            .ok_or_else(|| anyhow!("JPEG metadata missing"))?;
        let width = usize::from(info.width);
        let height = usize::from(info.height);
        match info.pixel_format {
            jpeg_decoder::PixelFormat::RGB24 => self.encode_rgb(&pixels, width, height),
            jpeg_decoder::PixelFormat::L8 => {
                let mut rgb = Vec::with_capacity(width * height * 3);
                for &g in &pixels {
                    rgb.push(g);
                    rgb.push(g);
                    rgb.push(g);
                }
                self.encode_rgb(&rgb, width, height)
            }
            other => Err(anyhow!("unsupported JPEG pixel format: {other:?}")),
        }
    }
}

#[cfg(any(target_os = "windows", test))]
pub fn windows_access_unit(bytes: Vec<u8>, header: &[u8], require_idr: bool) -> Result<Vec<u8>> {
    fn nal_types(bytes: &[u8]) -> u32 {
        let mut types = 0;
        for unit in openh264::nal_units(bytes) {
            if let Some(byte) = unit.get(3) {
                types |= 1 << (byte & 31);
                if byte & 31 == 1 || byte & 31 == 5 {
                    break;
                }
            }
        }
        types
    }

    let types = nal_types(&bytes);
    let idr = types & (1 << 5) != 0;
    if !idr && (require_idr || types & (1 << 1) == 0) {
        return Err(anyhow!("MF_INVALID_ACCESS_UNIT"));
    }
    let parameter_sets = (1 << 7) | (1 << 8);
    if idr && types & parameter_sets != parameter_sets {
        if nal_types(header) & parameter_sets != parameter_sets {
            return Err(anyhow!("MF_MISSING_PARAMETER_SETS"));
        }
        return Ok([header, &bytes].concat());
    }
    Ok(bytes)
}

pub struct SyntheticFrameGenerator {
    pub width: usize,
    pub height: usize,
    tick: u64,
    buffer: Vec<u8>,
}

impl SyntheticFrameGenerator {
    pub fn new(width: u32, height: u32) -> Self {
        let w = (width as usize & !1).clamp(64, 1920);
        let h = (height as usize & !1).clamp(64, 1080);
        Self {
            width: w,
            height: h,
            tick: 0,
            buffer: vec![0u8; w * h * 3],
        }
    }

    pub fn next_rgb(&mut self) -> &[u8] {
        let t = self.tick;
        self.tick = self.tick.wrapping_add(1);
        let w = self.width;
        let h = self.height;

        let box_size = (w.min(h) / 6).max(24);
        let box_x = ((t as usize * 11) % (w - box_size).max(1)).min(w - box_size);
        let box_y = ((t as usize * 7) % (h - box_size).max(1)).min(h - box_size);
        let phase = ((t * 17) % 255) as u8;

        for y in 0..h {
            let row_offset = y * w * 3;
            let in_box_y = y >= box_y && y < box_y + box_size;
            let bg_g = ((y * 120) / h.max(1)) as u8;
            for x in 0..w {
                let idx = row_offset + x * 3;
                if in_box_y && x >= box_x && x < box_x + box_size {
                    self.buffer[idx] = 234;
                    self.buffer[idx + 1] = 107;
                    self.buffer[idx + 2] = 23;
                } else {
                    self.buffer[idx] = ((x * 80) / w.max(1)) as u8;
                    self.buffer[idx + 1] = bg_g.saturating_add(phase / 4);
                    self.buffer[idx + 2] = 140;
                }
            }
        }
        &self.buffer
    }
}

pub const H264_FRAME_HEADER_LEN: usize = 9;
pub const H264_MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
pub const H264_FLAG_KEYFRAME: u8 = 0x01;
pub const H264_FLAG_CURSOR_JSON: u8 = 0x02;
pub const H264_FLAG_HARDWARE_UHD: u8 = 0x04;
pub const H264_FLAG_AUDIO_PCM: u8 = 0x08;
pub const H264_FLAG_PREVIEW: u8 = 0x10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FramedH264Packet {
    pub keyframe: bool,
    pub is_cursor: bool,
    pub hardware_uhd: bool,
    pub is_audio: bool,
    pub is_preview: bool,
    pub duration_ms: u32,
    pub payload: Vec<u8>,
}

pub struct H264StreamFramer {
    buf: Vec<u8>,
}

impl H264StreamFramer {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<FramedH264Packet>> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        while self.buf.len() >= H264_FRAME_HEADER_LEN {
            let payload_len =
                u32::from_be_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]) as usize;
            if payload_len == 0 || payload_len > H264_MAX_FRAME_BYTES {
                return Err(anyhow!("invalid H.264 frame length: {payload_len}"));
            }
            if self.buf.len() < H264_FRAME_HEADER_LEN + payload_len {
                break;
            }
            let flags = self.buf[4];
            let duration_ms =
                u32::from_be_bytes([self.buf[5], self.buf[6], self.buf[7], self.buf[8]]);
            let payload = self.buf[H264_FRAME_HEADER_LEN..H264_FRAME_HEADER_LEN + payload_len]
                .to_vec();
            self.buf.drain(..H264_FRAME_HEADER_LEN + payload_len);
            out.push(FramedH264Packet {
                keyframe: (flags & H264_FLAG_KEYFRAME) != 0,
                is_cursor: (flags & H264_FLAG_CURSOR_JSON) != 0,
                hardware_uhd: (flags & H264_FLAG_HARDWARE_UHD) != 0,
                is_audio: (flags & H264_FLAG_AUDIO_PCM) != 0,
                is_preview: flags & H264_FLAG_PREVIEW != 0,
                duration_ms: duration_ms.clamp(1, 1000),
                payload,
            });
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_idr_includes_parameter_sets_exactly_once() {
        let header = [0, 0, 0, 1, 0x67, 66, 0, 0, 1, 0x68, 1];
        let idr = vec![0, 0, 1, 0x65, 8];
        let complete = [header.as_slice(), &idr].concat();
        assert_eq!(
            windows_access_unit(idr.clone(), &header, true).unwrap(),
            complete
        );
        assert_eq!(
            windows_access_unit(complete.clone(), &header, false).unwrap(),
            complete
        );
        assert!(windows_access_unit(idr, &header[..6], false).is_err());
    }

    #[test]
    fn windows_rejects_undecodable_or_missing_requested_keyframes() {
        let delta = vec![0, 0, 0, 1, 0x41, 7];
        assert_eq!(
            windows_access_unit(delta.clone(), &[], false).unwrap(),
            delta
        );
        assert!(windows_access_unit(delta, &[], true).is_err());
        assert!(windows_access_unit(vec![0, 0, 1, 9], &[], false).is_err());
        assert!(windows_access_unit(vec![1, 2, 3, 4], &[], false).is_err());
    }

    #[test]
    fn encodes_synthetic_rgb_frames_to_valid_annex_b_h264() {
        let mut gen = SyntheticFrameGenerator::new(320, 180);
        let (w, h) = (gen.width, gen.height);
        let mut enc = H264Encoder::new(1_500_000, 30);

        let first = enc
            .encode_rgb(gen.next_rgb(), w, h)
            .expect("first frame encodes");
        assert!(first.len() > 20, "keyframe should be non-trivial");
        assert!(
            first.starts_with(&[0, 0, 0, 1]) || first.starts_with(&[0, 0, 1]),
            "output must start with Annex-B start code"
        );

        let second = enc
            .encode_rgb(gen.next_rgb(), w, h)
            .expect("second frame encodes");
        assert!(!second.is_empty());

        enc.request_keyframe();
        let third = enc
            .encode_rgb(gen.next_rgb(), w, h)
            .expect("forced IDR encodes");
        assert!(third.len() > 20);
    }

    #[test]
    fn fast_color_conversion_stays_within_one_level_of_the_per_pixel_reference() {
        let primaries: Vec<u8> = (0..64u8)
            .flat_map(|i| [i & 3, (i >> 2) & 3, i >> 4].map(|level| level * 85))
            .collect();
        let mut state = 0x2545_f491u32;
        let mut noise = |len: usize| -> Vec<u8> {
            (0..len)
                .map(|_| {
                    state ^= state << 13;
                    state ^= state >> 17;
                    state ^= state << 5;
                    (state >> 24) as u8
                })
                .collect()
        };

        for (width, height) in [
            (2, 2),
            (30, 18),
            (32, 2),
            (34, 6),
            (66, 34),
            (160, 90),
            (322, 182),
        ] {
            let len = width * height * 3;
            let palette = primaries.iter().copied().cycle().take(len).collect();
            for rgb in [palette, noise(len), vec![0; len], vec![255; len]] {
                let actual = rgb_to_yuv(&rgb, (width, height));
                let expected = YUVBuffer::from_rgb_source(RgbSliceU8::new(&rgb, (width, height)));
                assert_eq!(actual.dimensions(), (width, height));
                assert_eq!(actual.y(), expected.y(), "luma at {width}x{height}");
                for (plane, actual, expected) in [
                    ("u", actual.u(), expected.u()),
                    ("v", actual.v(), expected.v()),
                ] {
                    assert_eq!(actual.len(), expected.len());
                    let worst = actual
                        .iter()
                        .zip(expected)
                        .map(|(a, b)| a.abs_diff(*b))
                        .max();
                    assert!(
                        worst <= Some(1),
                        "{plane} differs by {worst:?} at {width}x{height}"
                    );
                }
            }
        }
    }

    #[test]
    fn handles_resolution_change_and_odd_dimensions() {
        let mut enc = H264Encoder::new(1_500_000, 30);
        let rgb_odd = vec![128u8; 161 * 91 * 3];
        let f1 = enc.encode_rgb(&rgb_odd, 161, 91).expect("odd frame encodes");
        assert!(!f1.is_empty());

        let rgb_resized = vec![64u8; 320 * 180 * 3];
        let f2 = enc
            .encode_rgb(&rgb_resized, 320, 180)
            .expect("resized frame encodes");
        assert!(!f2.is_empty());
    }

    #[test]
    fn parses_chunked_binary_h264_stream() {
        let mut framer = H264StreamFramer::new();
        let nal = vec![0, 0, 0, 1, 0x65, 0x88, 0x84];
        let mut wire = Vec::new();
        wire.extend_from_slice(&(nal.len() as u32).to_be_bytes());
        wire.push(H264_FLAG_KEYFRAME | H264_FLAG_HARDWARE_UHD);
        wire.extend_from_slice(&33u32.to_be_bytes());
        wire.extend_from_slice(&nal);

        let cursor_json = br#"{"visible":true,"x":0.5,"y":0.5}"#;
        let mut cursor_wire = Vec::new();
        cursor_wire.extend_from_slice(&(cursor_json.len() as u32).to_be_bytes());
        cursor_wire.push(H264_FLAG_CURSOR_JSON);
        cursor_wire.extend_from_slice(&50u32.to_be_bytes());
        cursor_wire.extend_from_slice(cursor_json);

        let audio_pcm = vec![0u8; 16];
        let mut audio_wire = Vec::new();
        audio_wire.extend_from_slice(&(audio_pcm.len() as u32).to_be_bytes());
        audio_wire.push(H264_FLAG_AUDIO_PCM);
        audio_wire.extend_from_slice(&20u32.to_be_bytes());
        audio_wire.extend_from_slice(&audio_pcm);

        let mut packets = Vec::new();
        for b in wire.into_iter().chain(cursor_wire).chain(audio_wire) {
            packets.extend(framer.push(&[b]).expect("valid chunk"));
        }
        assert_eq!(packets.len(), 3);
        assert!(packets[0].keyframe);
        assert!(packets[0].hardware_uhd);
        assert!(!packets[0].is_audio);
        assert!(!packets[1].hardware_uhd);
        assert!(!packets[0].is_cursor);
        assert_eq!(packets[0].duration_ms, 33);
        assert_eq!(packets[0].payload, nal);
        assert!(!packets[1].keyframe);
        assert!(packets[1].is_cursor);
        assert!(!packets[1].is_audio);
        assert_eq!(packets[1].payload, cursor_json);
        assert!(packets[2].is_audio);
        assert!(!packets[2].is_cursor);
        assert!(!packets[2].keyframe);
        assert_eq!(packets[2].duration_ms, 20);
        assert_eq!(packets[2].payload, audio_pcm);
    }
}

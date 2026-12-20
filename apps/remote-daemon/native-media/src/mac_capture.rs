use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::protocol::VideoSettings;

#[derive(Default)]
pub struct CaptureClock {
    last: Option<(Instant, Duration)>,
}

impl CaptureClock {
    pub fn advance(&mut self, now: Instant, duration: Duration) -> Option<Duration> {
        let (last, previous) = self.last.replace((now, duration))?;
        let gap = now.saturating_duration_since(last).saturating_sub(previous);
        (gap > previous / 2).then_some(gap.min(Duration::from_secs(3600)))
    }
}

pub struct CaptureControl {
    settings: VideoSettings,
    bitrate: Option<Arc<AtomicU32>>,
    previous: Option<(u32, u32, bool)>,
}

impl CaptureControl {
    pub fn new(settings: VideoSettings, bitrate: Option<Arc<AtomicU32>>) -> Self {
        Self {
            settings,
            bitrate,
            previous: None,
        }
    }

    pub fn update(
        &mut self,
        background: bool,
        interacting: bool,
        draining: bool,
    ) -> Option<String> {
        let mut bitrate = self.bitrate.as_ref().map_or_else(
            || self.settings.target_bitrate_bps(false),
            |target| target.load(Ordering::Relaxed),
        );
        let mut fps = self.settings.effective_fps(background);
        if background {
            bitrate = bitrate.min(self.settings.target_bitrate_bps(true));
        } else if interacting && self.settings.quality == "auto" && fps == 30 {
            fps = 60;
        }
        let hold = draining && !background;
        let next = (bitrate, fps, hold);
        if self.previous == Some(next) {
            return None;
        }
        self.previous = Some(next);
        Some(format!("v{bitrate},{fps},{}\n", u8::from(hold)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skipped_capture_time_advances_the_rtp_clock_without_losing_sequence_numbers() {
        use bytes::Bytes;
        use webrtc::rtp::{
            codecs::h264::H264Payloader,
            packetizer::{new_packetizer, Packetizer},
            sequence::new_fixed_sequencer,
        };

        let mut clock = CaptureClock::default();
        let start = Instant::now();
        let frame = Duration::from_millis(17);
        assert_eq!(clock.advance(start, frame), None);
        assert_eq!(
            clock.advance(start + Duration::from_millis(19), frame),
            None
        );
        let now = start + Duration::from_millis(119);
        let gap = clock.advance(now, Duration::from_millis(33)).unwrap();
        assert_eq!(gap, Duration::from_millis(83));
        assert_eq!(clock.advance(now + Duration::from_millis(33), frame), None);
        let mut packetizer = new_packetizer(
            1200,
            96,
            7,
            Box::<H264Payloader>::default(),
            Box::new(new_fixed_sequencer(1)),
            90000,
        );
        let nal = Bytes::from_static(&[0, 0, 0, 1, 0x65, 0x88]);
        let before = packetizer.packetize(&nal, 1530).unwrap();
        assert!(packetizer
            .packetize(&Bytes::new(), gap.as_millis() as u32 * 90)
            .unwrap()
            .is_empty());
        let after = packetizer.packetize(&nal, 2970).unwrap();
        assert_eq!(
            after[0].header.sequence_number,
            before[0].header.sequence_number + 1
        );
        assert_eq!(
            after[0]
                .header
                .timestamp
                .wrapping_sub(before[0].header.timestamp),
            9000
        );
    }

    #[test]
    fn interaction_and_network_feedback_change_only_the_needed_capture_settings() {
        let rate = Arc::new(AtomicU32::new(4_000_000));
        let mut c = CaptureControl::new(VideoSettings::default(), Some(rate.clone()));
        assert_eq!(c.update(false, false, false).unwrap(), "v4000000,30,0\n");
        assert!(c.update(false, false, false).is_none());
        assert_eq!(c.update(false, true, false).unwrap(), "v4000000,60,0\n");
        rate.store(2_400_000, Ordering::Relaxed);
        assert_eq!(c.update(false, true, true).unwrap(), "v2400000,60,1\n");
        assert_eq!(c.update(true, true, true).unwrap(), "v1200000,15,0\n");
        assert_eq!(c.update(false, false, false).unwrap(), "v2400000,30,0\n");
    }

    #[test]
    fn manual_quality_keeps_requested_fps_and_respects_lower_link_capacity() {
        for quality in ["hd", "saver"] {
            let settings = VideoSettings {
                quality: quality.to_owned(),
                ..Default::default()
            };
            let mut c = CaptureControl::new(settings, Some(Arc::new(AtomicU32::new(800_000))));
            assert_eq!(c.update(false, true, false).unwrap(), "v800000,30,0\n");
            assert_eq!(c.update(true, true, false).unwrap(), "v800000,15,0\n");
        }
    }
}

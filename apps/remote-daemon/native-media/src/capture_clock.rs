use std::time::{Duration, Instant};

#[derive(Default)]
pub struct CaptureClock {
    last: Option<(Instant, Duration)>,
}

impl CaptureClock {
    pub fn advance(&mut self, now: Instant, duration: Duration) -> Option<Duration> {
        let Some((last, previous)) = self.last else {
            self.last = Some((now, duration));
            return None;
        };
        let expected = last + previous;
        self.last = Some((now.max(expected), duration));
        let gap = now.saturating_duration_since(expected);
        (gap > previous / 2).then_some(gap.min(Duration::from_secs(3600)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_late_and_early_pairs_only_compensate_once_and_preserve_the_next_idle_gap() {
        let mut clock = CaptureClock::default();
        let start = Instant::now();
        let frame = Duration::from_millis(33);
        assert_eq!(clock.advance(start, frame), None);
        let mut extra = Duration::ZERO;
        for i in 0..100 {
            for offset in [55, 66] {
                let now = start + Duration::from_millis(i * 66 + offset);
                extra += clock.advance(now, frame).unwrap_or_default();
            }
        }
        assert_eq!(extra, Duration::from_millis(22));
        let resume = start + Duration::from_millis(7500);
        let gap = clock.advance(resume, frame).unwrap();
        assert_eq!(frame * 201 + extra + gap, resume.duration_since(start));
    }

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
    fn idle_to_drag_uses_the_previous_period_then_follows_the_boosted_rate() {
        let start = Instant::now();
        let idle = Duration::from_nanos(33_333_333);
        let drag = Duration::from_nanos(16_666_667);
        let resumed = start + Duration::from_millis(650);
        let mut clock = CaptureClock::default();
        assert_eq!(clock.advance(start, idle), None);
        assert_eq!(
            clock.advance(resumed, drag),
            Some(Duration::from_millis(650) - idle)
        );
        assert_eq!(clock.advance(resumed + drag, drag), None);
        assert_eq!(clock.advance(resumed + drag * 2, idle), None);
        assert_eq!(clock.advance(resumed + drag * 2 + idle, idle), None);
    }
}

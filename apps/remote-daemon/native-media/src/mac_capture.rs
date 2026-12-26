use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::protocol::VideoSettings;

pub const CAPTURE_USER_STOPPED_EXIT_CODE: i32 = 6;

pub fn capture_exit_failure_reason(exit_code: Option<i32>) -> &'static str {
    if exit_code == Some(CAPTURE_USER_STOPPED_EXIT_CODE) {
        "capture-user-stopped"
    } else {
        "capture-helper-exited"
    }
}

pub fn clear_unlock_delay(args: &mut Vec<String>) {
    if let Some(index) = args
        .windows(2)
        .position(|pair| pair[0] == "--post-unlock-delay-ms")
    {
        args.drain(index..index + 2);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MacH264Profile {
    Baseline,
    ConstrainedHigh,
    High,
}

pub fn apply_h264_profile(args: &mut Vec<String>, profile: MacH264Profile) {
    if args.len() < 4 {
        return;
    }
    args.retain(|arg| arg != "--high-profile" && arg != "--constrained-high-profile");
    match profile {
        MacH264Profile::Baseline => {}
        MacH264Profile::ConstrainedHigh => args.push("--constrained-high-profile".into()),
        MacH264Profile::High => args.push("--high-profile".into()),
    }
}

pub struct FirstFrameTimeout {
    waiting_since: Option<Instant>,
    budget: Duration,
}

impl FirstFrameTimeout {
    pub fn new(args: &[String], retry: bool, now: Instant) -> Self {
        let settle = args
            .windows(2)
            .find(|pair| pair[0] == "--post-unlock-delay-ms")
            .and_then(|pair| pair[1].parse::<u64>().ok())
            .unwrap_or(0)
            .min(3000);
        let capture_ms = if retry { 5000 } else { 4800 };
        Self {
            waiting_since: Some(now),
            budget: Duration::from_millis(capture_ms + settle),
        }
    }

    pub fn received(&mut self) {
        self.waiting_since = None;
    }

    pub fn timed_out(&mut self, now: Instant, hidden: bool) -> bool {
        let Some(started) = self.waiting_since.as_mut() else {
            return false;
        };
        if hidden {
            *started = now;
        }
        now.saturating_duration_since(*started) >= self.budget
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

    pub fn hold_for_send(&mut self, bytes: usize, limit: Option<u32>) -> Option<String> {
        let (bitrate, fps, held) = self.previous?;
        if held || bytes as u64 * 8_000 < u64::from(limit?) * 22 {
            return None;
        }
        self.previous = Some((bitrate, fps, true));
        Some(format!("v{bitrate},{fps},1\n"))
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
    fn first_video_timeout_excludes_unlock_and_hidden_time_and_ends_on_video() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut args = vec![
            "3".into(),
            "--post-unlock-delay-ms".into(),
            "750".into(),
            "--cursor-overlay".into(),
        ];
        let mut first = FirstFrameTimeout::new(&args, false, start);
        assert!(!first.timed_out(at(5549), false));
        assert!(first.timed_out(at(5550), false));
        clear_unlock_delay(&mut args);
        assert_eq!(args, ["3", "--cursor-overlay"]);
        let mut retry = FirstFrameTimeout::new(&args, true, start);
        assert!(!retry.timed_out(at(4999), false));
        assert!(!retry.timed_out(at(10000), true));
        assert!(!retry.timed_out(at(14999), false));
        assert!(retry.timed_out(at(15000), false));
        retry.received();
        assert!(!retry.timed_out(at(80000), false));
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
    fn only_large_paced_frames_hold_capture_and_the_next_tick_resumes_at_the_same_rate() {
        let mut c = CaptureControl::new(VideoSettings::default(), None);
        assert!(c.hold_for_send(6000, Some(1_600_000)).is_none());
        assert_eq!(c.update(false, true, false).unwrap(), "v4000000,60,0\n");
        assert!(c.hold_for_send(6000, None).is_none());
        assert!(c.hold_for_send(4000, Some(1_600_000)).is_none());
        assert_eq!(
            c.hold_for_send(4400, Some(1_600_000)).unwrap(),
            "v4000000,60,1\n"
        );
        assert!(c.hold_for_send(6000, Some(1_600_000)).is_none());
        assert_eq!(c.update(false, true, false).unwrap(), "v4000000,60,0\n");
    }

    #[test]
    fn apply_h264_profile_sets_mutually_exclusive_flag_for_capture_helper_args() {
        let mut short = vec!["1".into(), "30".into()];
        apply_h264_profile(&mut short, MacH264Profile::High);
        apply_h264_profile(&mut short, MacH264Profile::ConstrainedHigh);
        assert_eq!(short, ["1", "30"]);

        let mut args = vec!["1".into(), "60".into(), "4000000".into(), "2560".into()];
        apply_h264_profile(&mut args, MacH264Profile::High);
        apply_h264_profile(&mut args, MacH264Profile::High);
        assert_eq!(args, ["1", "60", "4000000", "2560", "--high-profile"]);

        apply_h264_profile(&mut args, MacH264Profile::ConstrainedHigh);
        apply_h264_profile(&mut args, MacH264Profile::ConstrainedHigh);
        assert_eq!(
            args,
            ["1", "60", "4000000", "2560", "--constrained-high-profile"]
        );

        apply_h264_profile(&mut args, MacH264Profile::Baseline);
        assert_eq!(args, ["1", "60", "4000000", "2560"]);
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

    #[test]
    fn capture_exit_failure_reason_distinguishes_user_stopped_from_other_exits() {
        assert_eq!(
            capture_exit_failure_reason(Some(CAPTURE_USER_STOPPED_EXIT_CODE)),
            "capture-user-stopped"
        );
        assert_eq!(capture_exit_failure_reason(Some(5)), "capture-helper-exited");
        assert_eq!(capture_exit_failure_reason(Some(0)), "capture-helper-exited");
        assert_eq!(capture_exit_failure_reason(None), "capture-helper-exited");
    }
}

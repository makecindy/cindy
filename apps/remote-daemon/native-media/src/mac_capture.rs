use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;
use tokio::process::{Child, ChildStdout};
use tokio::sync::{Mutex, Notify};

use crate::protocol::VideoSettings;

pub const CAPTURE_USER_STOPPED_EXIT_CODE: i32 = 6;
pub const CAPTURE_HELPER_STDIN_TIMEOUT: Duration = Duration::from_millis(200);
pub const CAPTURE_HELPER_STDIN_CLOSE_TIMEOUT: Duration = Duration::from_millis(500);
pub const CAPTURE_HELPER_QUICK_EXIT_WAIT: Duration = Duration::from_secs(1);
pub const CAPTURE_HELPER_REAPER_TIMEOUT: Duration = Duration::from_secs(65);
pub const MAX_REAPING_CAPTURE_HELPERS: usize = 8;

#[derive(Clone, Copy, Debug)]
pub struct CaptureTeardownPolicy {
    pub quick_wait: Duration,
    pub reaper_timeout: Duration,
    pub max_reaping: usize,
}

impl Default for CaptureTeardownPolicy {
    fn default() -> Self {
        Self {
            quick_wait: CAPTURE_HELPER_QUICK_EXIT_WAIT,
            reaper_timeout: CAPTURE_HELPER_REAPER_TIMEOUT,
            max_reaping: MAX_REAPING_CAPTURE_HELPERS,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureTeardownOutcome {
    Exited(Option<i32>),
    ReapingInBackground,
}

pub fn capture_source_key(executable: &str, args: &[String], lease: &str) -> String {
    if let Some(display_id) = args
        .first()
        .filter(|arg| !arg.is_empty() && arg.bytes().all(|byte| byte.is_ascii_digit()))
    {
        format!("display:{executable}:{display_id}")
    } else {
        format!("lease:{lease}")
    }
}

pub fn should_retry_capture_helper(
    timed_out: bool,
    retry: bool,
    stopped: bool,
    outcome: CaptureTeardownOutcome,
) -> bool {
    if !timed_out || retry || stopped {
        return false;
    }
    matches!(
        outcome,
        CaptureTeardownOutcome::Exited(code) if code != Some(CAPTURE_USER_STOPPED_EXIT_CODE)
    )
}

#[cfg(unix)]
pub fn signal_capture_helper_terminate(child: &Child) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGTERM: i32 = 15;
    if let Some(pid) = child
        .id()
        .and_then(|id| i32::try_from(id).ok())
        .filter(|&pid| pid > 0)
    {
        unsafe {
            let _ = kill(pid, SIGTERM);
        }
    }
}

#[cfg(not(unix))]
pub fn signal_capture_helper_terminate(_child: &Child) {}

async fn wait_child_draining_stdout(
    child: &mut Child,
    stdout: &mut Option<ChildStdout>,
) -> std::io::Result<std::process::ExitStatus> {
    let mut drain_buf = [0u8; 8192];
    let mut stdout_eof = stdout.is_none();
    loop {
        if stdout_eof {
            return child.wait().await;
        }
        let reader = stdout.as_mut().expect("stdout open");
        tokio::select! {
            status = child.wait() => return status,
            read = reader.read(&mut drain_buf) => {
                match read {
                    Ok(0) | Err(_) => {
                        *stdout = None;
                        stdout_eof = true;
                    }
                    Ok(_) => {}
                }
            }
        }
    }
}

struct ReapingEntry {
    id: u64,
    source_key: String,
}

pub struct CaptureReaper {
    policy: CaptureTeardownPolicy,
    next_id: AtomicU64,
    entries: Mutex<VecDeque<ReapingEntry>>,
    reaped_notify: Notify,
}

impl CaptureReaper {
    pub fn new(policy: CaptureTeardownPolicy) -> Self {
        Self {
            policy,
            next_id: AtomicU64::new(1),
            entries: Mutex::new(VecDeque::new()),
            reaped_notify: Notify::new(),
        }
    }

    pub async fn wait_for_admission(
        &self,
        source_key: &str,
        stop_notify: &Notify,
        stopped: &AtomicBool,
        budget: Duration,
    ) -> bool {
        let deadline = Instant::now() + budget;
        let limit = self.policy.max_reaping.max(1);
        loop {
            let reaped = self.reaped_notify.notified();
            tokio::pin!(reaped);
            reaped.as_mut().enable();
            let stop_notified = stop_notify.notified();
            tokio::pin!(stop_notified);
            stop_notified.as_mut().enable();
            if stopped.load(Ordering::SeqCst) {
                return false;
            }
            {
                let entries = self.entries.lock().await;
                let source_busy = entries.iter().any(|entry| entry.source_key == source_key);
                if !source_busy && entries.len() < limit {
                    return true;
                }
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            tokio::select! {
                _ = &mut stop_notified => return false,
                _ = &mut reaped => {}
                _ = tokio::time::sleep(remaining) => return false,
            }
        }
    }

    pub async fn teardown_child<F>(
        self: &Arc<Self>,
        mut child: Child,
        mut stdout: Option<ChildStdout>,
        source_key: String,
        on_user_stopped: F,
    ) -> CaptureTeardownOutcome
    where
        F: FnOnce() + Send + 'static,
    {
        if let Ok(Some(status)) = child.try_wait() {
            return CaptureTeardownOutcome::Exited(status.code());
        }
        signal_capture_helper_terminate(&child);
        match tokio::time::timeout(
            self.policy.quick_wait,
            wait_child_draining_stdout(&mut child, &mut stdout),
        )
        .await
        {
            Ok(Ok(status)) => CaptureTeardownOutcome::Exited(status.code()),
            Ok(Err(_)) | Err(_) => {
                self.handoff(child, stdout, source_key, on_user_stopped).await;
                CaptureTeardownOutcome::ReapingInBackground
            }
        }
    }

    async fn handoff<F>(
        self: &Arc<Self>,
        mut child: Child,
        mut stdout: Option<ChildStdout>,
        source_key: String,
        on_user_stopped: F,
    ) where
        F: FnOnce() + Send + 'static,
    {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut entries = self.entries.lock().await;
            entries.push_back(ReapingEntry { id, source_key });
        }
        let reaper = Arc::clone(self);
        tokio::spawn(async move {
            let sleep = tokio::time::sleep(reaper.policy.reaper_timeout);
            tokio::pin!(sleep);
            let exit_code = loop {
                enum WaitStep {
                    Exited(Option<i32>),
                    RetryWait,
                    TimedOut,
                }
                let step = tokio::select! {
                    status = wait_child_draining_stdout(&mut child, &mut stdout) => {
                        match status {
                            Ok(exited) => WaitStep::Exited(exited.code()),
                            Err(_) => WaitStep::RetryWait,
                        }
                    }
                    _ = &mut sleep => WaitStep::TimedOut,
                };
                match step {
                    WaitStep::Exited(code) => break code,
                    WaitStep::TimedOut => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        break None;
                    }
                    WaitStep::RetryWait => {
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                            _ = &mut sleep => {
                                let _ = child.kill().await;
                                let _ = child.wait().await;
                                break None;
                            }
                        }
                    }
                }
            };
            {
                let mut entries = reaper.entries.lock().await;
                if let Some(pos) = entries.iter().position(|entry| entry.id == id) {
                    entries.remove(pos);
                }
            }
            reaper.reaped_notify.notify_waiters();
            if exit_code == Some(CAPTURE_USER_STOPPED_EXIT_CODE) {
                on_user_stopped();
            }
        });
    }

    #[cfg(test)]
    pub async fn active_count(&self) -> usize {
        self.entries.lock().await.len()
    }
}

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

    #[cfg(test)]
    pub fn with_budget(budget: Duration, now: Instant) -> Self {
        Self {
            waiting_since: Some(now),
            budget,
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

    pub fn remaining(&self, now: Instant) -> Duration {
        let Some(started) = self.waiting_since else {
            return self.budget;
        };
        self.budget.saturating_sub(now.saturating_duration_since(started))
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

    #[test]
    fn retry_gate_requires_fast_non_user_stopped_exit() {
        assert!(should_retry_capture_helper(
            true,
            false,
            false,
            CaptureTeardownOutcome::Exited(Some(0))
        ));
        assert!(should_retry_capture_helper(
            true,
            false,
            false,
            CaptureTeardownOutcome::Exited(Some(5))
        ));
        assert!(!should_retry_capture_helper(
            true,
            false,
            false,
            CaptureTeardownOutcome::Exited(Some(CAPTURE_USER_STOPPED_EXIT_CODE))
        ));
        assert!(!should_retry_capture_helper(
            true,
            false,
            false,
            CaptureTeardownOutcome::ReapingInBackground
        ));
        assert!(!should_retry_capture_helper(
            true,
            true,
            false,
            CaptureTeardownOutcome::Exited(Some(0))
        ));
        assert!(!should_retry_capture_helper(
            true,
            false,
            true,
            CaptureTeardownOutcome::Exited(Some(0))
        ));
        assert!(!should_retry_capture_helper(
            false,
            false,
            false,
            CaptureTeardownOutcome::Exited(Some(0))
        ));
    }

    #[test]
    fn capture_source_key_separates_displays_and_falls_back_to_lease() {
        assert_eq!(
            capture_source_key("/bin/cap", &["1".into(), "30".into()], "lease-a"),
            "display:/bin/cap:1"
        );
        assert_eq!(
            capture_source_key("/bin/cap", &["2".into(), "30".into()], "lease-a"),
            "display:/bin/cap:2"
        );
        assert_eq!(
            capture_source_key("/bin/sh", &["-c".into(), "exit 0".into()], "lease-a"),
            "lease:lease-a"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn capture_reaper_gives_graceful_window_reports_late_user_stop_and_gates_admission() {
        let dir = std::env::temp_dir().join(format!(
            "cindy-reaper-test-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("graceful-done");

        let reaper = Arc::new(CaptureReaper::new(CaptureTeardownPolicy {
            quick_wait: Duration::from_secs(1),
            reaper_timeout: Duration::from_secs(2),
            max_reaping: 2,
        }));

        let mut child = tokio::process::Command::new("/bin/sh")
            .args([
                "-c",
                &format!(
                    "trap 'sleep 0.12; printf done > \"{}\"; exit 0' TERM; while :; do sleep 0.05; done",
                    marker.display()
                ),
            ])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(false)
            .spawn()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let stdout = child.stdout.take();
        let outcome = reaper
            .teardown_child(child, stdout, "lease:graceful".into(), || {})
            .await;
        assert_eq!(outcome, CaptureTeardownOutcome::Exited(Some(0)));
        assert!(marker.exists());

        let slow_reaper = Arc::new(CaptureReaper::new(CaptureTeardownPolicy {
            quick_wait: Duration::from_millis(50),
            reaper_timeout: Duration::from_secs(2),
            max_reaping: 1,
        }));
        let (user_stop_tx, user_stop_rx) = tokio::sync::oneshot::channel::<()>();
        let mut slow_child = tokio::process::Command::new("/bin/sh")
            .args([
                "-c",
                "trap 'sleep 0.22; exit 6' TERM; while :; do sleep 0.05; done",
            ])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(false)
            .spawn()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let slow_stdout = slow_child.stdout.take();
        let slow_outcome = slow_reaper
            .teardown_child(slow_child, slow_stdout, "lease:late-6".into(), move || {
                let _ = user_stop_tx.send(());
            })
            .await;
        assert_eq!(slow_outcome, CaptureTeardownOutcome::ReapingInBackground);

        let stop_notify = Notify::new();
        let stopped = AtomicBool::new(false);
        assert!(
            !slow_reaper
                .wait_for_admission("lease:other", &stop_notify, &stopped, Duration::from_millis(40))
                .await
        );
        assert!(
            slow_reaper
                .wait_for_admission("lease:late-6", &stop_notify, &stopped, Duration::from_secs(2))
                .await
        );
        assert_eq!(slow_reaper.active_count().await, 0);
        tokio::time::timeout(Duration::from_secs(1), user_stop_rx)
            .await
            .expect("late user-stopped callback fires")
            .expect("oneshot received");

        let stuck_reaper = Arc::new(CaptureReaper::new(CaptureTeardownPolicy {
            quick_wait: Duration::from_millis(30),
            reaper_timeout: Duration::from_millis(220),
            max_reaping: 1,
        }));
        let mut stuck = tokio::process::Command::new("/bin/sh")
            .args(["-c", "trap '' TERM; sleep 30"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(false)
            .spawn()
            .unwrap();
        let stuck_pid = stuck.id().unwrap() as i32;
        tokio::time::sleep(Duration::from_millis(40)).await;
        let stuck_out = stuck.stdout.take();
        assert_eq!(
            stuck_reaper
                .teardown_child(stuck, stuck_out, "lease:stuck".into(), || {})
                .await,
            CaptureTeardownOutcome::ReapingInBackground
        );
        assert!(
            !stuck_reaper
                .wait_for_admission("lease:stuck", &stop_notify, &stopped, Duration::from_millis(50))
                .await
        );
        assert_eq!(stuck_reaper.active_count().await, 1);
        assert!(
            stuck_reaper
                .wait_for_admission("lease:stuck", &stop_notify, &stopped, Duration::from_secs(1))
                .await
        );
        assert_eq!(stuck_reaper.active_count().await, 0);
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        assert_ne!(unsafe { kill(stuck_pid, 0) }, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

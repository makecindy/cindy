use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use bytes::Bytes;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;
use uuid::Uuid;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264, MIME_TYPE_OPUS};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice::mdns::MulticastDnsMode;
use webrtc::ice::network_type::NetworkType;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_gatherer_state::RTCIceGathererState;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::policy::bundle_policy::RTCBundlePolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtcp::receiver_report::ReceiverReport;
use webrtc::rtcp::reception_report::ReceptionReport;
use webrtc::rtcp::transport_feedbacks::transport_layer_cc::TransportLayerCc;
use webrtc::rtp::extension::{playout_delay_extension::PlayoutDelayExtension, HeaderExtension};
use webrtc::rtp::header::Header as RtpHeader;
use webrtc::rtp::packet::Packet as RtpPacket;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpHeaderExtensionCapability;
use webrtc::rtp_transceiver::rtp_codec::{
    RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType,
};
use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::{TrackLocal, TrackLocalContext, TrackLocalWriter};

use crate::capture_clock::CaptureClock;
use crate::encoder::{H264Encoder, H264StreamFramer, SyntheticFrameGenerator};
use crate::input_order::CaptureActivity;
use crate::protocol::{
    is_link_local_host_candidate, is_valid_channel_request_id, HostEvent, IceCandidateWire,
    IceReplyPayload, IceServerConfig, VideoSettings, VideoSourceConfig, CURSOR_PUSH_INTERVAL_MS,
    DISCONNECTED_GRACE_MS, ICE_BATCH_SIZE, LEGACY_GATHER_MS, MAX_CANDIDATES,
    MAX_CHANNEL_REPLY_BYTES, MAX_CONCURRENT_CHANNEL_REQUESTS, MAX_DATACHANNEL_MESSAGE_BYTES,
    MAX_INPUT_EVENTS_PER_BATCH, VIEW_PING_INTERVAL_MS,
};

async fn send_h264_child_cmd(stdin_slot: &Arc<Mutex<Option<ChildStdin>>>, cmd: &[u8]) {
    let Ok(mut guard) = tokio::time::timeout(
        crate::mac_capture::CAPTURE_HELPER_STDIN_TIMEOUT,
        stdin_slot.lock(),
    )
    .await
    else {
        return;
    };
    if let Some(stdin) = guard.as_mut() {
        let outcome = tokio::time::timeout(crate::mac_capture::CAPTURE_HELPER_STDIN_TIMEOUT, async {
            stdin.write_all(cmd).await?;
            stdin.flush().await
        })
        .await;
        if matches!(outcome, Ok(Err(_))) {
            let _ = guard.take();
        }
    }
}

async fn close_h264_child_stdin(stdin_slot: &Arc<Mutex<Option<ChildStdin>>>) {
    if let Ok(mut guard) = tokio::time::timeout(
        crate::mac_capture::CAPTURE_HELPER_STDIN_CLOSE_TIMEOUT,
        stdin_slot.lock(),
    )
    .await
    {
        let _ = guard.take();
        return;
    }
    let slot = Arc::clone(stdin_slot);
    tokio::spawn(async move {
        let _ = slot.lock().await.take();
    });
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum H264VideoQueueStatus {
    Sent,
    Full,
    Closed,
}

fn h264_video_queue_status<T>(
    result: Result<(), mpsc::error::TrySendError<T>>,
) -> H264VideoQueueStatus {
    match result {
        Ok(()) => H264VideoQueueStatus::Sent,
        Err(mpsc::error::TrySendError::Full(_)) => H264VideoQueueStatus::Full,
        Err(mpsc::error::TrySendError::Closed(_)) => H264VideoQueueStatus::Closed,
    }
}

#[derive(Default)]
struct H264VideoQueueRecovery {
    pending_keyframe: bool,
    last_request: Option<std::time::Instant>,
}

impl H264VideoQueueRecovery {
    fn request_if_allowed(&mut self, now: std::time::Instant) -> bool {
        if self
            .last_request
            .is_some_and(|last| now.saturating_duration_since(last) < RTCP_KEYFRAME_MIN_INTERVAL)
        {
            return false;
        }
        self.last_request = Some(now);
        true
    }

    fn on_queue_result(
        &mut self,
        status: H264VideoQueueStatus,
        keyframe: bool,
        now: std::time::Instant,
    ) -> bool {
        match status {
            H264VideoQueueStatus::Closed => false,
            H264VideoQueueStatus::Sent if keyframe => {
                self.pending_keyframe = false;
                self.last_request = None;
                false
            }
            H264VideoQueueStatus::Sent => false,
            H264VideoQueueStatus::Full => {
                self.pending_keyframe = true;
                self.request_if_allowed(now)
            }
        }
    }

    fn request_when_capacity_available(
        &mut self,
        capacity: usize,
        now: std::time::Instant,
    ) -> bool {
        self.pending_keyframe && capacity > 0 && self.request_if_allowed(now)
    }
}

const H264_BASELINE_FMTP: &str =
    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f";
#[cfg(any(target_os = "windows", target_os = "macos", test))]
const H264_HIGH_FMTP: &str =
    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032";
#[cfg(any(target_os = "windows", target_os = "macos", test))]
const H264_CONSTRAINED_HIGH_FMTP: &str =
    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c32";

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn preferred_h264_high_fmtp(description: &RTCSessionDescription) -> Option<&'static str> {
    let sdp = description.unmarshal().ok()?;
    let video = sdp
        .media_descriptions
        .iter()
        .find(|m| m.media_name.media == "video" && m.media_name.port.value > 0)?;
    if video.attributes.iter().any(|a| a.key == "inactive") {
        return None;
    }
    let mut h264_pts = HashSet::new();
    for attr in video.attributes.iter().filter(|a| a.key == "rtpmap") {
        let mut fields = attr.value.as_deref()?.split_whitespace();
        let pt = fields.next()?;
        let codec = fields.next()?;
        if codec.eq_ignore_ascii_case("H264/90000")
            && video.media_name.formats.iter().any(|fmt| fmt == pt)
        {
            h264_pts.insert(pt.to_owned());
        }
    }
    let mut constrained_high = false;
    for attr in video.attributes.iter().filter(|a| a.key == "fmtp") {
        let Some(value) = attr.value.as_deref() else {
            continue;
        };
        let mut parts = value.splitn(2, char::is_whitespace);
        let Some(pt) = parts.next() else {
            continue;
        };
        if !h264_pts.contains(pt) {
            continue;
        }
        let params = parts.next().unwrap_or("");
        let mut packetization_one = false;
        let mut profile_level_id: Option<&str> = None;
        for item in params.split(';') {
            let Some((key, val)) = item.trim().split_once('=') else {
                continue;
            };
            let key = key.trim();
            let val = val.trim();
            if key.eq_ignore_ascii_case("packetization-mode") {
                packetization_one = val == "1";
            } else if key.eq_ignore_ascii_case("profile-level-id") {
                profile_level_id = Some(val);
            }
        }
        let Some(plid) = profile_level_id.filter(|id| packetization_one && id.len() == 6 && id.bytes().all(|b| b.is_ascii_hexdigit())) else {
            continue;
        };
        if plid[..4].eq_ignore_ascii_case("6400") {
            return Some(H264_HIGH_FMTP);
        }
        if plid[..4].eq_ignore_ascii_case("640c") {
            constrained_high = true;
        }
    }
    constrained_high.then_some(H264_CONSTRAINED_HIGH_FMTP)
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn register_constrained_high_h264(media_engine: &mut MediaEngine) -> Result<()> {
    use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecParameters;
    use webrtc::rtp_transceiver::RTCPFeedback;

    media_engine
        .register_codec(
            RTCRtpCodecParameters {
                capability: RTCRtpCodecCapability {
                    mime_type: MIME_TYPE_H264.to_owned(),
                    clock_rate: 90_000,
                    channels: 0,
                    sdp_fmtp_line: H264_CONSTRAINED_HIGH_FMTP.to_owned(),
                    rtcp_feedback: vec![
                        RTCPFeedback {
                            typ: "goog-remb".to_owned(),
                            parameter: String::new(),
                        },
                        RTCPFeedback {
                            typ: "ccm".to_owned(),
                            parameter: "fir".to_owned(),
                        },
                        RTCPFeedback {
                            typ: "nack".to_owned(),
                            parameter: String::new(),
                        },
                        RTCPFeedback {
                            typ: "nack".to_owned(),
                            parameter: "pli".to_owned(),
                        },
                    ],
                },
                payload_type: 122,
                ..Default::default()
            },
            RTPCodecType::Video,
        )
        .context("register constrained high H.264 codec")
}

#[cfg(any(target_os = "macos", test))]
fn mac_h264_profile_for_fmtp(fmtp: Option<&str>) -> crate::mac_capture::MacH264Profile {
    match fmtp {
        Some(H264_HIGH_FMTP) => crate::mac_capture::MacH264Profile::High,
        Some(H264_CONSTRAINED_HIGH_FMTP) => crate::mac_capture::MacH264Profile::ConstrainedHigh,
        _ => crate::mac_capture::MacH264Profile::Baseline,
    }
}

const RTCP_KEYFRAME_MIN_INTERVAL: Duration = Duration::from_millis(600);

#[derive(Default)]
struct RtcpKeyframeGate {
    last_allowed: Option<std::time::Instant>,
    pending: bool,
}

impl RtcpKeyframeGate {
    fn allow(&mut self, now: std::time::Instant) -> bool {
        if self
            .last_allowed
            .is_some_and(|last| now.saturating_duration_since(last) < RTCP_KEYFRAME_MIN_INTERVAL)
        {
            self.pending = true;
            return false;
        }
        self.last_allowed = Some(now);
        self.pending = false;
        true
    }

    fn pending_deadline(&self) -> Option<std::time::Instant> {
        self.pending
            .then(|| {
                self.last_allowed
                    .and_then(|last| last.checked_add(RTCP_KEYFRAME_MIN_INTERVAL))
            })
            .flatten()
    }

    fn take_due(&mut self, now: std::time::Instant) -> bool {
        if !self.pending {
            return false;
        }
        if self
            .last_allowed
            .is_some_and(|last| now.saturating_duration_since(last) < RTCP_KEYFRAME_MIN_INTERVAL)
        {
            return false;
        }
        self.pending = false;
        self.last_allowed = Some(now);
        true
    }

    fn clear_pending(&mut self) {
        self.pending = false;
    }
}

async fn request_video_keyframe(encoder: &Mutex<H264Encoder>, capture_keyframe: &AtomicBool) {
    encoder.lock().await.request_keyframe();
    capture_keyframe.store(true, Ordering::SeqCst);
}

async fn emit_rtcp_keyframe(
    encoder: &Mutex<H264Encoder>,
    capture_keyframe: &AtomicBool,
    h264_stdin: &Arc<Mutex<Option<ChildStdin>>>,
    events_tx: &mpsc::UnboundedSender<HostEvent>,
    lease: &str,
) {
    request_video_keyframe(encoder, capture_keyframe).await;
    send_h264_child_cmd(h264_stdin, b"k").await;
    let _ = events_tx.send(HostEvent::KeyframeNeeded {
        lease: lease.to_owned(),
    });
}

#[cfg(any(target_os = "windows", test))]
async fn until_windows_capture_stops<T>(
    stop: &tokio::sync::Notify,
    work: impl std::future::Future<Output = T>,
) -> Option<T> {
    tokio::select! {
        biased;
        _ = stop.notified() => None,
        result = work => Some(result),
    }
}

#[cfg(any(target_os = "windows", test))]
fn windows_frame_interval(fps: u32, background: bool) -> Duration {
    let rate = fps.clamp(5, if background { 15 } else { 60 });
    Duration::from_secs_f64(1.0 / f64::from(rate))
}

#[cfg(any(target_os = "windows", test))]
fn windows_frame_wait(
    deadline: &mut std::time::Instant,
    interval: Duration,
    now: std::time::Instant,
) -> Duration {
    *deadline = (*deadline + interval).max(now);
    deadline.saturating_duration_since(now)
}

#[cfg(any(target_os = "windows", test))]
fn windows_capture_update<T>(
    last_sent: Option<u64>,
    retry_until: Option<std::time::Instant>,
    now: impl Fn() -> std::time::Instant,
    mut capture: impl FnMut(u32) -> Result<Option<T>>,
) -> Result<Option<T>> {
    let deadline = retry_until
        .filter(|_| last_sent.is_some_and(|id| id & 1 == 0))
        .map(|end| end.min(now() + Duration::from_millis(16)));
    let image = capture(2)?;
    let Some(end) = deadline.filter(|_| image.is_none()) else {
        return Ok(image);
    };
    let remaining = end.saturating_duration_since(now()).as_millis() as u32;
    if remaining == 0 {
        return Ok(None);
    }
    capture(remaining)
}

#[cfg(any(target_os = "windows", test))]
async fn wait_for_windows_interaction(
    order: &Mutex<crate::input_order::InputOrder>,
    started: &tokio::sync::Notify,
    deadline: std::time::Instant,
) -> bool {
    tokio::time::timeout_at(deadline.into(), async {
        loop {
            started.notified().await;
            if order.lock().await.interacting(std::time::Instant::now()) {
                return;
            }
        }
    })
    .await
    .is_ok()
}

#[cfg(target_os = "windows")]
fn wait_for_windows_capture(
    order: &Mutex<crate::input_order::InputOrder>,
    started: &tokio::sync::Notify,
    wait: Option<&crate::windows_capture_wait::CaptureWait>,
    deadline: std::time::Instant,
) -> bool {
    if let Some(wait) = wait {
        while let Some(woken) = wait.wait_until(deadline) {
            if !woken {
                return false;
            }
            if order.blocking_lock().interacting(std::time::Instant::now()) {
                return true;
            }
        }
    }
    tokio::runtime::Handle::current().block_on(wait_for_windows_interaction(order, started, deadline))
}

#[cfg(any(target_os = "windows", test))]
fn windows_capture_rates(
    fps: u32,
    auto: bool,
    background: bool,
    hardware: bool,
    interacting: bool,
) -> (u32, u32) {
    if background {
        let limited = fps.min(15);
        return (limited, limited);
    }
    if auto && fps == 30 && hardware {
        return (if interacting { 60 } else { 30 }, 60);
    }
    (fps, fps)
}

#[cfg(any(target_os = "windows", test))]
struct WindowsWrite {
    id: u64,
    requested: bool,
    task: JoinHandle<(CaptureClock, FrameOutcome)>,
}

#[cfg(any(target_os = "windows", test))]
impl Drop for WindowsWrite {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(any(target_os = "windows", test))]
#[derive(Default)]
struct WindowsFrameDelivery {
    pending: Option<WindowsWrite>,
    clock: CaptureClock,
    last_sent: Option<u64>,
    failures: u32,
}

#[cfg(any(target_os = "windows", test))]
impl WindowsFrameDelivery {
    fn can_retry_capture(&self) -> bool {
        self.pending
            .as_ref()
            .is_none_or(|write| write.task.is_finished())
    }

    fn skip_id(&self, require_frame: bool) -> Option<u64> {
        if require_frame {
            None
        } else {
            self.pending
                .as_ref()
                .map(|write| write.id)
                .or(self.last_sent)
        }
    }

    fn start<F>(&mut self, id: u64, requested: bool, write: impl FnOnce(CaptureClock) -> F)
    where
        F: std::future::Future<Output = (CaptureClock, FrameOutcome)> + Send + 'static,
    {
        assert!(self.pending.is_none());
        self.pending = Some(WindowsWrite {
            id,
            requested,
            task: tokio::spawn(write(std::mem::take(&mut self.clock))),
        });
    }

    async fn finish(
        &mut self,
        stop: &tokio::sync::Notify,
        keyframe: &AtomicBool,
    ) -> Result<bool, &'static str> {
        let Some(mut write) = self.pending.take() else {
            return Ok(true);
        };
        let Some(result) = until_windows_capture_stops(stop, &mut write.task).await else {
            write.task.abort();
            let _ = (&mut write.task).await;
            return Ok(false);
        };
        let (clock, outcome) = result.map_err(|_| "windows-write-failed")?;
        self.clock = clock;
        let usable = matches!(outcome, FrameOutcome::Sent)
            || (matches!(outcome, FrameOutcome::Skipped) && !write.requested);
        if let Some(reason) = self.record(write.id, outcome, write.requested, keyframe) {
            return Err(reason);
        }
        Ok(usable)
    }

    fn record(
        &mut self,
        hash: u64,
        outcome: FrameOutcome,
        requested: bool,
        keyframe: &AtomicBool,
    ) -> Option<&'static str> {
        let reason = match outcome {
            FrameOutcome::Sent => {
                self.last_sent = Some(hash);
                self.failures = 0;
                return None;
            }
            FrameOutcome::Skipped => {
                if requested {
                    keyframe.store(true, Ordering::SeqCst);
                }
                return None;
            }
            FrameOutcome::EncodeFailed => "windows-encode-failed",
            FrameOutcome::WriteFailed => "windows-write-failed",
        };
        keyframe.store(true, Ordering::SeqCst);
        self.failures += 1;
        (self.failures >= 10).then_some(reason)
    }
}

#[cfg(any(target_os = "windows", test))]
fn preserve_unencoded_keyframe(requested: bool, has_frame: bool, keyframe: &AtomicBool) {
    if requested && !has_frame {
        keyframe.store(true, Ordering::SeqCst);
    }
}

enum FrameOutcome {
    Sent,
    Skipped,
    EncodeFailed,
    WriteFailed,
}

fn register_video_playout(engine: &mut MediaEngine) -> Result<()> {
    engine
        .register_header_extension(
            RTCRtpHeaderExtensionCapability {
                uri: video_playout_delay(0).uri().into_owned(),
            },
            RTPCodecType::Video,
            None,
        )
        .context("register video playout delay")
}

fn video_playout_delay(max_delay: u16) -> HeaderExtension {
    HeaderExtension::PlayoutDelay(PlayoutDelayExtension {
        min_delay: 0,
        max_delay,
    })
}

fn reception_rtt_ms(report: &ReceptionReport, now: SystemTime) -> Option<u32> {
    if report.last_sender_report == 0 {
        return None;
    }
    let unix = now.duration_since(UNIX_EPOCH).ok()?;
    let seconds = unix.as_secs() + 2_208_988_800;
    let compact_ntp =
        ((seconds as u32) << 16) | ((u64::from(unix.subsec_nanos()) << 16) / 1_000_000_000) as u32;
    let elapsed = compact_ntp
        .wrapping_sub(report.last_sender_report)
        .wrapping_sub(report.delay);
    (elapsed < 10 * 65_536).then(|| elapsed * 1000 / 65_536)
}

struct PlayoutDelayPolicy {
    ssrc: u32,
    max_delay: Arc<AtomicU16>,
    last_report: Option<(u32, i32)>,
    clean_streak: u8,
}

impl PlayoutDelayPolicy {
    fn new(ssrc: u32) -> Self {
        Self {
            ssrc,
            max_delay: Arc::new(AtomicU16::new(0)),
            last_report: None,
            clean_streak: 0,
        }
    }

    fn max_delay(&self) -> Arc<AtomicU16> {
        Arc::clone(&self.max_delay)
    }

    fn observe(&mut self, report: &ReceptionReport, rtt_ms: Option<u32>, suspended: bool) {
        if suspended {
            self.last_report = None;
            self.clean_streak = 0;
            return;
        }
        let seq = report.last_sequence_number;
        let lost = ((report.total_lost << 8) as i32) >> 8;
        let lost_delta = match self.last_report {
            Some((prev_seq, prev_lost)) => {
                let advance = seq.wrapping_sub(prev_seq);
                if advance == 0 || advance > i32::MAX as u32 {
                    return;
                }
                (lost - prev_lost).max(0) as u32
            }
            None => 0,
        };
        self.last_report = Some((seq, lost));
        let jitter_ms = report.jitter / 90;
        if rtt_ms.is_some_and(|rtt| rtt >= 60) || lost_delta > 0 || jitter_ms >= 20 {
            self.clean_streak = 0;
            let budget_ms = rtt_ms
                .map_or(100, |rtt| rtt.saturating_mul(2))
                .max(jitter_ms.saturating_mul(4))
                .clamp(80, 500);
            self.max_delay
                .store(budget_ms.div_ceil(10) as u16, Ordering::Relaxed);
        } else if rtt_ms.is_some_and(|rtt| rtt <= 40) && lost_delta == 0 && jitter_ms < 15 {
            self.clean_streak = self.clean_streak.saturating_add(1);
            if self.clean_streak >= 2 {
                self.max_delay.store(0, Ordering::Relaxed);
            }
        } else {
            self.clean_streak = 0;
        }
    }
}

async fn write_captured_frame(
    track: &TrackLocalStaticSample,
    clock: &mut CaptureClock,
    encoded: Option<Vec<u8>>,
    duration: Duration,
    playout_max_delay: u16,
) -> FrameOutcome {
    let Some(nal) = encoded else {
        return FrameOutcome::EncodeFailed;
    };
    if nal.is_empty() {
        return FrameOutcome::Skipped;
    }
    if let Some(gap) = clock.advance(std::time::Instant::now(), duration) {
        let advance = Sample {
            duration: gap,
            ..Default::default()
        };
        if track.write_sample(&advance).await.is_err() {
            return FrameOutcome::WriteFailed;
        }
    }
    let sample = Sample {
        data: Bytes::from(nal),
        duration,
        ..Default::default()
    };
    match track
        .write_sample_with_extensions(&sample, &[video_playout_delay(playout_max_delay)])
        .await
    {
        Ok(()) => FrameOutcome::Sent,
        Err(_) => FrameOutcome::WriteFailed,
    }
}

#[derive(Default)]
struct VideoWrites {
    direct_uhd: AtomicU64,
    other: AtomicU64,
}

impl VideoWrites {
    fn record(&self, outcome: &FrameOutcome, direct_uhd: bool) {
        if matches!(outcome, FrameOutcome::Sent) {
            let count = if direct_uhd {
                &self.direct_uhd
            } else {
                &self.other
            };
            count.fetch_add(1, Ordering::Relaxed);
        }
    }
}

#[cfg(target_os = "windows")]
struct WindowsTimerPeriod {
    end_period: unsafe extern "system" fn(u32) -> u32,
    _library: libloading::os::windows::Library,
}

#[cfg(target_os = "windows")]
impl WindowsTimerPeriod {
    fn disable_timer_resolution_throttling() {
        use libloading::os::windows::{Library, LOAD_LIBRARY_SEARCH_SYSTEM32};

        #[repr(C)]
        struct ProcessPowerThrottlingState {
            version: u32,
            control_mask: u32,
            state_mask: u32,
        }

        type GetCurrentProcessFn = unsafe extern "system" fn() -> *mut std::ffi::c_void;
        type SetProcessInformationFn =
            unsafe extern "system" fn(*mut std::ffi::c_void, u32, *const std::ffi::c_void, u32) -> i32;

        unsafe {
            let Ok(kernel32) = Library::load_with_flags("kernel32.dll", LOAD_LIBRARY_SEARCH_SYSTEM32)
            else {
                return;
            };
            let (Ok(get_current_process), Ok(set_process_information)) = (
                kernel32.get::<GetCurrentProcessFn>(b"GetCurrentProcess"),
                kernel32.get::<SetProcessInformationFn>(b"SetProcessInformation"),
            ) else {
                return;
            };
            let state = ProcessPowerThrottlingState {
                version: 1,
                control_mask: 0x4,
                state_mask: 0,
            };
            let _ = set_process_information(
                get_current_process(),
                4,
                (&state as *const ProcessPowerThrottlingState).cast(),
                std::mem::size_of::<ProcessPowerThrottlingState>() as u32,
            );
        }
    }

    fn enable() -> Option<Self> {
        use libloading::os::windows::{Library, LOAD_LIBRARY_SEARCH_SYSTEM32};

        type TimePeriodFn = unsafe extern "system" fn(u32) -> u32;

        Self::disable_timer_resolution_throttling();
        unsafe {
            let library = Library::load_with_flags("winmm.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
            let begin_period = *library.get::<TimePeriodFn>(b"timeBeginPeriod").ok()?;
            let end_period = *library.get::<TimePeriodFn>(b"timeEndPeriod").ok()?;
            if begin_period(1) != 0 {
                return None;
            }
            Some(Self {
                end_period,
                _library: library,
            })
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for WindowsTimerPeriod {
    fn drop(&mut self) {
        unsafe {
            let _ = (self.end_period)(1);
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct OfferedOpusCodec {
    mid: Option<String>,
    payload_type: u8,
    fmtp: String,
}

#[derive(Clone)]
struct ForcedOpusBinding {
    sender_id: String,
    ssrc: u32,
    writer: Arc<dyn TrackLocalWriter + Send + Sync>,
    paused: Arc<dyn Fn() -> bool + Send + Sync>,
}

struct ForcedOpusTrack {
    capability: RTCRtpCodecCapability,
    payload_type: u8,
    id: String,
    stream_id: String,
    bindings: Mutex<Vec<ForcedOpusBinding>>,
    sequence_number: AtomicU64,
    timestamp: AtomicU64,
}

impl ForcedOpusTrack {
    fn new(payload_type: u8, fmtp: String) -> Self {
        Self {
            capability: RTCRtpCodecCapability {
                mime_type: MIME_TYPE_OPUS.to_owned(),
                clock_rate: crate::audio_encoder::AUDIO_SAMPLE_RATE,
                channels: crate::audio_encoder::AUDIO_CHANNELS as u16,
                sdp_fmtp_line: fmtp,
                ..Default::default()
            },
            payload_type,
            id: "cindy-desktop-audio".to_owned(),
            stream_id: "cindy-desktop-stream".to_owned(),
            bindings: Mutex::new(Vec::new()),
            sequence_number: AtomicU64::new(0),
            timestamp: AtomicU64::new(0),
        }
    }

    async fn write_sample(&self, sample: &Sample) -> webrtc::error::Result<()> {
        let bindings = self.bindings.lock().await.clone();
        for binding in &bindings {
            if (binding.paused)() {
                continue;
            }
            let packet = RtpPacket {
                header: RtpHeader {
                    version: 2,
                    payload_type: self.payload_type,
                    sequence_number: self.sequence_number.fetch_add(1, Ordering::Relaxed) as u16,
                    timestamp: self.timestamp.fetch_add(
                        (sample.duration.as_secs_f64()
                            * crate::audio_encoder::AUDIO_SAMPLE_RATE as f64)
                            as u64,
                        Ordering::Relaxed,
                    ) as u32,
                    ssrc: binding.ssrc,
                    ..Default::default()
                },
                payload: sample.data.clone(),
            };
            binding.writer.write_rtp(&packet).await?;
        }
        Ok(())
    }
}

#[async_trait]
impl TrackLocal for ForcedOpusTrack {
    async fn bind(&self, context: &TrackLocalContext) -> webrtc::error::Result<RTCRtpCodecParameters> {
        if !context
            .codec_parameters()
            .iter()
            .any(|codec| codec.payload_type == self.payload_type)
        {
            return Err(webrtc::error::Error::ErrUnsupportedCodec);
        }
        let mut bindings = self.bindings.lock().await;
        bindings.retain(|binding| binding.sender_id != context.id());
        let paused = context.paused();
        bindings.push(ForcedOpusBinding {
            sender_id: context.id(),
            ssrc: context.ssrc(),
            writer: context.write_stream(),
            paused: Arc::new(move || paused.load(Ordering::SeqCst)),
        });
        Ok(RTCRtpCodecParameters {
            capability: self.capability.clone(),
            payload_type: self.payload_type,
            ..Default::default()
        })
    }

    async fn unbind(&self, context: &TrackLocalContext) -> webrtc::error::Result<()> {
        let mut bindings = self.bindings.lock().await;
        bindings.retain(|binding| binding.sender_id != context.id());
        Ok(())
    }

    fn id(&self) -> &str {
        &self.id
    }

    fn rid(&self) -> Option<&str> {
        None
    }

    fn stream_id(&self) -> &str {
        &self.stream_id
    }

    fn kind(&self) -> RTPCodecType {
        RTPCodecType::Audio
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn offered_opus_codec(description: &RTCSessionDescription) -> Option<OfferedOpusCodec> {
    let sdp = description.unmarshal().ok()?;
    for media in sdp
        .media_descriptions
        .iter()
        .filter(|media| media.media_name.media == "audio")
    {
        if media.media_name.port.value == 0
            || media
                .attributes
                .iter()
                .any(|attr| attr.key == "inactive" || attr.key == "sendonly")
        {
            continue;
        }
        for attr in media.attributes.iter().filter(|a| a.key == "rtpmap") {
            let Some(value) = attr.value.as_deref() else {
                continue;
            };
            let mut fields = value.split_whitespace();
            let Some(pt_str) = fields.next() else {
                continue;
            };
            let Some(codec) = fields.next() else {
                continue;
            };
            let is_opus = codec.eq_ignore_ascii_case("opus/48000/2")
                || codec.eq_ignore_ascii_case("opus/48000");
            if is_opus && media.media_name.formats.iter().any(|fmt| fmt == pt_str) {
                if let Ok(pt) = pt_str.parse::<u8>() {
                    let fmtp = media
                        .attributes
                        .iter()
                        .filter(|a| a.key == "fmtp")
                        .find_map(|attr| {
                            let value = attr.value.as_deref()?;
                            let mut parts = value.splitn(2, char::is_whitespace);
                            let fmtp_pt = parts.next()?;
                            (fmtp_pt == pt_str)
                                .then(|| parts.next().unwrap_or("").trim().to_owned())
                        })
                        .unwrap_or_default();
                    let mid = media
                        .attributes
                        .iter()
                        .find(|attr| attr.key == "mid")
                        .and_then(|attr| attr.value.as_deref())
                        .map(str::to_owned);
                    return Some(OfferedOpusCodec {
                        mid,
                        payload_type: pt,
                        fmtp,
                    });
                }
            }
        }
    }
    None
}

fn register_offered_opus(media_engine: &mut MediaEngine, payload_type: u8, fmtp: &str) -> Result<()> {
    use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecParameters;

    media_engine
        .register_codec(
            RTCRtpCodecParameters {
                capability: RTCRtpCodecCapability {
                    mime_type: MIME_TYPE_OPUS.to_owned(),
                    clock_rate: crate::audio_encoder::AUDIO_SAMPLE_RATE,
                    channels: crate::audio_encoder::AUDIO_CHANNELS as u16,
                    sdp_fmtp_line: fmtp.to_owned(),
                    rtcp_feedback: vec![],
                },
                payload_type,
                ..Default::default()
            },
            RTPCodecType::Audio,
        )
        .context("register offered Opus audio codec")
}

fn source_provides_audio(
    video_source: &Option<VideoSourceConfig>,
    settings: &VideoSettings,
) -> bool {
    if !settings.audio {
        return false;
    }
    match video_source {
        Some(VideoSourceConfig::H264Command { args, .. }) => {
            args.iter().any(|arg| arg == "--audio")
        }
        Some(VideoSourceConfig::WindowsDisplay { .. }) => cfg!(target_os = "windows"),
        Some(VideoSourceConfig::Synthetic { audio, .. }) => *audio,
        _ => false,
    }
}

struct ActiveSession {
    stream_id: Uuid,
    writes: Arc<VideoWrites>,
    audio_packets_sent: Arc<AtomicU64>,
    transport: crate::video_feedback::VideoFeedback,
    lease: String,
    attempt_id: Option<String>,
    pc: Arc<RTCPeerConnection>,
    video_track: Arc<TrackLocalStaticSample>,
    encoder: Arc<Mutex<H264Encoder>>,
    local_candidates: Arc<Mutex<Vec<IceCandidateWire>>>,
    seen_remote_candidates: Arc<Mutex<HashSet<String>>>,
    gathering_complete: Arc<AtomicBool>,
    viewer_hidden: Arc<AtomicBool>,
    background: Arc<AtomicBool>,
    keyframe_needed: Arc<AtomicBool>,
    settings: Arc<Mutex<VideoSettings>>,
    latest_cursor: Arc<Mutex<Option<Value>>>,
    h264_stdin: Arc<Mutex<Option<ChildStdin>>>,
    previews: tokio::sync::broadcast::Sender<Vec<u8>>,
    h264_stop: Arc<tokio::sync::Notify>,
    h264_capture_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    data_channel: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
    pending_channel_requests: Arc<AtomicUsize>,
    disconnect_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    tasks: Arc<Mutex<Vec<JoinHandle<()>>>>,
    #[cfg(target_os = "windows")]
    stop_capture: Arc<tokio::sync::Notify>,
    #[cfg(target_os = "windows")]
    _timer_period: Option<WindowsTimerPeriod>,
    stopped: Arc<AtomicBool>,
}

impl ActiveSession {
    async fn shutdown(self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.h264_stop.notify_waiters();
        #[cfg(target_os = "windows")]
        self.stop_capture.notify_one();
        close_h264_child_stdin(&self.h264_stdin).await;
        if let Some(dt) = self.disconnect_task.lock().await.take() {
            dt.abort();
        }
        let handles: Vec<JoinHandle<()>> = std::mem::take(&mut *self.tasks.lock().await);
        for task in &handles {
            task.abort();
        }
        for task in handles {
            let _ = task.await;
        }
        if let Some(capture_task) = self.h264_capture_task.lock().await.take() {
            let _ = capture_task.await;
        }
        if let Some(dc) = self.data_channel.lock().await.take() {
            let _ = dc.close().await;
        }
        let _ = self.pc.close().await;
    }
}

fn turn_tls_client_config() -> Result<rustls::ClientConfig> {
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::CertificateDer;

    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    if let Some(path) = std::env::var_os("CINDY_REMOTE_MEDIA_TURN_TLS_CA_PEM") {
        let certs = CertificateDer::pem_file_iter(path).context("open TURN TLS CA file")?;
        for cert in certs {
            roots
                .add(cert.context("parse TURN TLS CA certificate")?)
                .context("trust TURN TLS CA certificate")?;
        }
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("configure TURN TLS versions")?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum IceMode {
    Normal,
    LoopbackOnly,
}

impl IceMode {
    fn current() -> Self {
        if cfg!(test) || std::env::var("CINDY_REMOTE_MEDIA_LOOPBACK_ONLY").as_deref() == Ok("1") {
            Self::LoopbackOnly
        } else {
            Self::Normal
        }
    }

    fn settings(self) -> SettingEngine {
        let mut engine = SettingEngine::default();
        if self == Self::LoopbackOnly {
            engine.set_ice_multicast_dns_mode(MulticastDnsMode::Disabled);
            engine.set_network_types(vec![NetworkType::Udp4]);
            engine.set_include_loopback_candidate(true);
            engine.set_ip_filter(Box::new(|ip| ip == std::net::Ipv4Addr::LOCALHOST));
        } else {
            if std::env::var("CINDY_REMOTE_MEDIA_ALLOW_LOOPBACK_ICE").as_deref() == Ok("1") {
                engine.set_include_loopback_candidate(true);
            }
            match turn_tls_client_config() {
                Ok(config) => engine.set_turn_tls_config(Some(Arc::new(config))),
                Err(err) => eprintln!("TURN TLS configuration unavailable: {err:#}"),
            }
        }
        engine
    }

    fn offer(
        self,
        sdp: String,
        servers: &[IceServerConfig],
        relay_only: bool,
    ) -> Result<RTCSessionDescription> {
        if self == Self::LoopbackOnly && (relay_only || !servers.is_empty()) {
            return Err(anyhow!("loopback ICE does not allow servers or relay"));
        }
        let offer = RTCSessionDescription::offer(sdp).context("parse remote offer SDP")?;
        if self == Self::LoopbackOnly {
            validate_loopback_sdp(&offer)?;
        }
        Ok(offer)
    }

    fn validate_trickle(self, candidates: &[IceCandidateWire]) -> Result<()> {
        if self == Self::LoopbackOnly {
            for candidate in candidates {
                let raw = candidate.candidate.as_str();
                if !raw.is_empty()
                    && !loopback_candidate(raw.strip_prefix("candidate:").unwrap_or(raw))
                {
                    return Err(anyhow!("invalid loopback ICE candidate"));
                }
            }
        }
        Ok(())
    }
}

fn loopback_candidate(raw: &str) -> bool {
    let fields: Vec<_> = raw.split_whitespace().collect();
    let [_, "1" | "2", transport, priority, "127.0.0.1", port, "typ", "host", extensions @ ..] =
        fields.as_slice()
    else {
        return false;
    };
    !raw.contains(['\r', '\n'])
        && transport.eq_ignore_ascii_case("udp")
        && priority.parse::<u32>().is_ok()
        && port.parse::<u16>().is_ok_and(|p| p != 0)
        && extensions.chunks(2).all(|pair| {
            matches!(pair, ["generation" | "ufrag" | "network-id" | "network-cost", _])
        })
}

fn validate_loopback_sdp(description: &RTCSessionDescription) -> Result<()> {
    let parsed = description.unmarshal().context("parse loopback SDP")?;
    let local_or_placeholder = |addr: &str| matches!(addr, "127.0.0.1" | "0.0.0.0");
    if parsed.origin.address_type != "IP4" || !local_or_placeholder(&parsed.origin.unicast_address) {
        return Err(anyhow!("invalid loopback SDP origin"));
    }
    let sections = std::iter::once((&parsed.connection_information, &parsed.attributes)).chain(
        parsed.media_descriptions.iter().map(|m| (&m.connection_information, &m.attributes)),
    );
    for (connection, attributes) in sections {
        if let Some(c) = connection {
            if c.address_type != "IP4"
                || !c.address.as_ref().is_some_and(|a| local_or_placeholder(&a.address))
            {
                return Err(anyhow!("invalid loopback SDP connection"));
            }
        }
        for attr in attributes {
            let value = attr.value.as_deref().unwrap_or_default();
            let valid = match attr.key.as_str() {
                "candidate" => loopback_candidate(value),
                "remote-candidates" => false,
                "rtcp" => match value.split_whitespace().collect::<Vec<_>>().as_slice() {
                    [port] => port.parse::<u16>().is_ok(),
                    [port, "IN", "IP4", addr] => {
                        port.parse::<u16>().is_ok() && local_or_placeholder(addr)
                    }
                    _ => false,
                },
                _ => true,
            };
            if !valid {
                return Err(anyhow!("invalid loopback SDP target"));
            }
        }
    }
    Ok(())
}

const MAX_MEDIA_SESSIONS: usize = 8;

pub struct MediaHost {
    ice_mode: IceMode,
    events_tx: mpsc::UnboundedSender<HostEvent>,
    failure_tx: mpsc::UnboundedSender<MediaFailure>,
    capture_reaper: Arc<crate::mac_capture::CaptureReaper>,
    #[cfg(test)]
    h264_first_frame_budget_override: Option<Duration>,
    sessions: HashMap<String, ActiveSession>,
}

pub enum MediaFailure {
    Session {
        session: Arc<AtomicBool>,
        reason: &'static str,
    },
    LeaseUserStopped {
        lease: String,
    },
}

#[cfg(test)]
impl MediaFailure {
    fn reason(&self) -> &'static str {
        match self {
            Self::Session { reason, .. } => reason,
            Self::LeaseUserStopped { .. } => "capture-user-stopped",
        }
    }
}

fn fail_session(
    sender: &mpsc::UnboundedSender<MediaFailure>,
    session: &Arc<AtomicBool>,
    reason: &'static str,
) {
    if !session.swap(true, Ordering::SeqCst) {
        let _ = sender.send(MediaFailure::Session {
            session: Arc::clone(session),
            reason,
        });
    }
}

fn notify_lease_user_stopped(
    sender: &mpsc::WeakUnboundedSender<MediaFailure>,
    lease: String,
) {
    if let Some(tx) = sender.upgrade() {
        let _ = tx.send(MediaFailure::LeaseUserStopped { lease });
    }
}

impl MediaHost {
    pub fn new(
        events_tx: mpsc::UnboundedSender<HostEvent>,
        failure_tx: mpsc::UnboundedSender<MediaFailure>,
    ) -> Self {
        Self {
            ice_mode: IceMode::current(),
            events_tx,
            failure_tx,
            capture_reaper: Arc::new(crate::mac_capture::CaptureReaper::new(
                crate::mac_capture::CaptureTeardownPolicy::default(),
            )),
            #[cfg(test)]
            h264_first_frame_budget_override: None,
            sessions: HashMap::new(),
        }
    }

    #[cfg(test)]
    fn set_capture_teardown_policy(&mut self, policy: crate::mac_capture::CaptureTeardownPolicy) {
        self.capture_reaper = Arc::new(crate::mac_capture::CaptureReaper::new(policy));
    }

    #[cfg(test)]
    fn set_h264_first_frame_budget_override(&mut self, budget: Option<Duration>) {
        self.h264_first_frame_budget_override = budget;
    }

    pub async fn handle_failure(&mut self, failure: MediaFailure) {
        match failure {
            MediaFailure::Session { session, reason } => {
                let failed_lease = self
                    .sessions
                    .iter()
                    .find(|(_, active)| Arc::ptr_eq(&active.stopped, &session))
                    .map(|(lease, _)| lease.clone());
                if let Some(lease) = failed_lease {
                    self.stop(Some(&lease), reason).await;
                }
            }
            MediaFailure::LeaseUserStopped { lease } => {
                if self.sessions.contains_key(&lease) {
                    self.stop(Some(&lease), "capture-user-stopped").await;
                } else {
                    let _ = self.events_tx.send(HostEvent::Stopped {
                        lease,
                        reason: "capture-user-stopped".to_string(),
                    });
                }
            }
        }
    }

    pub fn startup_preview(&self, id: String, lease: &str, attempt_id: &str) {
        let tx = self.events_tx.clone();
        let Some(session) = self.sessions.get(lease).filter(|s| {
            s.attempt_id.as_deref() == Some(attempt_id)
                && !s.stopped.load(Ordering::SeqCst)
                && !s.viewer_hidden.load(Ordering::Relaxed)
                && !s.background.load(Ordering::Relaxed)
        }) else {
            let _ = tx.send(HostEvent::Reply {
                id,
                ok: true,
                value: Some(Value::Null),
                error: None,
            });
            return;
        };
        let mut preview = session.previews.subscribe();
        let input = session.h264_stdin.clone();
        let stopped = session.stopped.clone();
        let hidden = session.viewer_hidden.clone();
        let background = session.background.clone();
        tokio::spawn(async move {
            let result = tokio::time::timeout(Duration::from_millis(160), async {
                send_h264_child_cmd(&input, b"j").await;
                preview.recv().await
            })
            .await;
            let value = match result {
                Ok(Ok(jpeg))
                    if !stopped.load(Ordering::SeqCst)
                        && !hidden.load(Ordering::Relaxed)
                        && !background.load(Ordering::Relaxed) =>
                {
                    Value::String(base64::engine::general_purpose::STANDARD.encode(jpeg))
                }
                _ => Value::Null,
            };
            let _ = tx.send(HostEvent::Reply {
                id,
                ok: true,
                value: Some(value),
                error: None,
            });
        });
    }

    pub async fn video_stats(&self, lease: &str) -> Value {
        let Some(session) = self.sessions.get(lease) else {
            return Value::Null;
        };
        if session.stopped.load(Ordering::SeqCst)
            || session.pc.connection_state() != RTCPeerConnectionState::Connected
        {
            return Value::Null;
        }
        let settings = session.settings.lock().await;
        json!({
            "stream": session.stream_id.to_string(),
            "pid": std::process::id(),
            "hd60": settings.quality == "hd" && settings.fps == 60
                && !session.viewer_hidden.load(Ordering::Relaxed)
                && !session.background.load(Ordering::Relaxed),
            "directUhdFrames": session.writes.direct_uhd.load(Ordering::Relaxed),
            "otherFrames": session.writes.other.load(Ordering::Relaxed),
            "audioPackets": session.audio_packets_sent.load(Ordering::Relaxed),
            "twcc": session.transport.stats(),
        })
    }

    pub async fn stop(&mut self, lease: Option<&str>, reason: &str) {
        if let Some(target) = lease {
            if let Some(session) = self.sessions.remove(target) {
                let ended_lease = session.lease.clone();
                session.shutdown().await;
                let _ = self.events_tx.send(HostEvent::Stopped {
                    lease: ended_lease,
                    reason: reason.to_string(),
                });
            }
            return;
        }
        let drained: Vec<ActiveSession> = self.sessions.drain().map(|(_, s)| s).collect();
        for session in &drained {
            session.stopped.store(true, Ordering::SeqCst);
            session.h264_stop.notify_waiters();
            #[cfg(target_os = "windows")]
            session.stop_capture.notify_one();
        }
        let mut set = tokio::task::JoinSet::new();
        for session in drained {
            set.spawn(async move {
                let ended_lease = session.lease.clone();
                session.shutdown().await;
                ended_lease
            });
        }
        while let Some(joined) = set.join_next().await {
            if let Ok(ended_lease) = joined {
                let _ = self.events_tx.send(HostEvent::Stopped {
                    lease: ended_lease,
                    reason: reason.to_string(),
                });
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn handle_offer(
        &mut self,
        lease: String,
        attempt_id: Option<String>,
        sdp: String,
        ice_servers: Vec<IceServerConfig>,
        relay_only: bool,
        settings: VideoSettings,
        cursor_overlay: bool,
        background: bool,
        video_source: Option<VideoSourceConfig>,
    ) -> Result<String> {
        if let Some(previous) = self.sessions.remove(&lease) {
            previous.shutdown().await;
        }
        if self.sessions.len() >= MAX_MEDIA_SESSIONS {
            return Err(anyhow!("DESKTOP_VIDEO_BUSY"));
        }

        let offer = self.ice_mode.offer(sdp, &ice_servers, relay_only)?;
        let offered_opus = source_provides_audio(&video_source, &settings)
            .then(|| offered_opus_codec(&offer))
            .flatten();
        let mut media_engine = MediaEngine::default();
        if let Some(codec) = offered_opus.as_ref() {
            register_offered_opus(&mut media_engine, codec.payload_type, &codec.fmtp)?;
        }
        media_engine
            .register_default_codecs()
            .context("register default codecs")?;
        #[cfg(target_os = "windows")]
        let high_h264_fmtp = matches!(video_source, Some(VideoSourceConfig::WindowsDisplay { .. }))
            .then(crate::windows_nvenc::is_available)
            .filter(|&ready| ready)
            .and_then(|_| preferred_h264_high_fmtp(&offer));
        #[cfg(target_os = "macos")]
        let high_h264_fmtp = matches!(video_source, Some(VideoSourceConfig::H264Command { .. }))
            .then(|| preferred_h264_high_fmtp(&offer))
            .flatten();
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        let high_h264_fmtp: Option<&'static str> = None;
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        if high_h264_fmtp == Some(H264_CONSTRAINED_HIGH_FMTP) {
            register_constrained_high_h264(&mut media_engine)?;
        }

        let native_capture = matches!(
            video_source,
            Some(VideoSourceConfig::WindowsDisplay { .. } | VideoSourceConfig::H264Command { .. })
        );
        let pointer_channel = native_capture
            || matches!(video_source, Some(VideoSourceConfig::Synthetic { .. }));
        if !relay_only && pointer_channel {
            register_video_playout(&mut media_engine)?;
        }
        let mut registry = Registry::new();
        let transport = crate::video_feedback::VideoFeedback::default();
        if pointer_channel {
            registry.add(Box::new(transport.clone()));
        }
        registry = register_default_interceptors(registry, &mut media_engine)
            .context("register default interceptors")?;

        let offered_fec = native_capture.then(|| crate::video_fec::Payloads::from_sdp(&offer)).flatten();
        if offered_fec.is_some() {
            crate::video_fec::Payloads::register(&mut media_engine)
                .context("register video redundancy")?;
        }
        let flight = crate::video_flight::VideoFlight::new(transport.clone());
        if native_capture {
            registry.add(Box::new(flight.clone()));
        }

        let api = APIBuilder::new()
            .with_media_engine(media_engine)
            .with_interceptor_registry(registry)
            .with_setting_engine(self.ice_mode.settings())
            .build();

        let rtc_ice_servers: Vec<RTCIceServer> = ice_servers
            .into_iter()
            .map(|srv| RTCIceServer {
                urls: srv.urls.into_vec(),
                username: srv.username.unwrap_or_default(),
                credential: srv.credential.unwrap_or_default(),
                ..Default::default()
            })
            .collect();

        let config = RTCConfiguration {
            ice_servers: rtc_ice_servers,
            ice_transport_policy: if relay_only {
                RTCIceTransportPolicy::Relay
            } else {
                RTCIceTransportPolicy::All
            },
            bundle_policy: RTCBundlePolicy::MaxBundle,
            ..Default::default()
        };

        let pc = Arc::new(
            api.new_peer_connection(config)
                .await
                .context("create peer connection")?,
        );

        let video_track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_H264.to_owned(),
                clock_rate: 90_000,
                sdp_fmtp_line: high_h264_fmtp.unwrap_or(H264_BASELINE_FMTP).to_owned(),
                ..Default::default()
            },
            "cindy-desktop-video".to_owned(),
            "cindy-desktop-stream".to_owned(),
        ));

        let rtp_sender = pc
            .add_track(Arc::clone(&video_track) as Arc<dyn TrackLocal + Send + Sync>)
            .await
            .context("add H.264 video track")?;

        let audio_packets_sent = Arc::new(AtomicU64::new(0));
        let audio_track = if let Some(codec) = offered_opus.as_ref() {
            Some(Arc::new(ForcedOpusTrack::new(
                codec.payload_type,
                codec.fmtp.clone(),
            )))
        } else {
            None
        };
        if let Some(codec) = offered_opus.as_ref() {
            let audio_section_count = offer
                .unmarshal()
                .context("parse audio sections")?
                .media_descriptions
                .iter()
                .filter(|media| media.media_name.media == "audio")
                .count();
            for index in 0..audio_section_count {
                let placeholder = Arc::new(TrackLocalStaticSample::new(
                    RTCRtpCodecCapability {
                        mime_type: MIME_TYPE_OPUS.to_owned(),
                        clock_rate: crate::audio_encoder::AUDIO_SAMPLE_RATE,
                        channels: crate::audio_encoder::AUDIO_CHANNELS as u16,
                        sdp_fmtp_line: codec.fmtp.clone(),
                        ..Default::default()
                    },
                    format!("cindy-desktop-audio-placeholder-{index}"),
                    "cindy-desktop-stream".to_owned(),
                ));
                pc.add_track(placeholder as Arc<dyn TrackLocal + Send + Sync>)
                    .await
                    .context("add Opus audio placeholder")?;
            }
        }
        let mut audio_sender = None;

        let stopped = Arc::new(AtomicBool::new(false));
        #[cfg(target_os = "windows")]
        let stop_capture = Arc::new(tokio::sync::Notify::new());
        #[cfg(target_os = "windows")]
        let timer_period = WindowsTimerPeriod::enable();
        let viewer_hidden = Arc::new(AtomicBool::new(false));
        let bg_flag = Arc::new(AtomicBool::new(background));
        let keyframe_needed = Arc::new(AtomicBool::new(true));
        let local_candidates = Arc::new(Mutex::new(Vec::<IceCandidateWire>::new()));
        let seen_remote_candidates = Arc::new(Mutex::new(HashSet::<String>::new()));
        let gathering_complete = Arc::new(AtomicBool::new(false));
        let latest_cursor = Arc::new(Mutex::new(None::<Value>));
        let h264_stdin = Arc::new(Mutex::new(None::<ChildStdin>));
        let h264_stop = Arc::new(tokio::sync::Notify::new());
        let h264_capture_task = Arc::new(Mutex::new(None::<JoinHandle<()>>));
        let data_channel = Arc::new(Mutex::new(None::<Arc<RTCDataChannel>>));
        let pending_channel_requests = Arc::new(AtomicUsize::new(0));
        let encoder = Arc::new(Mutex::new(H264Encoder::new(
            settings.target_bitrate_bps(background),
            settings.effective_fps(background),
        )));
        let sender_ssrc = rtp_sender
            .get_parameters()
            .await
            .encodings
            .first()
            .map(|encoding| encoding.ssrc);
        let mut playout_policy = sender_ssrc.map(PlayoutDelayPolicy::new);
        let playout_max_delay = playout_policy
            .as_ref()
            .map(|policy| policy.max_delay())
            .unwrap_or_else(|| Arc::new(AtomicU16::new(0)));
        let mut feedback = if let Some(source) = video_source.as_ref().filter(|_| native_capture) {
            sender_ssrc.and_then(|ssrc| {
                crate::video_bitrate::VideoBitrate::for_source(
                    source,
                    &settings,
                    ssrc,
                    flight.clone(),
                    std::time::Instant::now(),
                )
            })
        } else {
            None
        };
        let target_bitrate = feedback.as_ref().map(|control| control.target());
        if let Some(target) = &target_bitrate {
            transport.enable_pacing(target.clone());
        }
        let shared_settings = Arc::new(Mutex::new(settings.clone()));
        let mut order = crate::input_order::InputOrder::default();
        if let Some(rate) = target_bitrate
            .as_ref()
            .filter(|_| settings.quality == "auto")
        {
            order.track_auto_rate(rate.clone(), settings.target_bitrate_bps(false));
        }
        let input_order = Arc::new(Mutex::new(order));
        let disconnect_task: Arc<Mutex<Option<JoinHandle<()>>>> = Arc::new(Mutex::new(None));
        let path_changed = Arc::new(AtomicBool::new(false));
        let tasks: Arc<Mutex<Vec<JoinHandle<()>>>> = Arc::new(Mutex::new(Vec::new()));

        {
            let transport = transport.clone();
            let confirmed = flight.clone();
            let feedback_bg = Arc::clone(&bg_flag);
            let feedback_hidden = Arc::clone(&viewer_hidden);
            let path_changed = path_changed.clone();
            let encoder_ref = Arc::clone(&encoder);
            let h264_stdin_ref = Arc::clone(&h264_stdin);
            let keyframe_ref = Arc::clone(&keyframe_needed);
            let stopped_ref = Arc::clone(&stopped);
            let events_tx = self.events_tx.clone();
            let lease_ref = lease.clone();
            tasks.lock().await.push(tokio::spawn(async move {
                let mut keyframe_gate = RtcpKeyframeGate::default();
                let mut read_fut = std::pin::pin!(rtp_sender.read_rtcp());
                let mut trailing_sleep = std::pin::pin!(tokio::time::sleep(Duration::ZERO));
                let mut armed_deadline: Option<std::time::Instant> = None;
                while !stopped_ref.load(Ordering::SeqCst) {
                    let desired_deadline = keyframe_gate.pending_deadline();
                    if desired_deadline != armed_deadline {
                        if let Some(deadline) = desired_deadline {
                            trailing_sleep
                                .as_mut()
                                .reset(tokio::time::Instant::from_std(deadline));
                        }
                        armed_deadline = desired_deadline;
                    }
                    tokio::select! {
                        biased;
                        res = &mut read_fut => {
                            match res {
                                Ok((packets, _)) => {
                                    read_fut.set(rtp_sender.read_rtcp());
                                    if path_changed.swap(false, Ordering::AcqRel) {
                                        transport.reset_path();
                                        if let Some(control) = &mut feedback {
                                            control.reset_path(std::time::Instant::now());
                                        }
                                        if let Some(policy) = &mut playout_policy {
                                            policy.last_report = None;
                                            policy.clean_streak = 0;
                                        }
                                    }
                                    let mut needs_idr = false;
                                    for pkt in packets {
                                        let now = std::time::Instant::now();
                                        let suspended = feedback_bg.load(Ordering::Relaxed)
                                            || feedback_hidden.load(Ordering::Relaxed);
                                        if let Some(report) = pkt.as_any().downcast_ref::<TransportLayerCc>() {
                                            let rate = transport.observe(report, now, &confirmed, suspended);
                                            if let (Some(control), Some(bps)) = (&mut feedback, rate) {
                                                control.on_queue_growth(bps, now);
                                            }
                                        }
                                        if let Some(control) = &mut feedback {
                                            control.observe(pkt.as_ref(), now, suspended);
                                        }
                                        if let (Some(policy), Some(rr)) = (
                                            &mut playout_policy,
                                            pkt.as_any().downcast_ref::<ReceiverReport>(),
                                        ) {
                                            if let Some(report) =
                                                rr.reports.iter().find(|r| r.ssrc == policy.ssrc)
                                            {
                                                policy.observe(
                                                    report,
                                                    reception_rtt_ms(report, SystemTime::now()),
                                                    suspended,
                                                );
                                            }
                                        }
                                        if pkt
                                            .as_any()
                                            .downcast_ref::<PictureLossIndication>()
                                            .is_some()
                                            || pkt.as_any().downcast_ref::<FullIntraRequest>().is_some()
                                        {
                                            needs_idr = true;
                                        }
                                    }
                                    if feedback_hidden.load(Ordering::Relaxed) {
                                        keyframe_gate.clear_pending();
                                    } else if needs_idr
                                        && !stopped_ref.load(Ordering::SeqCst)
                                        && keyframe_gate.allow(std::time::Instant::now())
                                    {
                                        emit_rtcp_keyframe(
                                            &encoder_ref,
                                            &keyframe_ref,
                                            &h264_stdin_ref,
                                            &events_tx,
                                            &lease_ref,
                                        )
                                        .await;
                                    }
                                }
                                Err(_) => break,
                            }
                        }
                        _ = &mut trailing_sleep, if armed_deadline.is_some() => {
                            let fired_deadline = armed_deadline.take();
                            if stopped_ref.load(Ordering::SeqCst) {
                                break;
                            }
                            if feedback_hidden.load(Ordering::Relaxed) {
                                keyframe_gate.clear_pending();
                                continue;
                            }
                            let now = fired_deadline.map_or_else(
                                std::time::Instant::now,
                                |deadline| std::time::Instant::now().max(deadline),
                            );
                            if keyframe_gate.take_due(now) {
                                emit_rtcp_keyframe(
                                    &encoder_ref,
                                    &keyframe_ref,
                                    &h264_stdin_ref,
                                    &events_tx,
                                    &lease_ref,
                                )
                                .await;
                            }
                        }
                    }
                }
            }));
        }

        {
            let local_candidates_ref = Arc::clone(&local_candidates);
            let stopped_ref = Arc::clone(&stopped);
            let gathering_complete_ref = Arc::clone(&gathering_complete);
            pc.on_ice_candidate(Box::new(move |cand| {
                let local_candidates_ref = Arc::clone(&local_candidates_ref);
                let stopped_ref = Arc::clone(&stopped_ref);
                let gathering_complete_ref = Arc::clone(&gathering_complete_ref);
                Box::pin(async move {
                    if stopped_ref.load(Ordering::SeqCst) {
                        return;
                    }
                    let Some(candidate) = cand else {
                        gathering_complete_ref.store(true, Ordering::SeqCst);
                        return;
                    };
                    let Ok(init) = candidate.to_json() else {
                        return;
                    };
                    if init.candidate.is_empty() || is_link_local_host_candidate(&init.candidate) {
                        return;
                    }
                    let mut list = local_candidates_ref.lock().await;
                    if list.len() >= MAX_CANDIDATES {
                        return;
                    }
                    list.push(IceCandidateWire {
                        candidate: init.candidate,
                        sdp_mid: init.sdp_mid,
                        sdp_m_line_index: init.sdp_mline_index,
                        username_fragment: init.username_fragment,
                    });
                })
            }));
        }

        {
            let gathering_complete_ref = Arc::clone(&gathering_complete);
            pc.on_ice_gathering_state_change(Box::new(move |state| {
                let gathering_complete_ref = Arc::clone(&gathering_complete_ref);
                Box::pin(async move {
                    if state == RTCIceGathererState::Complete {
                        gathering_complete_ref.store(true, Ordering::SeqCst);
                    }
                })
            }));
        }

        {
            let events_tx = self.events_tx.clone();
            let failure_tx = self.failure_tx.clone();
            let lease_ref = lease.clone();
            let stopped_ref = Arc::clone(&stopped);
            let pc_weak = Arc::downgrade(&pc);
            let encoder_ref = Arc::clone(&encoder);
            let keyframe_ref = Arc::clone(&keyframe_needed);
            let h264_stdin_ref = Arc::clone(&h264_stdin);
            let disconnect_task = Arc::clone(&disconnect_task);
            pc.on_peer_connection_state_change(Box::new(move |state| {
                let events_tx = events_tx.clone();
                let failure_tx = failure_tx.clone();
                let lease_ref = lease_ref.clone();
                let stopped_ref = Arc::clone(&stopped_ref);
                let pc_weak = pc_weak.clone();
                let encoder_ref = Arc::clone(&encoder_ref);
                let keyframe_ref = Arc::clone(&keyframe_ref);
                let h264_stdin_ref = Arc::clone(&h264_stdin_ref);
                let disconnect_task = Arc::clone(&disconnect_task);
                let path_changed = path_changed.clone();
                Box::pin(async move {
                    if stopped_ref.load(Ordering::SeqCst) {
                        return;
                    }
                    let label = match state {
                        RTCPeerConnectionState::Connecting => "connecting",
                        RTCPeerConnectionState::Connected => "connected",
                        RTCPeerConnectionState::Disconnected => "disconnected",
                        RTCPeerConnectionState::Failed => "failed",
                        RTCPeerConnectionState::Closed => "closed",
                        _ => "new",
                    };
                    let _ = events_tx.send(HostEvent::ConnectionState {
                        lease: lease_ref.clone(),
                        state: label.to_string(),
                    });

                    if state == RTCPeerConnectionState::Connected {
                        if let Some(handle) = disconnect_task.lock().await.take() {
                            path_changed.store(true, Ordering::Release);
                            handle.abort();
                        }
                        request_video_keyframe(&encoder_ref, &keyframe_ref).await;
                        send_h264_child_cmd(&h264_stdin_ref, b"k").await;
                        let _ = events_tx.send(HostEvent::KeyframeNeeded {
                            lease: lease_ref.clone(),
                        });
                    } else if state == RTCPeerConnectionState::Disconnected {
                        let mut guard = disconnect_task.lock().await;
                        if guard.is_none() {
                            let failure_tx_inner = failure_tx.clone();
                            let stopped_inner = Arc::clone(&stopped_ref);
                            let pc_weak_inner = pc_weak.clone();
                            *guard = Some(tokio::spawn(async move {
                                tokio::time::sleep(Duration::from_millis(DISCONNECTED_GRACE_MS))
                                    .await;
                                if stopped_inner.load(Ordering::SeqCst) {
                                    return;
                                }
                                if let Some(pc_ref) = pc_weak_inner.upgrade() {
                                    if pc_ref.connection_state()
                                        == RTCPeerConnectionState::Disconnected
                                    {
                                        fail_session(&failure_tx_inner, &stopped_inner, "disconnected-timeout");
                                    }
                                }
                            }));
                        }
                    } else if matches!(
                        state,
                        RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
                    ) {
                        if let Some(handle) = disconnect_task.lock().await.take() {
                            handle.abort();
                        }
                        fail_session(&failure_tx, &stopped_ref, label);
                    }
                })
            }));
        }

        {
            let events_tx = self.events_tx.clone();
            let lease_ref = lease.clone();
            let stopped_ref = Arc::clone(&stopped);
            let data_channel_slot = Arc::clone(&data_channel);
            let pending_reqs = Arc::clone(&pending_channel_requests);
            let latest_cursor_ref = Arc::clone(&latest_cursor);
            let encoder_ref = Arc::clone(&encoder);
            let keyframe_ref = Arc::clone(&keyframe_needed);
            let h264_stdin_ref = Arc::clone(&h264_stdin);
            let tasks_dc = Arc::clone(&tasks);
            let order = Arc::clone(&input_order);
            pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
                let events_tx = events_tx.clone();
                let lease_ref = lease_ref.clone();
                let stopped_ref = Arc::clone(&stopped_ref);
                let data_channel_slot = Arc::clone(&data_channel_slot);
                let pending_reqs = Arc::clone(&pending_reqs);
                let latest_cursor_ref = Arc::clone(&latest_cursor_ref);
                let encoder_ref = Arc::clone(&encoder_ref);
                let keyframe_ref = Arc::clone(&keyframe_ref);
                let h264_stdin_ref = Arc::clone(&h264_stdin_ref);
                let tasks_dc = Arc::clone(&tasks_dc);
                let order = Arc::clone(&order);
                Box::pin(async move {
                    if pointer_channel
                        && dc.label() == "input-move-v1"
                        && !stopped_ref.load(Ordering::SeqCst)
                    {
                        crate::input_order::InputOrder::attach(
                            order,
                            dc,
                            stopped_ref,
                            lease_ref,
                            events_tx,
                        )
                        .await;
                        return;
                    }
                    if dc.label() != "input-v1" || stopped_ref.load(Ordering::SeqCst) {
                        let _ = dc.close().await;
                        return;
                    }
                    if let Some(prev_dc) = data_channel_slot.lock().await.replace(Arc::clone(&dc)) {
                        let _ = prev_dc.close().await;
                    }
                    let challenge_slot: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));

                    {
                        let dc_open = Arc::clone(&dc);
                        let challenge_open = Arc::clone(&challenge_slot);
                        let stopped_open = Arc::clone(&stopped_ref);
                        let cursor_open = Arc::clone(&latest_cursor_ref);
                        let events_open = events_tx.clone();
                        let lease_open = lease_ref.clone();
                        let tasks_open = Arc::clone(&tasks_dc);
                        dc.on_open(Box::new(move || {
                            let dc_open = Arc::clone(&dc_open);
                            let challenge_open = Arc::clone(&challenge_open);
                            let stopped_open = Arc::clone(&stopped_open);
                            let cursor_open = Arc::clone(&cursor_open);
                            let encoder_open = Arc::clone(&encoder_ref);
                            let keyframe_open = Arc::clone(&keyframe_ref);
                            let h264_stdin_open = Arc::clone(&h264_stdin_ref);
                            let events_open = events_open.clone();
                            let lease_open = lease_open.clone();
                            let tasks_open = Arc::clone(&tasks_open);
                            Box::pin(async move {
                                request_video_keyframe(&encoder_open, &keyframe_open).await;
                                send_h264_child_cmd(&h264_stdin_open, b"k").await;
                                let _ = events_open.send(HostEvent::KeyframeNeeded {
                                    lease: lease_open,
                                });

                                let dc_ping = Arc::clone(&dc_open);
                                let challenge_ping = Arc::clone(&challenge_open);
                                let stopped_ping = Arc::clone(&stopped_open);
                                let ping_handle = tokio::spawn(async move {
                                    let mut ticker = tokio::time::interval(Duration::from_millis(
                                        VIEW_PING_INTERVAL_MS,
                                    ));
                                    ticker.tick().await;
                                    while !stopped_ping.load(Ordering::SeqCst) {
                                        ticker.tick().await;
                                        if stopped_ping.load(Ordering::SeqCst) {
                                            break;
                                        }
                                        let mut guard = challenge_ping.lock().await;
                                        if guard.is_empty() {
                                            let next = Uuid::new_v4().to_string();
                                            let payload = json!({
                                                "type": "viewPing",
                                                "challenge": next,
                                            })
                                            .to_string();
                                            if dc_ping.send_text(payload).await.is_ok() {
                                                *guard = next;
                                            } else {
                                                break;
                                            }
                                        }
                                    }
                                });
                                tasks_open.lock().await.push(ping_handle);

                                if cursor_overlay {
                                    let dc_cursor = Arc::clone(&dc_open);
                                    let stopped_cursor = Arc::clone(&stopped_open);
                                    let cursor_handle = tokio::spawn(async move {
                                        let mut last_sent = None;
                                        let mut ticker = tokio::time::interval(
                                            Duration::from_millis(if native_capture {
                                                16
                                            } else {
                                                CURSOR_PUSH_INTERVAL_MS
                                            }),
                                        );
                                        ticker.set_missed_tick_behavior(
                                            tokio::time::MissedTickBehavior::Skip,
                                        );
                                        while !stopped_cursor.load(Ordering::SeqCst) {
                                            ticker.tick().await;
                                            if stopped_cursor.load(Ordering::SeqCst) {
                                                break;
                                            }
                                            let cursor_val = {
                                                let current = cursor_open.lock().await;
                                                if *current == last_sent {
                                                    continue;
                                                }
                                                let Some(cursor) = current.as_ref() else {
                                                    continue;
                                                };
                                                cursor.clone()
                                            };
                                            if native_capture
                                                && dc_cursor.buffered_amount().await >= 16_384
                                            {
                                                continue;
                                            }
                                            let serialized = json!({
                                                "type": "cursor",
                                                "cursor": cursor_val,
                                            })
                                            .to_string();
                                            if dc_cursor.send_text(serialized).await.is_err() {
                                                break;
                                            }
                                            last_sent = Some(cursor_val);
                                        }
                                    });
                                    tasks_open.lock().await.push(cursor_handle);
                                }
                            })
                        }));
                    }

                    {
                        let dc_msg = Arc::clone(&dc);
                        let challenge_msg = Arc::clone(&challenge_slot);
                        let stopped_msg = Arc::clone(&stopped_ref);
                        let events_msg = events_tx.clone();
                        let lease_msg = lease_ref.clone();
                        let pending_msg = Arc::clone(&pending_reqs);
                        dc.on_message(Box::new(move |msg: DataChannelMessage| {
                            let dc_msg = Arc::clone(&dc_msg);
                            let challenge_msg = Arc::clone(&challenge_msg);
                            let stopped_msg = Arc::clone(&stopped_msg);
                            let events_msg = events_msg.clone();
                            let lease_msg = lease_msg.clone();
                            let pending_msg = Arc::clone(&pending_msg);
                            let order = Arc::clone(&order);
                            Box::pin(async move {
                                if stopped_msg.load(Ordering::SeqCst) || !msg.is_string {
                                    return;
                                }
                                let Ok(text) = std::str::from_utf8(&msg.data) else {
                                    return;
                                };

                                {
                                    let mut guard = challenge_msg.lock().await;
                                    if !guard.is_empty() && text == guard.as_str() {
                                        guard.clear();
                                        let _ = events_msg.send(HostEvent::ViewHeartbeat {
                                            lease: lease_msg,
                                        });
                                        return;
                                    }
                                }

                                if text.len() > MAX_DATACHANNEL_MESSAGE_BYTES {
                                    let _ = dc_msg.close().await;
                                    return;
                                }

                                let Ok(parsed) = serde_json::from_str::<Value>(text) else {
                                    let _ = dc_msg.close().await;
                                    return;
                                };

                                if parsed.get("type").and_then(Value::as_str) == Some("request") {
                                    if let Some(req_id) =
                                        parsed.get("id").and_then(Value::as_str)
                                    {
                                        if is_valid_channel_request_id(req_id) {
                                            let prev = pending_msg.fetch_add(1, Ordering::SeqCst);
                                            if prev >= MAX_CONCURRENT_CHANNEL_REQUESTS {
                                                pending_msg.fetch_sub(1, Ordering::SeqCst);
                                                let busy = json!({
                                                    "type": "reply",
                                                    "id": req_id,
                                                    "ok": false,
                                                    "error": "DESKTOP_CHANNEL_BUSY",
                                                })
                                                .to_string();
                                                let _ = dc_msg.send_text(busy).await;
                                                return;
                                            }
                                            let request_body = parsed
                                                .get("request")
                                                .cloned()
                                                .unwrap_or(Value::Null);
                                            let _ = events_msg.send(HostEvent::ChannelRequest {
                                                lease: lease_msg,
                                                id: req_id.to_string(),
                                                request: request_body,
                                            });
                                            return;
                                        }
                                    }
                                }

                                let Some(sequence) = parsed.get("sequence").and_then(Value::as_i64)
                                else {
                                    return;
                                };
                                let Some(events_arr) =
                                    parsed.get("events").and_then(Value::as_array)
                                else {
                                    return;
                                };
                                if events_arr.len() > MAX_INPUT_EVENTS_PER_BATCH {
                                    let _ = dc_msg.close().await;
                                    return;
                                }
                                let mut order = order.lock().await;
                                let _ = events_msg.send(HostEvent::Input {
                                    lease: lease_msg,
                                    sequence,
                                    events: events_arr.clone(),
                                });
                                if let Some(event) =
                                    order.reliable(sequence, events_arr, std::time::Instant::now())
                                {
                                    let _ = events_msg.send(event);
                                }
                            })
                        }));
                    }
                })
            }));
        }

        let answer_result: Result<String> = async {
            pc.set_remote_description(offer)
                .await
                .context("set remote description")?;
            let audio_transceivers = pc
                .get_transceivers()
                .await
                .into_iter()
                .filter(|transceiver| transceiver.kind() == RTPCodecType::Audio)
                .collect::<Vec<_>>();
            if let Some(audio_track) = audio_track.as_ref() {
                let selected_mid = offered_opus
                    .as_ref()
                    .and_then(|codec| codec.mid.as_deref())
                    .ok_or_else(|| anyhow!("usable Opus audio section is missing a MID"))?;
                let selected_codec = offered_opus
                    .as_ref()
                    .map(|codec| RTCRtpCodecParameters {
                        capability: RTCRtpCodecCapability {
                            mime_type: MIME_TYPE_OPUS.to_owned(),
                            clock_rate: crate::audio_encoder::AUDIO_SAMPLE_RATE,
                            channels: crate::audio_encoder::AUDIO_CHANNELS as u16,
                            sdp_fmtp_line: codec.fmtp.clone(),
                            ..Default::default()
                        },
                        payload_type: codec.payload_type,
                        ..Default::default()
                    })
                    .ok_or_else(|| anyhow!("selected Opus codec is missing"))?;
                let mut selected_sender = None;
                for transceiver in audio_transceivers {
                    if transceiver.mid().as_deref() == Some(selected_mid) {
                        transceiver
                            .set_codec_preferences(vec![selected_codec.clone()])
                            .await
                            .context("constrain Opus codec to selected MID")?;
                        let sender = transceiver.sender().await;
                        sender
                            .replace_track(Some(
                                Arc::clone(audio_track) as Arc<dyn TrackLocal + Send + Sync>
                            ))
                            .await
                            .context("bind Opus audio track to selected MID")?;
                        transceiver
                            .set_direction(RTCRtpTransceiverDirection::Sendonly)
                            .await;
                        selected_sender = Some(sender);
                    } else {
                        let sender = transceiver.sender().await;
                        if sender.track().await.is_some() {
                            sender
                                .replace_track(None)
                                .await
                                .context("clear unselected Opus audio placeholder")?;
                        }
                        transceiver
                            .set_direction(RTCRtpTransceiverDirection::Inactive)
                            .await;
                    }
                }
                audio_sender = Some(
                    selected_sender.ok_or_else(|| {
                        anyhow!("selected Opus audio MID has no matching transceiver")
                    })?,
                );
            } else {
                for transceiver in audio_transceivers {
                    transceiver
                        .set_direction(RTCRtpTransceiverDirection::Inactive)
                        .await;
                }
            }
            if let Some(sender) = audio_sender.as_ref() {
                let sender = Arc::clone(sender);
                let stopped_ref = Arc::clone(&stopped);
                tasks.lock().await.push(tokio::spawn(async move {
                    while !stopped_ref.load(Ordering::SeqCst) {
                        if sender.read_rtcp().await.is_err() {
                            break;
                        }
                    }
                }));
            }
            let answer = pc
                .create_answer(None)
                .await
                .context("create WebRTC answer")?;
            if let Some(types) = offered_fec {
                if crate::video_fec::Payloads::from_sdp(&answer) == Some(types) {
                    transport.enable_fec(types);
                }
            }
            let mut gather_complete = pc.gathering_complete_promise().await;
            pc.set_local_description(answer)
                .await
                .context("set local description")?;

            if attempt_id.is_none() {
                let _ = tokio::time::timeout(
                    Duration::from_millis(LEGACY_GATHER_MS),
                    gather_complete.recv(),
                )
                .await;
                gathering_complete.store(true, Ordering::SeqCst);
            }

            let answer_sdp = pc
                .local_description()
                .await
                .ok_or_else(|| anyhow!("missing local description"))?
                .sdp;
            Ok(answer_sdp)
        }
        .await;

        let answer_sdp = match answer_result {
            Ok(sdp) => sdp,
            Err(err) => {
                stopped.store(true, Ordering::SeqCst);
                let handles: Vec<JoinHandle<()>> = std::mem::take(&mut *tasks.lock().await);
                for h in handles {
                    h.abort();
                }
                let _ = pc.close().await;
                return Err(err);
            }
        };

        let writes = Arc::new(VideoWrites::default());
        let (previews, _) = tokio::sync::broadcast::channel(1);
        if let Some(source) = video_source {
            let written = Arc::clone(&writes);
            let pacing = transport.clone();
            match source {
                VideoSourceConfig::External => {}
                VideoSourceConfig::Synthetic {
                    width,
                    height,
                    fps,
                    audio: _,
                } => {
                    if let Some(audio_track_ref) = audio_track.as_ref() {
                        let audio_track_ref = Arc::clone(audio_track_ref);
                        let stopped_ref = Arc::clone(&stopped);
                        let sent_ref = Arc::clone(&audio_packets_sent);
                        tasks.lock().await.push(tokio::spawn(async move {
                            let Ok(mut framer) = crate::audio_encoder::OpusAudioFramer::new() else {
                                return;
                            };
                            let mut tone =
                                crate::audio_encoder::SyntheticToneGenerator::new(440.0, 0.25);
                            let mut interval = tokio::time::interval(
                                crate::audio_encoder::AUDIO_FRAME_DURATION,
                            );
                            interval
                                .set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                            while !stopped_ref.load(Ordering::SeqCst) {
                                interval.tick().await;
                                if stopped_ref.load(Ordering::SeqCst) {
                                    break;
                                }
                                let frame = tone.next_frame();
                                if let Ok(packets) = framer.push_interleaved_f32(&frame) {
                                    for data in packets {
                                        if audio_track_ref
                                            .write_sample(&Sample {
                                                data,
                                                duration:
                                                    crate::audio_encoder::AUDIO_FRAME_DURATION,
                                                ..Default::default()
                                            })
                                            .await
                                            .is_ok()
                                        {
                                            sent_ref.fetch_add(1, Ordering::Relaxed);
                                        }
                                    }
                                }
                            }
                        }));
                    }
                    let track_ref = Arc::clone(&video_track);
                    let enc_ref = Arc::clone(&encoder);
                    let stopped_ref = Arc::clone(&stopped);
                    let hidden_ref = Arc::clone(&viewer_hidden);
                    let bg_ref = Arc::clone(&bg_flag);
                    let playout_delay_ref = Arc::clone(&playout_max_delay);
                    let effective_fps = fps.clamp(5, 60);
                    tasks.lock().await.push(tokio::spawn(async move {
                        let mut gen = SyntheticFrameGenerator::new(width, height);
                        let mut clock = CaptureClock::default();
                        let mut interval = tokio::time::interval(Duration::from_millis(
                            (1000 / u64::from(effective_fps)).max(16),
                        ));
                        while !stopped_ref.load(Ordering::SeqCst) {
                            interval.tick().await;
                            if stopped_ref.load(Ordering::SeqCst)
                                || hidden_ref.load(Ordering::SeqCst)
                            {
                                continue;
                            }
                            let is_bg = bg_ref.load(Ordering::SeqCst);
                            let frame_dur = Duration::from_millis(if is_bg {
                                66
                            } else {
                                (1000 / u64::from(effective_fps)).max(16)
                            });
                            let rgb = gen.next_rgb().to_vec();
                            let w = gen.width;
                            let h = gen.height;
                            let enc_clone = Arc::clone(&enc_ref);
                            let encoded = tokio::task::spawn_blocking(move || {
                                enc_clone.blocking_lock().encode_rgb(&rgb, w, h)
                            })
                            .await
                            .ok()
                            .and_then(|r| r.ok());
                            let _ = write_captured_frame(
                                &track_ref,
                                &mut clock,
                                encoded,
                                frame_dur,
                                playout_delay_ref.load(Ordering::Relaxed),
                            )
                            .await;
                        }
                    }));
                }
                VideoSourceConfig::H264Command { executable, args } => {
                    let audio_pcm_tx = if let Some(audio_track_ref) = audio_track.as_ref() {
                        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(32);
                        let audio_track_ref = Arc::clone(audio_track_ref);
                        let stopped_ref = Arc::clone(&stopped);
                        let sent_ref = Arc::clone(&audio_packets_sent);
                        tasks.lock().await.push(tokio::spawn(async move {
                            let Ok(mut framer) = crate::audio_encoder::OpusAudioFramer::new() else {
                                return;
                            };
                            const IDLE_SILENCE_THRESHOLD: Duration = Duration::from_millis(60);
                            let mut idle_tick = tokio::time::interval(
                                crate::audio_encoder::AUDIO_FRAME_DURATION,
                            );
                            idle_tick
                                .set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                            let mut last_real_pcm = std::time::Instant::now();
                            let mut in_idle_silence = false;
                            while !stopped_ref.load(Ordering::SeqCst) {
                                tokio::select! {
                                    biased;
                                    maybe_pcm = rx.recv() => {
                                        let Some(pcm) = maybe_pcm else { break; };
                                        last_real_pcm = std::time::Instant::now();
                                        in_idle_silence = false;
                                        if let Ok(packets) = framer.push_f32_le_bytes(&pcm) {
                                            for data in packets {
                                                if audio_track_ref
                                                    .write_sample(&Sample {
                                                        data,
                                                        duration: crate::audio_encoder::AUDIO_FRAME_DURATION,
                                                        ..Default::default()
                                                    })
                                                    .await
                                                    .is_ok()
                                                {
                                                    sent_ref.fetch_add(1, Ordering::Relaxed);
                                                }
                                            }
                                        }
                                    }
                                    _ = idle_tick.tick() => {
                                        if last_real_pcm.elapsed() >= IDLE_SILENCE_THRESHOLD {
                                            if !in_idle_silence {
                                                framer.clear_pending();
                                                in_idle_silence = true;
                                            }
                                            if let Ok(data) = framer.encode_silence_frame() {
                                                if audio_track_ref
                                                    .write_sample(&Sample {
                                                        data,
                                                        duration: crate::audio_encoder::AUDIO_FRAME_DURATION,
                                                        ..Default::default()
                                                    })
                                                    .await
                                                    .is_ok()
                                                {
                                                    sent_ref.fetch_add(1, Ordering::Relaxed);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }));
                        Some(tx)
                    } else {
                        None
                    };
                    let (video_tx, mut video_rx) = mpsc::channel::<(Vec<u8>, Duration, bool)>(8);
                    {
                        let track_ref = Arc::clone(&video_track);
                        let stopped_ref = Arc::clone(&stopped);
                        let stdin_slot = Arc::clone(&h264_stdin);
                        let written_ref = Arc::clone(&written);
                        let playout_delay_ref = Arc::clone(&playout_max_delay);
                        tasks.lock().await.push(tokio::spawn(async move {
                            let mut clock = CaptureClock::default();
                            while !stopped_ref.load(Ordering::SeqCst) {
                                let Some((payload, duration, hardware_uhd)) = video_rx.recv().await
                                else {
                                    break;
                                };
                                let outcome = write_captured_frame(
                                    &track_ref,
                                    &mut clock,
                                    Some(payload),
                                    duration,
                                    playout_delay_ref.load(Ordering::Relaxed),
                                )
                                .await;
                                written_ref.record(&outcome, hardware_uhd);
                                if matches!(outcome, FrameOutcome::WriteFailed) {
                                    send_h264_child_cmd(&stdin_slot, b"k").await;
                                }
                            }
                        }));
                    }
                    let stopped_ref = Arc::clone(&stopped);
                    let h264_stop_ref = Arc::clone(&h264_stop);
                    let preview_tx = previews.clone();
                    let hidden_ref = Arc::clone(&viewer_hidden);
                    let cursor_ref = Arc::clone(&latest_cursor);
                    let stdin_slot = Arc::clone(&h264_stdin);
                    let failure_tx = self.failure_tx.clone();
                    let weak_failure_tx = self.failure_tx.downgrade();
                    let reaper = Arc::clone(&self.capture_reaper);
                    let lease_ref = lease.clone();
                    #[cfg(test)]
                    let first_frame_budget_override = self.h264_first_frame_budget_override;
                    let background = Arc::clone(&bg_flag);
                    let mut args = args;
                    if audio_track.is_none() {
                        args.retain(|arg| arg != "--audio");
                    }
                    #[cfg(target_os = "macos")]
                    crate::mac_capture::apply_h264_profile(
                        &mut args,
                        mac_h264_profile_for_fmtp(high_h264_fmtp),
                    );
                    let source_key =
                        crate::mac_capture::capture_source_key(&executable, &args, &lease_ref);
                    *h264_capture_task.lock().await = Some(tokio::spawn(async move {
                        let mut failure_reason = "capture-helper-exited";
                        for retry in [false, true] {
                            if stopped_ref.load(Ordering::SeqCst) {
                                return;
                            }
                            if retry {
                                crate::mac_capture::clear_unlock_delay(&mut args);
                            }
                            #[cfg(test)]
                            let mut startup = match first_frame_budget_override {
                                Some(budget) => crate::mac_capture::FirstFrameTimeout::with_budget(
                                    budget,
                                    std::time::Instant::now(),
                                ),
                                None => crate::mac_capture::FirstFrameTimeout::new(
                                    &args,
                                    retry,
                                    std::time::Instant::now(),
                                ),
                            };
                            #[cfg(not(test))]
                            let mut startup = crate::mac_capture::FirstFrameTimeout::new(
                                &args, retry, std::time::Instant::now(),
                            );
                            if !reaper
                                .wait_for_admission(
                                    &source_key,
                                    &h264_stop_ref,
                                    &stopped_ref,
                                    startup.remaining(std::time::Instant::now()),
                                )
                                .await
                            {
                                if stopped_ref.load(Ordering::SeqCst) {
                                    return;
                                }
                                failure_reason = "capture-helper-exited";
                                break;
                            }
                            let Ok(mut child) = Command::new(&executable)
                                .args(&args)
                                .stdin(std::process::Stdio::piped())
                                .stdout(std::process::Stdio::piped())
                                .stderr(std::process::Stdio::null())
                                .kill_on_drop(false)
                                .spawn()
                            else {
                                fail_session(&failure_tx, &stopped_ref, "capture-helper-spawn-failed");
                                return;
                            };
                            if let Some(child_stdin) = child.stdin.take() {
                                let mut guard = stdin_slot.lock().await;
                                if !stopped_ref.load(Ordering::SeqCst) {
                                    *guard = Some(child_stdin);
                                }
                            }
                            let Some(stdout) = child.stdout.take() else {
                                close_h264_child_stdin(&stdin_slot).await;
                                let weak_tx = weak_failure_tx.clone();
                                let lease_for_reaper = lease_ref.clone();
                                let _ = reaper
                                    .teardown_child(child, None, source_key.clone(), move || {
                                        notify_lease_user_stopped(&weak_tx, lease_for_reaper);
                                    })
                                    .await;
                                fail_session(&failure_tx, &stopped_ref, "capture-helper-no-stdout");
                                return;
                            };
                            let mut stdout = Some(stdout);
                            if hidden_ref.load(Ordering::SeqCst) {
                                send_h264_child_cmd(&stdin_slot, b"p").await;
                            }
                            let mut control = crate::mac_capture::CaptureControl::new(
                                settings.clone(), target_bitrate.clone(),
                            );
                            let mut timed_out = false;
                            let mut framer = H264StreamFramer::new();
                            let mut video_queue_recovery = H264VideoQueueRecovery::default();
                            let mut buf = vec![0u8; 64 * 1024];
                            let interaction_started = input_order.lock().await.interaction_started.clone();
                            let mut tick = tokio::time::interval(Duration::from_millis(16));
                            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                            'capture: while !stopped_ref.load(Ordering::SeqCst) {
                                let stop_notified = h264_stop_ref.notified();
                                tokio::pin!(stop_notified);
                                stop_notified.as_mut().enable();
                                if stopped_ref.load(Ordering::SeqCst) {
                                    break;
                                }
                                let reader = stdout.as_mut().expect("stdout open");
                                let read = tokio::select! {
                                    _ = &mut stop_notified => break,
                                    _ = async {
                                        tokio::select! {
                                            _ = tick.tick() => {},
                                            _ = interaction_started.notified() => {},
                                        }
                                    } => {
                                        let now = std::time::Instant::now();
                                        let hidden = hidden_ref.load(Ordering::Relaxed);
                                        if startup.timed_out(now, hidden) {
                                            timed_out = true;
                                            break;
                                        }
                                        if !hidden
                                            && video_queue_recovery
                                                .request_when_capacity_available(
                                                    video_tx.capacity(),
                                                    now,
                                                )
                                        {
                                            send_h264_child_cmd(&stdin_slot, b"k").await;
                                        }
                                        let bg = background.load(Ordering::Relaxed);
                                        let CaptureActivity { interacting, draining, refresh } =
                                            input_order.lock().await.capture_activity(
                                                now, &flight, hidden || bg,
                                            );
                                        if !hidden {
                                            let boost = interacting && pacing.permits_boost(now);
                                            if let Some(cmd) = control.update(bg, boost, draining) {
                                                send_h264_child_cmd(&stdin_slot, cmd.as_bytes()).await;
                                            }
                                            if refresh {
                                                send_h264_child_cmd(&stdin_slot, b"f").await;
                                            }
                                        }
                                        continue;
                                    }
                                    read = reader.read(&mut buf) => read,
                                };
                                match read {
                                    Ok(0) | Err(_) => {
                                        stdout = None;
                                        break;
                                    }
                                    Ok(n) => {
                                        let Ok(packets) = framer.push(&buf[..n]) else {
                                            break;
                                        };
                                        for pkt in packets {
                                            if pkt.is_preview {
                                                if pkt.payload.len() <= 180_000
                                                    && pkt.payload.starts_with(&[0xff, 0xd8])
                                                {
                                                    let _ = preview_tx.send(pkt.payload);
                                                }
                                                continue;
                                            }
                                            if pkt.is_audio {
                                                if let Some(tx) = &audio_pcm_tx {
                                                    let _ = tx.try_send(pkt.payload);
                                                }
                                                continue;
                                            }
                                            if pkt.is_cursor {
                                                if let Ok(val) =
                                                    serde_json::from_slice::<Value>(&pkt.payload)
                                                {
                                                    *cursor_ref.lock().await = Some(val);
                                                }
                                                continue;
                                            }
                                            if hidden_ref.load(Ordering::SeqCst) {
                                                continue;
                                            }
                                            startup.received();
                                            if !background.load(Ordering::Relaxed) {
                                                let limit = pacing.limit(std::time::Instant::now());
                                                if let Some(cmd) = control.hold_for_send(pkt.payload.len(), limit) {
                                                    send_h264_child_cmd(&stdin_slot, cmd.as_bytes()).await;
                                                }
                                            }
                                            let duration = Duration::from_millis(u64::from(pkt.duration_ms));
                                            let keyframe = pkt.keyframe;
                                            let queue_status = h264_video_queue_status(video_tx.try_send((
                                                pkt.payload,
                                                duration,
                                                pkt.hardware_uhd,
                                            )));
                                            if queue_status == H264VideoQueueStatus::Closed {
                                                break 'capture;
                                            }
                                            if video_queue_recovery.on_queue_result(
                                                queue_status,
                                                keyframe,
                                                std::time::Instant::now(),
                                            ) {
                                                send_h264_child_cmd(&stdin_slot, b"k").await;
                                            }
                                        }
                                    }
                                }
                            }
                            close_h264_child_stdin(&stdin_slot).await;
                            let weak_tx = weak_failure_tx.clone();
                            let lease_for_reaper = lease_ref.clone();
                            let outcome = reaper
                                .teardown_child(child, stdout, source_key.clone(), move || {
                                    notify_lease_user_stopped(&weak_tx, lease_for_reaper);
                                })
                                .await;
                            let stopped_now = stopped_ref.load(Ordering::SeqCst);
                            match outcome {
                                crate::mac_capture::CaptureTeardownOutcome::Exited(code) => {
                                    if code == Some(crate::mac_capture::CAPTURE_USER_STOPPED_EXIT_CODE) {
                                        stopped_ref.store(true, Ordering::SeqCst);
                                        notify_lease_user_stopped(
                                            &weak_failure_tx,
                                            lease_ref.clone(),
                                        );
                                        return;
                                    }
                                    failure_reason =
                                        crate::mac_capture::capture_exit_failure_reason(code);
                                    if stopped_now {
                                        return;
                                    }
                                }
                                crate::mac_capture::CaptureTeardownOutcome::ReapingInBackground => {
                                    if stopped_now {
                                        return;
                                    }
                                    failure_reason = "capture-helper-exited";
                                }
                            }
                            if !crate::mac_capture::should_retry_capture_helper(
                                timed_out,
                                retry,
                                stopped_now,
                                outcome,
                            ) {
                                break;
                            }
                            *cursor_ref.lock().await = None;
                        }
                        fail_session(&failure_tx, &stopped_ref, failure_reason);
                    }));
                }
                VideoSourceConfig::WindowsDisplay {
                    x,
                    y,
                    width,
                    height,
                    scale_factor,
                    fps,
                    max_edge,
                    cursor_overlay: source_cursor_overlay,
                } => {
                    #[cfg(target_os = "windows")]
                    {
                        if let Some(audio_track_ref) = audio_track.as_ref() {
                            let (pkt_tx, mut pkt_rx) = mpsc::channel::<Bytes>(32);
                            let capture_stopped = Arc::clone(&stopped);
                            tasks.lock().await.push(tokio::task::spawn_blocking(move || {
                                crate::windows_audio::run_wasapi_loopback(
                                    capture_stopped,
                                    pkt_tx,
                                );
                            }));
                            let audio_track_ref = Arc::clone(audio_track_ref);
                            let writer_stopped = Arc::clone(&stopped);
                            let sent_ref = Arc::clone(&audio_packets_sent);
                            tasks.lock().await.push(tokio::spawn(async move {
                                while !writer_stopped.load(Ordering::SeqCst) {
                                    let Some(data) = pkt_rx.recv().await else {
                                        break;
                                    };
                                    if audio_track_ref
                                        .write_sample(&Sample {
                                            data,
                                            duration: crate::audio_encoder::AUDIO_FRAME_DURATION,
                                            ..Default::default()
                                        })
                                        .await
                                        .is_ok()
                                    {
                                        sent_ref.fetch_add(1, Ordering::Relaxed);
                                    }
                                }
                            }));
                        }
                        let track_ref = Arc::clone(&video_track);
                        let enc_ref = Arc::clone(&encoder);
                        let stopped_ref = Arc::clone(&stopped);
                        let hidden_ref = Arc::clone(&viewer_hidden);
                        let bg_ref = Arc::clone(&bg_flag);
                        let kf_ref = Arc::clone(&keyframe_needed);
                        let cursor_ref = Arc::clone(&latest_cursor);
                        let failure_tx = self.failure_tx.clone();
                        let effective_cursor_overlay = source_cursor_overlay || cursor_overlay;
                        let target_fps = fps.clamp(5, 60);
                        let capture_settings = settings.clone();
                        let stop_capture = Arc::clone(&stop_capture);
                        let allow_high_profile = high_h264_fmtp.is_some();
                        let playout_delay_ref = Arc::clone(&playout_max_delay);
                        tasks
                            .lock()
                            .await
                            .push(tokio::task::spawn_blocking(move || {
                                let runtime = tokio::runtime::Handle::current();
                                let mut hardware =
                                    crate::windows_encoder::HardwareEncoder::with_high_profile(
                                        allow_high_profile,
                                    );
                                let mut last_software_source = None;
                                let mut capturer =
                                    match crate::windows_capture::WindowsScreenCapturer::new(
                                        x,
                                        y,
                                        width,
                                        height,
                                        scale_factor,
                                        max_edge as i32,
                                        effective_cursor_overlay,
                                    ) {
                                        Ok(c) => c,
                                        Err(_) => {
                                            fail_session(
                                                &failure_tx,
                                                &stopped_ref,
                                                "windows-capture-init-failed",
                                            );
                                            return;
                                        }
                                    };
                                let mut deadline = std::time::Instant::now();
                                let mut delivery = WindowsFrameDelivery::default();
                                let capture_wait = if target_fps == 30 && capture_settings.quality == "auto" {
                                    crate::windows_capture_wait::CaptureWait::new().map(Arc::new)
                                } else {
                                    None
                                };
                                let interaction_started = {
                                    let mut order = input_order.blocking_lock();
                                    order.capture_wait = capture_wait.clone();
                                    order.interaction_started.clone()
                                };
                                let mut consecutive_errors: u32 = 0;
                                while !stopped_ref.load(Ordering::SeqCst) {
                                    let now = std::time::Instant::now();
                                    let hidden = hidden_ref.load(Ordering::SeqCst);
                                    let is_bg = bg_ref.load(Ordering::SeqCst);
                                    let CaptureActivity { interacting, draining, refresh } =
                                        input_order.blocking_lock().capture_activity(
                                            now, &flight, hidden || is_bg,
                                        );
                                    if hidden {
                                        std::thread::sleep(Duration::from_millis(100));
                                        deadline = std::time::Instant::now();
                                        continue;
                                    }
                                    if !is_bg && draining {
                                        std::thread::sleep(Duration::from_millis(5));
                                        deadline = std::time::Instant::now();
                                        continue;
                                    }
                                    let auto = capture_settings.quality == "auto";
                                    let interactive = interacting && !is_bg && pacing.permits_boost(now);
                                    let (rate, encoder_rate) = windows_capture_rates(
                                        target_fps,
                                        auto,
                                        is_bg,
                                        hardware.available(),
                                        interactive,
                                    );
                                    let frame_dur = windows_frame_interval(rate, is_bg);
                                    let force_kf = kf_ref.swap(false, Ordering::SeqCst);
                                    let skip_id = delivery.skip_id(force_kf || refresh);
                                    use crate::windows_capture::VideoImage;
                                    use crate::windows_encoder::Input;
                                    let bitrate = target_bitrate.as_ref()
                                        .map(|target| target.load(Ordering::Relaxed))
                                        .unwrap_or_else(|| capture_settings.target_bitrate_bps(false));
                                    let bitrate = if is_bg {
                                        bitrate.min(capture_settings.target_bitrate_bps(true))
                                    } else {
                                        bitrate
                                    };
                                    let mut uhd_surface = false;
                                    let retry_until = (interactive && delivery.can_retry_capture())
                                        .then_some(deadline + frame_dur);
                                    let capture = |timeout_ms| {
                                        let frame = capturer.video_frame(skip_id, timeout_ms, |surface| {
                                            uhd_surface = matches!((surface.width, surface.height), (3840, 2160) | (2160, 3840));
                                            hardware.encode(
                                                Input::Surface(surface),
                                                bitrate,
                                                encoder_rate,
                                                force_kf,
                                            )
                                        })?;
                                        if let Some(cursor) = frame.cursor {
                                            *cursor_ref.blocking_lock() = Some(cursor);
                                        }
                                        Ok(frame.image)
                                    };
                                    let captured = windows_capture_update(
                                        skip_id,
                                        retry_until,
                                        std::time::Instant::now,
                                        capture,
                                    );
                                    if delivery.pending.is_some() {
                                        match runtime.block_on(delivery.finish(&stop_capture, &kf_ref)) {
                                            Ok(true) => {}
                                            Ok(false) => continue,
                                            Err(reason) => {
                                                fail_session(&failure_tx, &stopped_ref, reason);
                                                break;
                                            }
                                        }
                                    }
                                    match captured {
                                        Ok(image) => {
                                            consecutive_errors = 0;
                                            if let Some((id, image)) = image {
                                                let direct_uhd = uhd_surface && matches!(&image, VideoImage::Encoded(_));
                                                let encoded = match image {
                                                    VideoImage::Encoded(bytes) => Some(bytes),
                                                    VideoImage::Pixels(image, source) => source.encode(
                                                        || {
                                                            if let Some(bytes) = hardware.encode(
                                                                Input::Pixels(&image),
                                                                bitrate,
                                                                encoder_rate,
                                                                force_kf,
                                                            ) {
                                                                return Some(bytes);
                                                            }
                                                            if capturer.reduce_unsupported_4k() {
                                                                hardware = crate::windows_encoder::HardwareEncoder::with_high_profile(allow_high_profile);
                                                                kf_ref.store(true, Ordering::SeqCst);
                                                                return Some(Vec::new());
                                                            }
                                                            None
                                                        },
                                                        || {
                                                            let mut enc = enc_ref.blocking_lock();
                                                            enc.reconfigure(bitrate.min(capture_settings.target_bitrate_bps(is_bg)), encoder_rate);
                                                            if source.starts_software_stream(&mut last_software_source) || force_kf {
                                                                enc.request_keyframe();
                                                            }
                                                            enc.encode_yuv(&image).ok()
                                                        },
                                                    ),
                                                };
                                                if stopped_ref.load(Ordering::SeqCst) {
                                                    break;
                                                }
                                                let track = Arc::clone(&track_ref);
                                                let writes = Arc::clone(&written);
                                                let max_delay =
                                                    playout_delay_ref.load(Ordering::Relaxed);
                                                delivery.start(id, force_kf, move |mut clock| async move {
                                                    let outcome = write_captured_frame(
                                                        &track,
                                                        &mut clock,
                                                        encoded,
                                                        frame_dur,
                                                        max_delay,
                                                    )
                                                    .await;
                                                    writes.record(&outcome, direct_uhd);
                                                    (clock, outcome)
                                                });
                                            } else {
                                                preserve_unencoded_keyframe(force_kf, false, &kf_ref);
                                            }
                                        }
                                        Err(_) => {
                                            preserve_unencoded_keyframe(force_kf, false, &kf_ref);
                                            consecutive_errors =
                                                consecutive_errors.saturating_add(1);
                                            if consecutive_errors >= 10 {
                                                fail_session(
                                                    &failure_tx,
                                                    &stopped_ref,
                                                    "windows-capture-failed",
                                                );
                                                break;
                                            }
                                        }
                                    }
                                    let remaining = windows_frame_wait(
                                        &mut deadline,
                                        frame_dur,
                                        std::time::Instant::now(),
                                    );
                                    if remaining.is_zero() {
                                        continue;
                                    }
                                    if rate < encoder_rate {
                                        if wait_for_windows_capture(
                                            &input_order,
                                            &interaction_started,
                                            capture_wait.as_deref(),
                                            deadline,
                                        ) {
                                            deadline = std::time::Instant::now();
                                        }
                                    } else {
                                        std::thread::sleep(remaining);
                                    }
                                }
                            }));
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = (x, y, width, height, scale_factor, fps, max_edge, source_cursor_overlay);
                        fail_session(&self.failure_tx, &stopped, "windows-capture-unsupported");
                    }
                }
            }
        }

        let lease_key = lease.clone();
        self.sessions.insert(lease_key, ActiveSession {
            stream_id: Uuid::new_v4(),
            writes,
            audio_packets_sent,
            transport,
            lease,
            attempt_id,
            pc,
            video_track,
            encoder,
            local_candidates,
            seen_remote_candidates,
            gathering_complete,
            viewer_hidden,
            background: bg_flag,
            keyframe_needed,
            settings: shared_settings,
            latest_cursor,
            h264_stdin,
            previews,
            h264_stop,
            h264_capture_task,
            data_channel,
            pending_channel_requests,
            disconnect_task,
            tasks,
            #[cfg(target_os = "windows")]
            stop_capture,
            #[cfg(target_os = "windows")]
            _timer_period: timer_period,
            stopped,
        });

        Ok(answer_sdp)
    }

    pub async fn handle_ice(
        &mut self,
        lease: &str,
        attempt_id: &str,
        candidates: Vec<IceCandidateWire>,
        after: usize,
    ) -> Result<IceReplyPayload> {
        let session = self
            .sessions
            .get(lease)
            .ok_or_else(|| anyhow!("DESKTOP_VIDEO_STOPPED"))?;
        if session.attempt_id.as_deref() != Some(attempt_id) {
            return Err(anyhow!("DESKTOP_VIDEO_STOPPED"));
        }

        self.ice_mode.validate_trickle(&candidates)?;
        {
            let mut seen = session.seen_remote_candidates.lock().await;
            for cand in candidates {
                let key = serde_json::to_string(&cand).unwrap_or_default();
                if seen.contains(&key) {
                    continue;
                }
                if seen.len() >= MAX_CANDIDATES {
                    return Err(anyhow!("DESKTOP_VIDEO_UNAVAILABLE"));
                }
                let init = RTCIceCandidateInit {
                    candidate: cand.candidate,
                    sdp_mid: cand.sdp_mid,
                    sdp_mline_index: cand.sdp_m_line_index,
                    username_fragment: cand.username_fragment,
                };
                session
                    .pc
                    .add_ice_candidate(init)
                    .await
                    .context("add remote ICE candidate")?;
                seen.insert(key);
            }
        }

        let local = session.local_candidates.lock().await;
        if after > local.len() {
            return Err(anyhow!("DESKTOP_VIDEO_STOPPED"));
        }
        let end = (after + ICE_BATCH_SIZE).min(local.len());
        let batch = local[after..end].to_vec();
        let next = after + batch.len();
        let complete = session.gathering_complete.load(Ordering::SeqCst) && next == local.len();
        Ok(IceReplyPayload {
            attempt_id: attempt_id.to_string(),
            candidates: batch,
            next,
            complete,
        })
    }

    pub async fn push_h264_frame(
        &mut self,
        lease: &str,
        data_base64: &str,
        duration_ms: u64,
        cursor: Option<Value>,
    ) -> Result<()> {
        let Some(session) = self.sessions.get(lease) else {
            return Ok(());
        };
        if session.stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        if let Some(c) = cursor {
            *session.latest_cursor.lock().await = Some(c);
        }
        if session.viewer_hidden.load(Ordering::SeqCst) {
            return Ok(());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data_base64)
            .context("decode H.264 base64")?;
        if !bytes.is_empty() {
            session
                .video_track
                .write_sample(&Sample {
                    data: Bytes::from(bytes),
                    duration: Duration::from_millis(duration_ms.clamp(1, 1000)),
                    ..Default::default()
                })
                .await
                .context("write H.264 RTP sample")?;
        }
        Ok(())
    }

    pub async fn push_jpeg_frame(
        &mut self,
        lease: &str,
        jpeg_base64: &str,
        duration_ms: u64,
        cursor: Option<Value>,
    ) -> Result<()> {
        let Some(session) = self.sessions.get(lease) else {
            return Ok(());
        };
        if session.stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        if let Some(c) = cursor {
            *session.latest_cursor.lock().await = Some(c);
        }
        if session.viewer_hidden.load(Ordering::SeqCst) {
            return Ok(());
        }
        let jpeg_bytes = base64::engine::general_purpose::STANDARD
            .decode(jpeg_base64)
            .context("decode JPEG base64")?;
        let enc_clone = Arc::clone(&session.encoder);
        let encoded = tokio::task::spawn_blocking(move || {
            enc_clone.blocking_lock().encode_jpeg(&jpeg_bytes)
        })
        .await
        .context("encode_jpeg task panicked")??;
        if !encoded.is_empty() {
            session
                .video_track
                .write_sample(&Sample {
                    data: Bytes::from(encoded),
                    duration: Duration::from_millis(duration_ms.clamp(1, 1000)),
                    ..Default::default()
                })
                .await
                .context("write OpenH264 RTP sample")?;
        }
        Ok(())
    }

    pub async fn update_cursor(&mut self, lease: &str, cursor: Value) {
        if let Some(session) = self.sessions.get(lease) {
            *session.latest_cursor.lock().await = Some(cursor);
        }
    }

    pub async fn set_viewer_hidden(&mut self, lease: &str, hidden: bool) -> bool {
        let Some(session) = self.sessions.get(lease) else {
            return false;
        };
        session.viewer_hidden.store(hidden, Ordering::SeqCst);
        if hidden {
            send_h264_child_cmd(&session.h264_stdin, b"p").await;
        } else {
            send_h264_child_cmd(&session.h264_stdin, b"r").await;
            request_video_keyframe(&session.encoder, &session.keyframe_needed).await;
            let _ = self.events_tx.send(HostEvent::KeyframeNeeded {
                lease: lease.to_string(),
            });
        }
        true
    }

    pub async fn set_background_viewing(&mut self, lease: &str, background: bool) -> bool {
        let Some(session) = self.sessions.get(lease) else {
            return false;
        };
        let was_background = session.background.swap(background, Ordering::SeqCst);
        let settings = session.settings.lock().await.clone();
        session.encoder.lock().await.reconfigure(
            settings.target_bitrate_bps(background),
            settings.effective_fps(background),
        );
        if was_background && !background {
            request_video_keyframe(&session.encoder, &session.keyframe_needed).await;
            send_h264_child_cmd(&session.h264_stdin, b"k").await;
            let _ = self.events_tx.send(HostEvent::KeyframeNeeded {
                lease: lease.to_string(),
            });
        }
        true
    }

    pub async fn send_channel_reply(&mut self, lease: &str, reply: Value) {
        let Some(session) = self.sessions.get(lease) else {
            return;
        };
        session
            .pending_channel_requests
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |v| {
                Some(v.saturating_sub(1))
            })
            .ok();
        let Some(dc) = session.data_channel.lock().await.clone() else {
            return;
        };
        let mut text = reply.to_string();
        if text.len() > MAX_CHANNEL_REPLY_BYTES {
            let id = reply.get("id").and_then(Value::as_str).unwrap_or("");
            text = json!({
                "type": "reply",
                "id": id,
                "ok": false,
                "error": "DESKTOP_REPLY_TOO_LARGE",
            })
            .to_string();
        }
        let _ = dc.send_text(text).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::IceUrls;
    use std::net::SocketAddr;
    use tokio::net::UdpSocket;
    use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecParameters, RTPCodecType};
    use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
    use webrtc::rtp_transceiver::RTCRtpTransceiverInit;
    use webrtc::turn::auth::{generate_auth_key, AuthHandler as TurnAuthHandler};
    use webrtc::turn::relay::relay_static::RelayAddressGeneratorStatic;
    use webrtc::turn::server::config::{ConnConfig, ServerConfig};
    use webrtc::turn::server::Server as TurnServer;
    use webrtc::turn::Error as TurnError;
    use webrtc::util::vnet::net::Net;
    use webrtc::util::Conn;

    const HOST: &str = "1 1 udp 2130706431 127.0.0.1 51000 typ host";

    fn wire(candidate: &str) -> IceCandidateWire {
        IceCandidateWire {
            candidate: candidate.into(),
            sdp_mid: None,
            sdp_m_line_index: None,
            username_fragment: None,
        }
    }

    fn description(session: &str, media: &str) -> String {
        format!(
            "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n{session}m=video 9 UDP/TLS/RTP/SAVPF 96\r\n{media}"
        )
    }

    #[test]
    fn loopback_accepts_host_sdp_and_trickle_end_without_candidates() {
        let mode = IceMode::current();
        assert!(mode == IceMode::LoopbackOnly);
        let media = format!(
            "c=IN IP4 0.0.0.0\r\na=rtcp:9 IN IP4 0.0.0.0\r\na=candidate:{HOST}\r\na=end-of-candidates\r\n"
        );
        mode.offer(description("", &media), &[], false).unwrap();
        mode.offer(description("", ""), &[], false).unwrap();
        mode.validate_trickle(&[
            wire(HOST),
            wire("candidate:2 2 UDP 123 127.0.0.1 51111 typ host generation 0 ufrag abc"),
            wire(""),
        ])
        .unwrap();
    }

    #[test]
    fn loopback_rejects_unsafe_targets_in_session_media_and_trickle_batches() {
        let mode = IceMode::current();
        for bad in [
            "1 1 udp 1 127.0.0.2 9 typ host",
            "1 1 udp 1 ::1 9 typ host",
            "1 1 udp 1 0.0.0.0 9 typ host",
            "1 1 udp 1 192.0.2.1 9 typ host",
            "1 1 udp 1 host.local 9 typ host",
            "1 1 tcp 1 127.0.0.1 9 typ host",
            "1 1 udp 1 127.0.0.1 9 typ relay",
            "1 1 udp 1 127.0.0.1 9 typ srflx",
            "1 1 udp 1 127.0.0.1 9 typ host raddr 192.0.2.1 rport 9",
            "1 1 udp 1 127.0.0.1 0 typ host",
            "malformed",
        ] {
            let line = format!("a=candidate:{bad}\r\n");
            for sdp in [description(&line, ""), description("", &line)] {
                assert!(mode.offer(sdp, &[], false).is_err());
            }
            assert!(mode.validate_trickle(&[wire(bad)]).is_err());
            assert!(mode
                .validate_trickle(&[wire(HOST), wire(&format!("candidate:{bad}"))])
                .is_err());
        }
        for line in [
            "c=IN IP4 192.0.2.1\r\n",
            "a=rtcp:9 IN IP4 192.0.2.1\r\n",
            "a=remote-candidates:1 192.0.2.1 9\r\n",
            "a=inactive\r\na=candidate:1 1 udp 1 192.0.2.1 9 typ host\r\n",
        ] {
            assert!(mode.offer(description("", line), &[], false).is_err());
        }
    }

    #[test]
    fn loopback_rejects_relay_and_servers_without_restricting_normal_signaling() {
        let mode = IceMode::current();
        let remote = "1 1 udp 1 192.0.2.1 9 typ relay";
        let sdp = description("", &format!("a=candidate:{remote}\r\n"));
        assert!(mode.offer(description("", ""), &[], true).is_err());
        for url in ["stun:example.invalid", "turn:example.invalid"] {
            let servers = [IceServerConfig {
                urls: crate::protocol::IceUrls::Single(url.into()),
                username: None,
                credential: None,
            }];
            assert!(mode.offer(description("", ""), &servers, false).is_err());
            IceMode::Normal.offer(sdp.clone(), &servers, true).unwrap();
        }
        IceMode::Normal.validate_trickle(&[wire(remote)]).unwrap();
    }

    async fn assert_loopback_gathering(pc: &RTCPeerConnection) {
        use webrtc::ice::candidate::CandidateType;
        use webrtc::ice_transport::ice_gathering_state::RTCIceGatheringState;
        use webrtc::stats::StatsReportType;

        assert_eq!(pc.ice_gathering_state(), RTCIceGatheringState::Complete);
        let mut count = 0;
        for report in pc.get_stats().await.reports.values() {
            if let StatsReportType::LocalCandidate(candidate) = report {
                assert!(candidate.ip == "127.0.0.1");
                assert_eq!(candidate.network_type, NetworkType::Udp4);
                assert_eq!(candidate.candidate_type, CandidateType::Host);
                assert_ne!(candidate.port, 0);
                count += 1;
            }
        }
        assert!(count > 0, "ICE gathered no local candidates");
    }

    #[test]
    fn only_successful_uhd_hardware_writes_count_towards_acceptance() {
        let writes = VideoWrites::default();
        for outcome in [
            FrameOutcome::Skipped,
            FrameOutcome::WriteFailed,
            FrameOutcome::EncodeFailed,
        ] {
            writes.record(&outcome, true);
            writes.record(&outcome, false);
        }
        writes.record(&FrameOutcome::Sent, true);
        writes.record(&FrameOutcome::Sent, true);
        writes.record(&FrameOutcome::Sent, false);
        assert_eq!(writes.direct_uhd.load(Ordering::Relaxed), 2);
        assert_eq!(writes.other.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn h264_video_queue_distinguishes_full_from_closed() {
        let (tx, rx) = mpsc::channel(1);
        assert_eq!(
            h264_video_queue_status(tx.try_send(vec![1u8])),
            H264VideoQueueStatus::Sent
        );
        assert_eq!(
            h264_video_queue_status(tx.try_send(vec![2u8])),
            H264VideoQueueStatus::Full
        );
        drop(rx);
        assert_eq!(
            h264_video_queue_status(tx.try_send(vec![3u8])),
            H264VideoQueueStatus::Closed
        );
    }

    #[test]
    fn h264_video_queue_retries_after_a_dropped_idr() {
        let (tx, mut rx) = mpsc::channel(1);
        let start = std::time::Instant::now();
        let mut recovery = H264VideoQueueRecovery::default();
        let frame = || (vec![1u8], Duration::from_millis(16), false);

        assert_eq!(
            h264_video_queue_status(tx.try_send(frame())),
            H264VideoQueueStatus::Sent
        );
        assert!(recovery.on_queue_result(H264VideoQueueStatus::Full, false, start));
        assert!(!recovery.on_queue_result(
            H264VideoQueueStatus::Full,
            true,
            start + Duration::from_millis(1)
        ));
        assert!(!recovery.request_when_capacity_available(
            tx.capacity(),
            start + Duration::from_millis(599)
        ));

        rx.try_recv().unwrap();
        assert!(recovery.request_when_capacity_available(
            tx.capacity(),
            start + RTCP_KEYFRAME_MIN_INTERVAL
        ));
        assert!(!recovery.on_queue_result(
            H264VideoQueueStatus::Sent,
            true,
            start + RTCP_KEYFRAME_MIN_INTERVAL
        ));
        assert!(!recovery.request_when_capacity_available(
            tx.capacity(),
            start + RTCP_KEYFRAME_MIN_INTERVAL + Duration::from_secs(1)
        ));
    }

    #[test]
    fn h264_video_queue_keeps_recovery_pending_after_a_p_frame() {
        let mut recovery = H264VideoQueueRecovery::default();
        let start = std::time::Instant::now();
        assert!(recovery.on_queue_result(H264VideoQueueStatus::Full, false, start));
        assert!(!recovery.on_queue_result(
            H264VideoQueueStatus::Sent,
            false,
            start + Duration::from_millis(1)
        ));
        assert!(recovery.request_when_capacity_available(
            1,
            start + RTCP_KEYFRAME_MIN_INTERVAL
        ));
    }

    #[tokio::test]
    async fn windows_stop_preempts_an_inflight_paced_frame_and_a_ready_write() {
        let stop = tokio::sync::Notify::new();
        assert_eq!(until_windows_capture_stops(&stop, async { 7 }).await, Some(7));
        let paced = async {
            stop.notify_one();
            std::future::pending::<()>().await
        };
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            until_windows_capture_stops(&stop, paced),
        ).await.unwrap();
        assert_eq!(result, None);
        stop.notify_one();
        assert_eq!(until_windows_capture_stops(&stop, async { 8 }).await, None);
    }

    #[tokio::test]
    async fn windows_idle_capture_wakes_for_a_fresh_burst_even_if_input_beat_the_wait() {
        use std::time::Instant;
        let order = Mutex::new(crate::input_order::InputOrder::default());
        let started = order.lock().await.interaction_started.clone();
        let now = Instant::now();
        order.lock().await.reliable(1, &[json!({"kind": "button"})], now);
        assert!(wait_for_windows_interaction(&order, &started, now + Duration::from_secs(1)).await);
        order.lock().await.reliable(2, &[json!({"kind": "move"})], now);
        assert!(!wait_for_windows_interaction(&order, &started, now).await);
    }

    #[tokio::test]
    async fn windows_expired_or_unrelated_input_does_not_interrupt_the_capture_deadline() {
        use std::time::Instant;
        let order = Mutex::new(crate::input_order::InputOrder::default());
        let started = order.lock().await.interaction_started.clone();
        let now = Instant::now();
        order.lock().await.reliable(
            1,
            &[json!({"kind": "move"})],
            now - Duration::from_secs(3),
        );
        order.lock().await.reliable(2, &[json!({"kind": "key"})], now);
        assert!(!wait_for_windows_interaction(&order, &started, now).await);
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_capture_wait_filters_stale_wakes_and_preserves_the_fallback() {
        use std::time::Instant;
        tokio::task::spawn_blocking(|| {
            let precise = crate::windows_capture_wait::CaptureWait::new().expect("capture timer");
            for timer in [Some(Arc::new(precise)), None] {
                let mut order = crate::input_order::InputOrder::default();
                order.capture_wait = timer.clone();
                let started = order.interaction_started.clone();
                let order = Mutex::new(order);
                let wait = |budget| {
                    wait_for_windows_capture(
                        &order,
                        &started,
                        timer.as_deref(),
                        Instant::now() + budget,
                    )
                };
                order.blocking_lock().reliable(
                    1,
                    &[json!({"kind":"move"})],
                    Instant::now() - Duration::from_secs(3),
                );
                assert!(!wait(Duration::from_millis(5)));
                order.blocking_lock().reliable(2, &[json!({"kind":"button"})], Instant::now());
                assert!(wait(Duration::from_secs(1)));
                order.blocking_lock().reliable(3, &[json!({"kind":"move"})], Instant::now());
                assert!(!wait(Duration::from_millis(5)));
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn windows_capture_update_catches_delayed_presents_after_cursor_or_timeout() {
        use std::cell::Cell;
        use std::time::Instant;
        let start = Instant::now();
        for fps in [30, 60] {
            let interval = windows_frame_interval(fps, false);
            for cursor_first in [false, true] {
                for delay in 3..=15 {
                    let present = start + Duration::from_millis(delay);
                    let clock = Cell::new(start);
                    let mut polls = Vec::new();
                    let frame = windows_capture_update(
                        Some(2),
                        Some(start + interval),
                        || clock.get(),
                        |timeout| {
                            polls.push(timeout);
                            if !cursor_first || polls.len() > 1 {
                                let until = clock.get() + Duration::from_millis(timeout.into());
                                clock.set(until.min(present));
                            }
                            Ok((clock.get() == present).then_some(4))
                        },
                    )
                    .unwrap();
                    assert_eq!(frame, Some(4));
                    assert_eq!(clock.get(), present);
                    assert_eq!(polls, [2, if cursor_first { 16 } else { 14 }]);
                    let mut deadline = start;
                    let wait = windows_frame_wait(&mut deadline, interval, clock.get());
                    assert_eq!(clock.get() + wait, start + interval);
                }
            }
        }
    }

    #[test]
    fn windows_capture_update_limits_retries_to_unchanged_gpu_frames_with_time_left() {
        use std::time::Instant;
        let now = Instant::now();
        let end = now + Duration::from_micros(6_900);
        for (id, deadline, image, waits) in [
            (None, Some(end), None, vec![2]),
            (Some(3), Some(end), None, vec![2]),
            (Some(2), None, None, vec![2]),
            (Some(2), Some(now), None, vec![2]),
            (Some(2), Some(end), Some(4), vec![2]),
            (Some(2), Some(end), None, vec![2, 6]),
        ] {
            let mut polls = Vec::new();
            let result = windows_capture_update(id, deadline, || now, |timeout| {
                polls.push(timeout);
                Ok(image)
            });
            assert_eq!(result.unwrap(), image);
            assert_eq!(polls, waits);
        }
        for fail_at in [1, 2] {
            let mut calls = 0;
            let result = windows_capture_update::<u64>(Some(2), Some(end), || now, |_| {
                calls += 1;
                anyhow::ensure!(calls != fail_at, "capture failed");
                Ok(None)
            });
            assert!(result.is_err());
            assert_eq!(calls, fail_at);
        }
    }

    #[test]
    fn windows_capture_charges_work_against_each_frame_without_accumulating_debt() {
        let period = windows_frame_interval(30, false);
        let start = std::time::Instant::now();
        let mut deadline = start;
        assert_eq!(period, Duration::from_nanos(33_333_333));
        assert_eq!(
            windows_frame_wait(&mut deadline, period, start + Duration::from_millis(27)),
            Duration::from_nanos(6_333_333)
        );
        assert_eq!(
            windows_frame_wait(
                &mut deadline,
                period,
                start + period + Duration::from_millis(1)
            ),
            period - Duration::from_millis(1)
        );
        let late = start + Duration::from_millis(110);
        assert_eq!(
            windows_frame_wait(&mut deadline, period, late),
            Duration::ZERO
        );
        assert_eq!(windows_frame_wait(&mut deadline, period, late), period);
        assert_eq!(
            windows_frame_interval(60, false),
            Duration::from_nanos(16_666_667)
        );
        assert_eq!(
            windows_frame_interval(60, true),
            Duration::from_nanos(66_666_667)
        );
    }

    #[test]
    fn windows_auto_boost_keeps_one_encoder_and_respects_background_and_software_limits() {
        assert_eq!(
            windows_capture_rates(30, true, false, true, false),
            (30, 60)
        );
        assert_eq!(windows_capture_rates(30, true, false, true, true), (60, 60));
        assert_eq!(windows_capture_rates(30, true, true, true, true), (15, 15));
        assert_eq!(
            windows_capture_rates(30, true, false, false, true),
            (30, 30)
        );
        assert_eq!(
            windows_capture_rates(30, false, false, true, true),
            (30, 30)
        );
        assert_eq!(
            windows_capture_rates(60, true, false, true, false),
            (60, 60)
        );
    }

    #[tokio::test]
    async fn windows_capture_can_prepare_one_successor_while_a_write_is_paced() {
        let (resume, gate) = tokio::sync::oneshot::channel();
        let (prepared, ready) = tokio::sync::oneshot::channel();
        let capture = tokio::task::spawn_blocking(move || {
            let runtime = tokio::runtime::Handle::current();
            let mut delivery = WindowsFrameDelivery::default();
            let stop = tokio::sync::Notify::new();
            let keyframe = AtomicBool::new(false);
            let t = std::time::Instant::now();
            let frame = Duration::from_millis(16);
            delivery.start(7, false, move |mut clock| async move {
                gate.await.unwrap();
                assert_eq!(clock.advance(t, frame), None);
                (clock, FrameOutcome::Sent)
            });
            assert!(!delivery.can_retry_capture());
            assert_eq!(delivery.skip_id(false), Some(7));
            assert_eq!(delivery.skip_id(true), None);
            assert_eq!(delivery.last_sent, None);
            prepared.send(()).unwrap();
            assert!(runtime.block_on(delivery.finish(&stop, &keyframe)).unwrap());
            assert_eq!(delivery.last_sent, Some(7));
            assert!(delivery.can_retry_capture());
            delivery.start(8, false, move |mut clock| async move {
                assert_eq!(clock.advance(t + frame * 3, frame), Some(frame * 2));
                (clock, FrameOutcome::Sent)
            });
            assert!(runtime.block_on(delivery.finish(&stop, &keyframe)).unwrap());
            assert_eq!(delivery.last_sent, Some(8));
            assert!(!keyframe.load(Ordering::SeqCst));
        });
        tokio::time::timeout(Duration::from_secs(2), ready)
            .await
            .unwrap()
            .unwrap();
        resume.send(()).unwrap();
        capture.await.unwrap();
    }

    #[tokio::test]
    async fn windows_failed_reference_rejects_the_prepared_frame_and_requests_an_idr() {
        let mut delivery = WindowsFrameDelivery::default();
        let keyframe = AtomicBool::new(false);
        let stop = tokio::sync::Notify::new();
        for outcome in [
            FrameOutcome::WriteFailed,
            FrameOutcome::EncodeFailed,
            FrameOutcome::Skipped,
        ] {
            delivery.start(9, true, move |clock| async move { (clock, outcome) });
            assert!(!delivery.finish(&stop, &keyframe).await.unwrap());
            assert!(keyframe.swap(false, Ordering::SeqCst));
            assert_eq!(delivery.skip_id(false), None);
        }
        delivery.start(
            9,
            false,
            |clock| async move { (clock, FrameOutcome::Skipped) },
        );
        assert!(delivery.finish(&stop, &keyframe).await.unwrap());
        assert!(!keyframe.load(Ordering::SeqCst));
        assert_eq!(delivery.skip_id(false), None);
    }

    #[tokio::test]
    async fn windows_shutdown_cancels_the_blocked_write_before_returning() {
        let mut delivery = WindowsFrameDelivery::default();
        let keyframe = AtomicBool::new(false);
        let stop = tokio::sync::Notify::new();
        let (cancelled, done) = tokio::sync::oneshot::channel::<()>();
        delivery.start(7, false, move |clock| async move {
            std::future::pending::<()>().await;
            cancelled.send(()).unwrap();
            (clock, FrameOutcome::Sent)
        });
        stop.notify_one();
        assert!(!delivery.finish(&stop, &keyframe).await.unwrap());
        assert!(done.await.is_err());
        assert!(delivery.pending.is_none());
        assert_eq!(delivery.last_sent, None);
    }

    #[test]
    fn windows_static_frame_retries_a_lost_keyframe_until_written() {
        use FrameOutcome::*;
        let mut delivery = WindowsFrameDelivery::default();
        let keyframe = AtomicBool::new(false);
        assert_eq!(delivery.record(7, Sent, true, &keyframe), None);
        assert_eq!(delivery.skip_id(false), Some(7));
        assert_ne!(delivery.skip_id(true), Some(7));
        assert_eq!(delivery.record(7, Skipped, true, &keyframe), None);
        assert_ne!(
            delivery.skip_id(keyframe.swap(false, Ordering::SeqCst)),
            Some(7)
        );
        assert_eq!(delivery.record(8, WriteFailed, false, &keyframe), None);
        assert!(keyframe.swap(false, Ordering::SeqCst));
        assert_ne!(delivery.skip_id(false), Some(8));
        keyframe.store(true, Ordering::SeqCst);
        assert_eq!(delivery.record(8, Skipped, false, &keyframe), None);
        assert!(keyframe.load(Ordering::SeqCst));
        assert_eq!(delivery.record(8, Sent, true, &keyframe), None);
        assert!(keyframe.load(Ordering::SeqCst));
        assert_eq!(delivery.skip_id(false), Some(8));
    }

    #[test]
    fn windows_empty_capture_preserves_pending_keyframe_request() {
        let keyframe = AtomicBool::new(true);
        let force_kf = keyframe.swap(false, Ordering::SeqCst);
        preserve_unencoded_keyframe(force_kf, false, &keyframe);
        assert!(keyframe.load(Ordering::SeqCst));
        let force_kf = keyframe.swap(false, Ordering::SeqCst);
        preserve_unencoded_keyframe(force_kf, true, &keyframe);
        assert!(!keyframe.load(Ordering::SeqCst));
        preserve_unencoded_keyframe(false, false, &keyframe);
        assert!(!keyframe.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn windows_rate_control_skips_retry_changed_static_content_without_forcing_idr() {
        let track = TrackLocalStaticSample::new(
            RTCRtpCodecCapability::default(),
            "video".into(),
            "test".into(),
        );
        let mut delivery = WindowsFrameDelivery::default();
        let keyframe = AtomicBool::new(false);
        assert_eq!(delivery.record(1, FrameOutcome::Sent, true, &keyframe), None);
        let mut clock = CaptureClock::default();
        for _ in 0..60 {
            assert_ne!(delivery.skip_id(false), Some(2));
            let outcome =
                write_captured_frame(&track, &mut clock, Some(Vec::new()), Duration::ZERO, 0).await;
            assert_eq!(delivery.record(2, outcome, false, &keyframe), None);
            assert!(!keyframe.load(Ordering::SeqCst));
            assert_eq!(delivery.skip_id(false), Some(1));
        }
        assert_eq!(clock.advance(std::time::Instant::now(), Duration::ZERO), None);
    }

    #[test]
    fn windows_delivery_stops_after_ten_failures_without_a_successful_write() {
        use FrameOutcome::*;
        let mut delivery = WindowsFrameDelivery::default();
        let keyframe = AtomicBool::new(false);
        for _ in 0..9 {
            assert_eq!(delivery.record(1, EncodeFailed, false, &keyframe), None);
            assert!(keyframe.swap(false, Ordering::SeqCst));
        }
        assert_eq!(delivery.record(1, Sent, true, &keyframe), None);
        for _ in 0..9 {
            assert_eq!(delivery.record(2, WriteFailed, false, &keyframe), None);
            assert_eq!(delivery.record(2, Skipped, true, &keyframe), None);
        }
        assert_eq!(
            delivery.record(2, WriteFailed, true, &keyframe),
            Some("windows-write-failed")
        );
    }

    #[tokio::test]
    async fn loopback_webrtc_h264_video_and_input_datachannel_end_to_end() {
        let (events_tx, mut events_rx) = mpsc::unbounded_channel();
        let (failure_tx, mut failures) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx.clone());

        let mut viewer_me = MediaEngine::default();
        viewer_me.register_default_codecs().unwrap();
        register_video_playout(&mut viewer_me).unwrap();
        let mut viewer_reg = Registry::new();
        viewer_reg = register_default_interceptors(viewer_reg, &mut viewer_me).unwrap();
        let viewer_api = APIBuilder::new()
            .with_media_engine(viewer_me)
            .with_interceptor_registry(viewer_reg)
            .with_setting_engine(IceMode::current().settings())
            .build();
        let viewer_pc = Arc::new(
            viewer_api
                .new_peer_connection(RTCConfiguration {
                    bundle_policy: RTCBundlePolicy::MaxBundle,
                    ..Default::default()
                })
                .await
                .unwrap(),
        );

        let viewer_dc = viewer_pc
            .create_data_channel("input-v1", None)
            .await
            .unwrap();
        let move_dc = viewer_pc
            .create_data_channel(
                "input-move-v1",
                Some(
                    webrtc::data_channel::data_channel_init::RTCDataChannelInit {
                        ordered: Some(false),
                        max_retransmits: Some(0),
                        ..Default::default()
                    },
                ),
            )
            .await
            .unwrap();
        viewer_pc
            .add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
        viewer_pc
            .add_transceiver_from_kind(
                RTPCodecType::Audio,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();

        let (rtp_tx, mut rtp_rx) =
            mpsc::unbounded_channel::<(usize, webrtc::rtp::header::Header)>();
        viewer_pc.on_track(Box::new(move |track, _, _| {
            let rtp_tx = rtp_tx.clone();
            Box::pin(async move {
                let mut buf = vec![0u8; 4096];
                for _ in 0..5 {
                    if let Ok((pkt, _)) = track.read(&mut buf).await {
                        let _ = rtp_tx.send((pkt.payload.len(), pkt.header));
                    }
                }
            })
        }));

        let (dc_open_tx, dc_open_rx) = tokio::sync::oneshot::channel::<()>();
        let dc_open_tx = Arc::new(Mutex::new(Some(dc_open_tx)));
        viewer_dc.on_open(Box::new(move || {
            let dc_open_tx = Arc::clone(&dc_open_tx);
            Box::pin(async move {
                if let Some(tx) = dc_open_tx.lock().await.take() {
                    let _ = tx.send(());
                }
            })
        }));

        let (reply_tx, mut reply_rx) = mpsc::unbounded_channel::<Value>();
        let dc_for_pong = Arc::clone(&viewer_dc);
        viewer_dc.on_message(Box::new(move |msg: DataChannelMessage| {
            let reply_tx = reply_tx.clone();
            let dc_for_pong = Arc::clone(&dc_for_pong);
            Box::pin(async move {
                if let Ok(text) = std::str::from_utf8(&msg.data) {
                    if let Ok(val) = serde_json::from_str::<Value>(text) {
                        if val.get("type").and_then(Value::as_str) == Some("viewPing") {
                            if let Some(ch) = val.get("challenge").and_then(Value::as_str) {
                                let _ = dc_for_pong.send_text(ch.to_string()).await;
                            }
                        } else {
                            let _ = reply_tx.send(val);
                        }
                    }
                }
            })
        }));

        let offer = viewer_pc.create_offer(None).await.unwrap();
        let mut gather = viewer_pc.gathering_complete_promise().await;
        viewer_pc.set_local_description(offer).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), gather.recv())
            .await
            .expect("viewer ICE gathering timed out");
        assert_loopback_gathering(&viewer_pc).await;
        let offer_sdp = viewer_pc.local_description().await.unwrap().sdp;

        let answer_sdp = host
            .handle_offer(
                "lease-test".to_string(),
                None,
                offer_sdp,
                vec![],
                false,
                VideoSettings {
                    fps: 15,
                    quality: "saver".to_string(),
                    audio: true,
                },
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: false,
                }),
            )
            .await
            .expect("host creates answer");

        let delay_id = answer_sdp
            .lines()
            .find_map(|line| {
                let (id, uri) = line.strip_prefix("a=extmap:")?.split_once(' ')?;
                (uri == video_playout_delay(0).uri()).then(|| id.parse::<u8>().unwrap())
            })
            .expect("viewer and host agree on the playout extension");
        let transport_id = answer_sdp
            .lines()
            .find_map(|line| {
                let (id, uri) = line.strip_prefix("a=extmap:")?.split_once(' ')?;
                (uri == webrtc::sdp::extmap::TRANSPORT_CC_URI).then(|| id.parse::<u8>().unwrap())
            })
            .expect("transport feedback extension negotiated");
        let audio_section = answer_sdp
            .split("m=audio")
            .nth(1)
            .and_then(|rest| rest.split("m=").next())
            .expect("answer contains m=audio section");
        assert!(
            audio_section.contains("a=inactive"),
            "requested but unsupported audio must be answered as a=inactive"
        );

        let capture_keyframe = Arc::clone(&host.sessions.get("lease-test").unwrap().keyframe_needed);
        capture_keyframe.store(false, Ordering::SeqCst);
        assert_loopback_gathering(&host.sessions.get("lease-test").unwrap().pc).await;
        let answer = RTCSessionDescription::answer(answer_sdp).unwrap();
        validate_loopback_sdp(&answer).unwrap();
        viewer_pc.set_remote_description(answer).await.unwrap();

        tokio::time::timeout(Duration::from_secs(8), async {
            while let Some(event) = events_rx.recv().await {
                if matches!(event, HostEvent::KeyframeNeeded { .. }) {
                    return;
                }
            }
            panic!("media events closed before the first keyframe request");
        })
        .await
        .expect("the ready connection requests a keyframe");
        assert!(capture_keyframe.load(Ordering::SeqCst));

        tokio::time::timeout(Duration::from_secs(8), dc_open_rx)
            .await
            .expect("DataChannel opens")
            .expect("open signal");

        let mut received_packets = 0usize;
        let mut previous_transport: Option<u16> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while received_packets < 3 && tokio::time::Instant::now() < deadline {
            if let Ok(Some((len, header))) =
                tokio::time::timeout(Duration::from_millis(500), rtp_rx.recv()).await
            {
                assert_eq!(
                    header.get_extension(delay_id).as_deref(),
                    Some([0u8; 3].as_slice())
                );
                let extension = header.get_extension(transport_id).unwrap();
                let number = u16::from_be_bytes(extension.as_ref().try_into().unwrap());
                if let Some(previous) = previous_transport {
                    assert_eq!(number, previous.wrapping_add(1));
                }
                previous_transport = Some(number);
                assert!(len > 0);
                received_packets += 1;
            }
        }
        assert!(
            received_packets >= 3,
            "expected at least 3 H.264 RTP packets, got {received_packets}"
        );

        viewer_dc
            .send_text(
                json!({
                    "sequence": 7,
                    "events": [{"kind": "move", "x": 0.5, "y": 0.25}]
                })
                .to_string(),
            )
            .await
            .unwrap();

        viewer_dc
            .send_text(
                json!({
                    "type": "request",
                    "id": "hb-1",
                    "request": {"op": "heartbeat", "lease": "lease-test"}
                })
                .to_string(),
            )
            .await
            .unwrap();

        let mut saw_input = false;
        let mut saw_channel_request = false;
        let ev_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while (!saw_input || !saw_channel_request) && tokio::time::Instant::now() < ev_deadline {
            if let Ok(Some(ev)) =
                tokio::time::timeout(Duration::from_millis(500), events_rx.recv()).await
            {
                match ev {
                    HostEvent::Input {
                        lease,
                        sequence,
                        events,
                    } => {
                        assert_eq!(lease, "lease-test");
                        assert_eq!(sequence, 7);
                        assert_eq!(events.len(), 1);
                        saw_input = true;
                    }
                    HostEvent::ChannelRequest { lease, id, .. } => {
                        assert_eq!(lease, "lease-test");
                        assert_eq!(id, "hb-1");
                        host.send_channel_reply(
                            "lease-test",
                            json!({"type": "reply", "id": "hb-1", "ok": true, "result": {"controlling": true}}),
                        )
                        .await;
                        saw_channel_request = true;
                    }
                    _ => {}
                }
            }
        }
        assert!(saw_input, "host must receive viewer input over DataChannel");
        assert!(
            saw_channel_request,
            "host must receive channel request over DataChannel"
        );

        let reply = tokio::time::timeout(Duration::from_secs(3), reply_rx.recv())
            .await
            .expect("viewer receives channel reply")
            .expect("reply payload");
        assert_eq!(reply.get("id").and_then(Value::as_str), Some("hb-1"));
        assert_eq!(reply.get("ok").and_then(Value::as_bool), Some(true));

        move_dc
            .send_text(
                json!({
                    "sequence": 1, "after": 7, "events": [{"kind":"move","x":0.25,"y":0.5}]
                })
                .to_string(),
            )
            .await
            .unwrap();
        let moved = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(event) = events_rx.recv().await {
                if let HostEvent::PointerMove {
                    lease,
                    sequence,
                    events,
                } = event
                {
                    return (lease, sequence, events);
                }
            }
            panic!("missing pointer movement");
        })
        .await
        .unwrap();
        assert_eq!(
            moved,
            (
                "lease-test".into(),
                1,
                vec![json!({"kind":"move","x":0.25,"y":0.5})]
            )
        );
        let stale = Arc::new(AtomicBool::new(false));
        fail_session(&failure_tx, &stale, "stale-session");
        host.handle_failure(failures.try_recv().unwrap()).await;
        assert!(host.sessions.contains_key("lease-test"));
        assert!(host.video_stats("different-lease").await.is_null());
        let stats = host.video_stats("lease-test").await;
        assert_eq!(stats["directUhdFrames"], 0);
        assert_eq!(stats["hd60"], false);
        assert_eq!(stats["pid"], std::process::id());
        let session = Arc::clone(&host.sessions.get("lease-test").unwrap().stopped);
        let (task_started_tx, task_started_rx) = tokio::sync::oneshot::channel();
        let (task_ended_tx, task_ended_rx) = tokio::sync::oneshot::channel::<()>();
        host.sessions.get("lease-test").unwrap().tasks.lock().await.push(tokio::spawn(async move {
            let _ = task_started_tx.send(());
            std::future::pending::<()>().await;
            let _ = task_ended_tx.send(());
        }));
        task_started_rx.await.unwrap();
        fail_session(&failure_tx, &session, "failed");
        fail_session(&failure_tx, &session, "duplicate");
        host.handle_failure(failures.try_recv().unwrap()).await;
        assert!(failures.try_recv().is_err());
        assert!(host.sessions.is_empty());
        assert!(host.video_stats("lease-test").await.is_null());
        assert!(task_ended_rx.await.is_err());
        assert!(matches!(
            std::iter::from_fn(|| events_rx.try_recv().ok()).last(),
            Some(HostEvent::Stopped { lease, reason }) if lease == "lease-test" && reason == "failed"
        ));
        let _ = viewer_pc.close().await;
    }

    #[tokio::test]
    async fn concurrent_multi_display_leases_stream_and_stop_independently() {
        let (events_tx, _events_rx) = mpsc::unbounded_channel();
        let (failure_tx, mut _failures) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx);

        let make_viewer_offer = || async {
            let mut m = MediaEngine::default();
            m.register_default_codecs().unwrap();
            let api = APIBuilder::new()
                .with_media_engine(m)
                .with_setting_engine(IceMode::current().settings())
                .build();
            let pc = Arc::new(
                api.new_peer_connection(RTCConfiguration {
                    bundle_policy: RTCBundlePolicy::MaxBundle,
                    ..Default::default()
                })
                .await
                .unwrap(),
            );
            pc.add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
            let dc = pc.create_data_channel("input-v1", None).await.unwrap();
            let (open_tx, open_rx) = tokio::sync::oneshot::channel();
            let open_tx = Arc::new(tokio::sync::Mutex::new(Some(open_tx)));
            dc.on_open(Box::new(move || {
                let open_tx = Arc::clone(&open_tx);
                Box::pin(async move {
                    if let Some(tx) = open_tx.lock().await.take() {
                        let _ = tx.send(());
                    }
                })
            }));
            let offer = pc.create_offer(None).await.unwrap();
            let mut gather = pc.gathering_complete_promise().await;
            pc.set_local_description(offer).await.unwrap();
            let _ = gather.recv().await;
            let sdp = pc.local_description().await.unwrap().sdp;
            (pc, sdp, open_rx)
        };

        let (viewer_a, sdp_a, open_a) = make_viewer_offer().await;
        let (viewer_b, sdp_b, open_b) = make_viewer_offer().await;

        let answer_a = host
            .handle_offer(
                "lease-display-1".to_string(),
                Some("attempt-a".to_string()),
                sdp_a,
                vec![],
                false,
                VideoSettings {
                    fps: 15,
                    quality: "saver".to_string(),
                    audio: false,
                },
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: false,
                }),
            )
            .await
            .expect("first display offer succeeds");
        let answer_b = host
            .handle_offer(
                "lease-display-2".to_string(),
                Some("attempt-b".to_string()),
                sdp_b,
                vec![],
                false,
                VideoSettings {
                    fps: 15,
                    quality: "saver".to_string(),
                    audio: false,
                },
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: false,
                }),
            )
            .await
            .expect("second display offer succeeds");

        assert!(answer_a.contains("m=video"));
        assert!(answer_b.contains("m=video"));
        viewer_a
            .set_remote_description(RTCSessionDescription::answer(answer_a).unwrap())
            .await
            .unwrap();
        viewer_b
            .set_remote_description(RTCSessionDescription::answer(answer_b).unwrap())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(8), open_a)
            .await
            .expect("first display DataChannel opens")
            .expect("open signal");
        tokio::time::timeout(Duration::from_secs(8), open_b)
            .await
            .expect("second display DataChannel opens")
            .expect("open signal");

        assert_eq!(host.sessions.len(), 2);
        assert!(host.sessions.contains_key("lease-display-1"));
        assert!(host.sessions.contains_key("lease-display-2"));
        assert!(!host.video_stats("lease-display-1").await.is_null());
        assert!(!host.video_stats("lease-display-2").await.is_null());

        host.stop(Some("lease-display-1"), "stopped").await;
        assert_eq!(host.sessions.len(), 1);
        assert!(!host.sessions.contains_key("lease-display-1"));
        assert!(host.sessions.contains_key("lease-display-2"));
        assert!(host.video_stats("lease-display-1").await.is_null());
        assert!(!host.video_stats("lease-display-2").await.is_null());

        host.stop(Some("lease-display-2"), "stopped").await;
        assert!(host.sessions.is_empty());

        let _ = viewer_a.close().await;
        let _ = viewer_b.close().await;
    }

    #[test]
    fn rtcp_keyframe_gate_throttles_bursts_to_min_interval() {
        let mut gate = RtcpKeyframeGate::default();
        let start = std::time::Instant::now();
        assert!(gate.allow(start));
        assert!(gate.pending_deadline().is_none());
        assert!(!gate.allow(start + Duration::from_millis(100)));
        assert_eq!(
            gate.pending_deadline(),
            Some(start + RTCP_KEYFRAME_MIN_INTERVAL)
        );
        assert!(!gate.allow(start + Duration::from_millis(599)));
        assert_eq!(
            gate.pending_deadline(),
            Some(start + RTCP_KEYFRAME_MIN_INTERVAL)
        );
        assert!(gate.allow(start + Duration::from_millis(600)));
        assert!(gate.pending_deadline().is_none());
        assert!(!gate.allow(start + Duration::from_millis(900)));
        assert_eq!(
            gate.pending_deadline(),
            Some(start + Duration::from_millis(1200))
        );
        assert!(gate.allow(start + Duration::from_millis(1200)));
        assert!(gate.pending_deadline().is_none());
    }

    #[test]
    fn rtcp_keyframe_gate_coalesces_suppressed_requests_into_single_trailing_fire() {
        let mut gate = RtcpKeyframeGate::default();
        let start = std::time::Instant::now();
        assert!(gate.allow(start));
        assert!(!gate.take_due(start + Duration::from_millis(600)));

        assert!(!gate.allow(start + Duration::from_millis(150)));
        assert!(!gate.allow(start + Duration::from_millis(450)));
        assert_eq!(
            gate.pending_deadline(),
            Some(start + RTCP_KEYFRAME_MIN_INTERVAL)
        );

        assert!(!gate.take_due(start + Duration::from_millis(599)));
        assert_eq!(
            gate.pending_deadline(),
            Some(start + RTCP_KEYFRAME_MIN_INTERVAL)
        );

        assert!(gate.take_due(start + Duration::from_millis(600)));
        assert!(gate.pending_deadline().is_none());
        assert!(!gate.take_due(start + Duration::from_millis(600)));

        assert!(!gate.allow(start + Duration::from_millis(610)));
        assert_eq!(
            gate.pending_deadline(),
            Some(start + Duration::from_millis(1200))
        );

        gate.clear_pending();
        assert!(gate.pending_deadline().is_none());
        assert!(!gate.take_due(start + Duration::from_millis(1200)));
        assert!(!gate.allow(start + Duration::from_millis(700)));
        assert_eq!(
            gate.pending_deadline(),
            Some(start + Duration::from_millis(1200))
        );
    }

    #[test]
    fn mac_h264_profile_matches_negotiated_fmtp() {
        assert_eq!(
            mac_h264_profile_for_fmtp(Some(H264_HIGH_FMTP)),
            crate::mac_capture::MacH264Profile::High
        );
        assert_eq!(
            mac_h264_profile_for_fmtp(Some(H264_CONSTRAINED_HIGH_FMTP)),
            crate::mac_capture::MacH264Profile::ConstrainedHigh
        );
        assert_eq!(
            mac_h264_profile_for_fmtp(None),
            crate::mac_capture::MacH264Profile::Baseline
        );
    }

    #[test]
    fn preferred_h264_high_fmtp_matches_offered_high_and_falls_back_to_baseline() {
        let make_offer = |body: &str| {
            RTCSessionDescription::offer(format!(
                "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n{body}"
            ))
            .unwrap()
        };
        let chromium = make_offer(
            "m=video 9 UDP/TLS/RTP/SAVPF 96 98 100\r\n\
             a=rtpmap:96 H264/90000\r\n\
             a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f\r\n\
             a=rtpmap:98 H264/90000\r\n\
             a=fmtp:98 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f\r\n\
             a=rtpmap:100 H264/90000\r\n\
             a=fmtp:100 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f\r\n",
        );
        assert_eq!(preferred_h264_high_fmtp(&chromium), Some(H264_HIGH_FMTP));

        let ios = make_offer(
            "m=video 9 UDP/TLS/RTP/SAVPF 96 98\r\n\
             a=rtpmap:96 H264/90000\r\n\
             a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640C1F\r\n\
             a=rtpmap:98 H264/90000\r\n\
             a=fmtp:98 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f\r\n",
        );
        assert_eq!(
            preferred_h264_high_fmtp(&ios),
            Some(H264_CONSTRAINED_HIGH_FMTP)
        );

        let baseline_only = make_offer(
            "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n\
             a=rtpmap:96 H264/90000\r\n\
             a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f\r\n",
        );
        assert_eq!(preferred_h264_high_fmtp(&baseline_only), None);

        let mode_zero_high = make_offer(
            "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n\
             a=rtpmap:96 H264/90000\r\n\
             a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=64001f\r\n",
        );
        assert_eq!(preferred_h264_high_fmtp(&mode_zero_high), None);
    }

    #[tokio::test]
    async fn constrained_high_h264_negotiates_with_twcc_and_pli() {
        let mut viewer_me = MediaEngine::default();
        viewer_me.register_default_codecs().unwrap();
        register_constrained_high_h264(&mut viewer_me).unwrap();
        let viewer_reg = register_default_interceptors(Registry::new(), &mut viewer_me).unwrap();
        let viewer_pc = APIBuilder::new()
            .with_media_engine(viewer_me)
            .with_interceptor_registry(viewer_reg)
            .build()
            .new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap();
        viewer_pc
            .add_transceiver_from_kind(RTPCodecType::Video, None)
            .await
            .unwrap();
        let offer = viewer_pc.create_offer(None).await.unwrap();
        viewer_pc.set_local_description(offer.clone()).await.unwrap();

        let mut host_me = MediaEngine::default();
        host_me.register_default_codecs().unwrap();
        register_constrained_high_h264(&mut host_me).unwrap();
        let host_reg = register_default_interceptors(Registry::new(), &mut host_me).unwrap();
        let host_pc = APIBuilder::new()
            .with_media_engine(host_me)
            .with_interceptor_registry(host_reg)
            .build()
            .new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap();
        let track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_H264.to_owned(),
                clock_rate: 90_000,
                sdp_fmtp_line: H264_CONSTRAINED_HIGH_FMTP.to_owned(),
                ..Default::default()
            },
            "video".to_owned(),
            "stream".to_owned(),
        ));
        host_pc
            .add_track(track as Arc<dyn TrackLocal + Send + Sync>)
            .await
            .unwrap();
        host_pc.set_remote_description(offer).await.unwrap();
        let answer = host_pc.create_answer(None).await.unwrap();
        assert!(answer.sdp.contains("profile-level-id=640c32"));
        assert!(answer.sdp.contains("transport-cc"));
        assert!(answer.sdp.contains("nack pli"));
        let _ = host_pc.close().await;
        let _ = viewer_pc.close().await;
    }

    #[tokio::test]
    async fn loopback_webrtc_opus_audio_streams_when_requested_and_supported() {
        let (events_tx, _events_rx) = mpsc::unbounded_channel();
        let (failure_tx, _failures) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx);

        let mut viewer_me = MediaEngine::default();
        viewer_me.register_default_codecs().unwrap();
        let mut viewer_reg = Registry::new();
        viewer_reg = register_default_interceptors(viewer_reg, &mut viewer_me).unwrap();
        let viewer_api = APIBuilder::new()
            .with_media_engine(viewer_me)
            .with_interceptor_registry(viewer_reg)
            .with_setting_engine(IceMode::current().settings())
            .build();
        let viewer_pc = Arc::new(
            viewer_api
                .new_peer_connection(RTCConfiguration {
                    bundle_policy: RTCBundlePolicy::MaxBundle,
                    ..Default::default()
                })
                .await
                .unwrap(),
        );
        let _dc = viewer_pc.create_data_channel("input-v1", None).await.unwrap();
        viewer_pc
            .add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
        viewer_pc
            .add_transceiver_from_kind(
                RTPCodecType::Audio,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();

        let (audio_tx, mut audio_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        viewer_pc.on_track(Box::new(move |track, _, _| {
            let audio_tx = audio_tx.clone();
            Box::pin(async move {
                if track.kind() != RTPCodecType::Audio {
                    return;
                }
                let mut buf = vec![0u8; 4096];
                for _ in 0..8 {
                    if let Ok((pkt, _)) = track.read(&mut buf).await {
                        let _ = audio_tx.send(pkt.payload.to_vec());
                    }
                }
            })
        }));

        let offer = viewer_pc.create_offer(None).await.unwrap();
        let mut gather = viewer_pc.gathering_complete_promise().await;
        viewer_pc.set_local_description(offer).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), gather.recv())
            .await
            .expect("viewer ICE gathering timed out");
        let offer_sdp = viewer_pc.local_description().await.unwrap().sdp;

        let answer_sdp = host
            .handle_offer(
                "lease-audio-test".to_string(),
                None,
                offer_sdp.clone(),
                vec![],
                false,
                VideoSettings {
                    fps: 15,
                    quality: "auto".to_string(),
                    audio: true,
                },
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: true,
                }),
            )
            .await
            .expect("host creates audio answer");

        let audio_section = answer_sdp
            .split("m=audio")
            .nth(1)
            .and_then(|rest| rest.split("m=").next())
            .expect("answer contains m=audio section");
        assert!(
            audio_section.contains("a=sendonly"),
            "supported audio must be answered as a=sendonly: {audio_section}"
        );
        assert!(
            audio_section.contains("cindy-desktop-stream"),
            "audio track must share cindy-desktop-stream msid with video: {audio_section}"
        );

        let answer = RTCSessionDescription::answer(answer_sdp).unwrap();
        viewer_pc.set_remote_description(answer).await.unwrap();

        let mut decoder = rusty_opus::OpusDecoder::new(
            crate::audio_encoder::AUDIO_SAMPLE_RATE as i32,
            crate::audio_encoder::AUDIO_CHANNELS,
        )
        .unwrap();
        let mut pcm = vec![0.0_f32; crate::audio_encoder::AUDIO_FRAME_FLOATS];
        let mut decoded_packets = 0usize;
        let mut max_rms = 0.0_f32;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        while decoded_packets < 5 && tokio::time::Instant::now() < deadline {
            if let Ok(Some(payload)) =
                tokio::time::timeout(Duration::from_millis(500), audio_rx.recv()).await
            {
                let samples = decoder
                    .decode(&payload, crate::audio_encoder::AUDIO_FRAME_SAMPLES, &mut pcm)
                    .expect("decode received Opus RTP payload");
                assert_eq!(samples, crate::audio_encoder::AUDIO_FRAME_SAMPLES);
                let energy: f32 = pcm.iter().map(|s| s * s).sum();
                max_rms = max_rms.max((energy / pcm.len() as f32).sqrt());
                decoded_packets += 1;
            }
        }
        assert!(
            decoded_packets >= 5,
            "expected at least 5 Opus audio RTP packets, got {decoded_packets}"
        );
        assert!(
            max_rms > 0.1,
            "expected audible decoded tone over WebRTC, got max_rms={max_rms}"
        );

        let disabled_answer = host
            .handle_offer(
                "lease-audio-off".to_string(),
                None,
                offer_sdp,
                vec![],
                false,
                VideoSettings {
                    fps: 15,
                    quality: "auto".to_string(),
                    audio: false,
                },
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: true,
                }),
            )
            .await
            .expect("host creates audio-disabled answer");
        let disabled_audio = disabled_answer
            .split("m=audio")
            .nth(1)
            .and_then(|rest| rest.split("m=").next())
            .expect("answer contains m=audio section");
        assert!(
            disabled_audio.contains("a=inactive"),
            "disabled audio must be answered as a=inactive: {disabled_audio}"
        );

        host.stop(None, "test-done").await;
        let _ = viewer_pc.close().await;
    }

    #[test]
    fn offered_opus_codec_validates_direction_port_and_extracts_fmtp() {
        let base_sdp = |audio_block: &str| {
            RTCSessionDescription::offer(format!(
                "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 127.0.0.1\r\na=rtpmap:96 H264/90000\r\na=recvonly\r\n{audio_block}"
            ))
            .unwrap()
        };

        assert_eq!(
            offered_opus_codec(&base_sdp(
                "m=audio 9 UDP/TLS/RTP/SAVPF 109 0\r\nc=IN IP4 127.0.0.1\r\na=mid:audio-0\r\na=recvonly\r\na=rtpmap:109 opus/48000/2\r\na=fmtp:109 minptime=20;useinbandfec=1\r\na=rtpmap:0 PCMU/8000\r\n"
            )),
            Some(OfferedOpusCodec {
                mid: Some("audio-0".to_owned()),
                payload_type: 109,
                fmtp: "minptime=20;useinbandfec=1".to_owned(),
            })
        );
        assert_eq!(
            offered_opus_codec(&base_sdp(
                "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 127.0.0.1\r\na=mid:audio-0\r\na=sendrecv\r\na=rtpmap:111 opus/48000/2\r\n"
            )),
            Some(OfferedOpusCodec {
                mid: Some("audio-0".to_owned()),
                payload_type: 111,
                fmtp: String::new(),
            })
        );
        assert_eq!(
            offered_opus_codec(&base_sdp(
                "m=audio 9 UDP/TLS/RTP/SAVPF 0 8\r\nc=IN IP4 127.0.0.1\r\na=recvonly\r\na=rtpmap:0 PCMU/8000\r\na=rtpmap:8 PCMA/8000\r\n"
            )),
            None
        );
        assert_eq!(
            offered_opus_codec(&base_sdp(
                "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 127.0.0.1\r\na=sendonly\r\na=rtpmap:111 opus/48000/2\r\n"
            )),
            None
        );
        assert_eq!(
            offered_opus_codec(&base_sdp(
                "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 127.0.0.1\r\na=inactive\r\na=rtpmap:111 opus/48000/2\r\n"
            )),
            None
        );
        assert_eq!(
            offered_opus_codec(&base_sdp(
                "m=audio 0 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 127.0.0.1\r\na=recvonly\r\na=rtpmap:111 opus/48000/2\r\n"
            )),
            None
        );
    }

    #[test]
    fn offered_opus_codec_skips_unusable_audio_sections() {
        let description = RTCSessionDescription::offer(
            "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n\
m=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 127.0.0.1\r\na=rtpmap:96 H264/90000\r\na=recvonly\r\n\
m=audio 0 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 127.0.0.1\r\na=mid:0\r\na=recvonly\r\n\
a=rtpmap:111 opus/48000/2\r\n\
m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 127.0.0.1\r\na=mid:1\r\na=inactive\r\n\
a=rtpmap:111 opus/48000/2\r\n\
m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 127.0.0.1\r\na=mid:2\r\na=sendonly\r\n\
a=rtpmap:111 opus/48000/2\r\n\
m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 127.0.0.1\r\na=mid:3\r\na=recvonly\r\n\
a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=20;useinbandfec=1\r\n"
                .to_owned(),
        )
        .unwrap();

        assert_eq!(
            offered_opus_codec(&description),
            Some(OfferedOpusCodec {
                mid: Some("3".to_owned()),
                payload_type: 111,
                fmtp: "minptime=20;useinbandfec=1".to_owned(),
            })
        );
    }

    #[tokio::test]
    async fn handle_offer_handles_non_opus_and_custom_opus_fmtp_audio_offers() {
        let (events_tx, _events_rx) = mpsc::unbounded_channel();
        let (failure_tx, _failures) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx);

        let pcmu_only_offer = {
            let mut me = MediaEngine::default();
            me.register_codec(
                webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: MIME_TYPE_H264.to_owned(),
                        clock_rate: 90_000,
                        sdp_fmtp_line: H264_BASELINE_FMTP.to_owned(),
                        ..Default::default()
                    },
                    payload_type: 102,
                    ..Default::default()
                },
                RTPCodecType::Video,
            )
            .unwrap();
            me.register_codec(
                webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: webrtc::api::media_engine::MIME_TYPE_PCMU.to_owned(),
                        clock_rate: 8_000,
                        ..Default::default()
                    },
                    payload_type: 0,
                    ..Default::default()
                },
                RTPCodecType::Audio,
            )
            .unwrap();
            let api = APIBuilder::new()
                .with_media_engine(me)
                .with_setting_engine(IceMode::current().settings())
                .build();
            let pc = api
                .new_peer_connection(RTCConfiguration {
                    bundle_policy: RTCBundlePolicy::MaxBundle,
                    ..Default::default()
                })
                .await
                .unwrap();
            let _ = pc.create_data_channel("input-v1", None).await.unwrap();
            pc.add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
            pc.add_transceiver_from_kind(
                RTPCodecType::Audio,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
            let offer = pc.create_offer(None).await.unwrap();
            let mut gather = pc.gathering_complete_promise().await;
            pc.set_local_description(offer).await.unwrap();
            let _ = tokio::time::timeout(Duration::from_secs(3), gather.recv()).await;
            let sdp = pc.local_description().await.unwrap().sdp;
            let _ = pc.close().await;
            sdp
        };

        let answer = host
            .handle_offer(
                "lease-pcmu-only".to_string(),
                None,
                pcmu_only_offer,
                vec![],
                false,
                VideoSettings {
                    fps: 15,
                    quality: "auto".to_string(),
                    audio: true,
                },
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: true,
                }),
            )
            .await
            .expect("PCMU-only offer must gracefully degrade to video-only");
        let audio_section = answer
            .split("m=audio")
            .nth(1)
            .and_then(|rest| rest.split("m=").next())
            .expect("answer contains m=audio");
        assert!(audio_section.contains("a=inactive"), "{audio_section}");

        let make_custom_opus_offer = |payload_type: u8| async move {
            let mut me = MediaEngine::default();
            me.register_codec(
                webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: MIME_TYPE_H264.to_owned(),
                        clock_rate: 90_000,
                        sdp_fmtp_line: H264_BASELINE_FMTP.to_owned(),
                        ..Default::default()
                    },
                    payload_type: 102,
                    ..Default::default()
                },
                RTPCodecType::Video,
            )
            .unwrap();
            me.register_codec(
                webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: MIME_TYPE_OPUS.to_owned(),
                        clock_rate: 48_000,
                        channels: 2,
                        sdp_fmtp_line: "minptime=20;useinbandfec=1".to_owned(),
                        ..Default::default()
                    },
                    payload_type,
                    ..Default::default()
                },
                RTPCodecType::Audio,
            )
            .unwrap();
            me.register_codec(
                webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: webrtc::api::media_engine::MIME_TYPE_PCMU.to_owned(),
                        clock_rate: 8_000,
                        ..Default::default()
                    },
                    payload_type: 0,
                    ..Default::default()
                },
                RTPCodecType::Audio,
            )
            .unwrap();
            let api = APIBuilder::new()
                .with_media_engine(me)
                .with_setting_engine(IceMode::current().settings())
                .build();
            let pc = api
                .new_peer_connection(RTCConfiguration {
                    bundle_policy: RTCBundlePolicy::MaxBundle,
                    ..Default::default()
                })
                .await
                .unwrap();
            let _ = pc.create_data_channel("input-v1", None).await.unwrap();
            pc.add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
            pc.add_transceiver_from_kind(
                RTPCodecType::Audio,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
            let offer = pc.create_offer(None).await.unwrap();
            let mut gather = pc.gathering_complete_promise().await;
            pc.set_local_description(offer).await.unwrap();
            let _ = tokio::time::timeout(Duration::from_secs(3), gather.recv()).await;
            let sdp = pc.local_description().await.unwrap().sdp;
            let _ = pc.close().await;
            sdp
        };

        for (payload_type, offer) in [
            (109, make_custom_opus_offer(109).await),
            (111, make_custom_opus_offer(111).await),
        ] {
            let custom_answer = host
                .handle_offer(
                    format!("lease-custom-opus-{payload_type}"),
                    None,
                    offer,
                    vec![],
                    false,
                    VideoSettings {
                        fps: 15,
                        quality: "auto".to_string(),
                        audio: true,
                    },
                    false,
                    false,
                    Some(VideoSourceConfig::Synthetic {
                        width: 320,
                        height: 180,
                        fps: 15,
                        audio: true,
                    }),
                )
                .await
                .expect("custom Opus fmtp must negotiate cleanly");
            let custom_audio = custom_answer
                .split("m=audio")
                .nth(1)
                .and_then(|rest| rest.split("m=").next())
                .expect("answer contains m=audio");
            assert!(custom_audio.contains("a=sendonly"), "{custom_audio}");
            assert!(custom_audio.contains("opus/48000/2"), "{custom_audio}");
            assert!(
                custom_audio.contains(&format!("a=fmtp:{payload_type} minptime=20;useinbandfec=1")),
                "{custom_audio}"
            );
        }

        host.stop(None, "test-done").await;
    }

    #[derive(Debug)]
    struct Fb1353AudioLoopback {
        answer_sections: Vec<String>,
        bindings: Vec<String>,
        first_mid: String,
        second_mid: String,
        received_packets: usize,
        received_payload_types: Vec<u8>,
        max_rms: f32,
    }

    fn fb1353_audio_sections(sdp: &str) -> Vec<String> {
        sdp.split("m=audio")
            .skip(1)
            .map(|rest| rest.split("\r\nm=").next().unwrap_or(rest).to_owned())
            .collect()
    }

    fn fb1353_audio_mids(sdp: &str) -> Vec<String> {
        fb1353_audio_sections(sdp)
            .into_iter()
            .map(|section| {
                section
                    .lines()
                    .find_map(|line| line.strip_prefix("a=mid:"))
                    .expect("audio section MID")
                    .to_owned()
            })
            .collect()
    }

    fn fb1353_replace_first_audio(sdp: &mut String, from: &str, to: &str) {
        let start = sdp.find("m=audio").expect("audio section");
        let offset = sdp[start..].find(from).expect("audio attribute");
        let begin = start + offset;
        sdp.replace_range(begin..begin + from.len(), to);
    }

    async fn fb1353_multiaudio_case(
        first_mode: &str,
        first_opus_payload_type: Option<u8>,
    ) -> Result<Fb1353AudioLoopback> {
        let (events_tx, _events_rx) = mpsc::unbounded_channel();
        let (failure_tx, _failures) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx);

        let mut viewer_me = MediaEngine::default();
        viewer_me.register_default_codecs()?;
        let viewer_reg = register_default_interceptors(Registry::new(), &mut viewer_me)?;
        let viewer_api = APIBuilder::new()
            .with_media_engine(viewer_me)
            .with_interceptor_registry(viewer_reg)
            .with_setting_engine(IceMode::current().settings())
            .build();
        let viewer_pc = Arc::new(
            viewer_api
                .new_peer_connection(RTCConfiguration {
                    bundle_policy: RTCBundlePolicy::MaxBundle,
                    ..Default::default()
                })
                .await?,
        );
        let _dc = viewer_pc.create_data_channel("input-v1", None).await?;
        viewer_pc
            .add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await?;
        let first_audio = viewer_pc
            .add_transceiver_from_kind(
                RTPCodecType::Audio,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await?;
        let second_audio = viewer_pc
            .add_transceiver_from_kind(
                RTPCodecType::Audio,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await?;
        let first_codec = if let Some(payload_type) = first_opus_payload_type {
            RTCRtpCodecParameters {
                capability: RTCRtpCodecCapability {
                    mime_type: MIME_TYPE_OPUS.to_owned(),
                    clock_rate: crate::audio_encoder::AUDIO_SAMPLE_RATE,
                    channels: crate::audio_encoder::AUDIO_CHANNELS as u16,
                    sdp_fmtp_line: "minptime=10;useinbandfec=1".to_owned(),
                    ..Default::default()
                },
                payload_type,
                ..Default::default()
            }
        } else {
            RTCRtpCodecParameters {
                capability: RTCRtpCodecCapability {
                    mime_type: webrtc::api::media_engine::MIME_TYPE_PCMU.to_owned(),
                    clock_rate: 8_000,
                    ..Default::default()
                },
                payload_type: 0,
                ..Default::default()
            }
        };
        first_audio.set_codec_preferences(vec![first_codec]).await?;
        second_audio
            .set_codec_preferences(vec![RTCRtpCodecParameters {
                capability: RTCRtpCodecCapability {
                    mime_type: MIME_TYPE_OPUS.to_owned(),
                    clock_rate: crate::audio_encoder::AUDIO_SAMPLE_RATE,
                    channels: crate::audio_encoder::AUDIO_CHANNELS as u16,
                    ..Default::default()
                },
                payload_type: 111,
                ..Default::default()
            }])
            .await?;
        if first_mode == "inactive" {
            first_audio
                .set_direction(RTCRtpTransceiverDirection::Inactive)
                .await;
        } else if first_mode == "sendonly" {
            first_audio
                .set_direction(RTCRtpTransceiverDirection::Sendonly)
                .await;
        }

        let (audio_tx, mut audio_rx) = mpsc::unbounded_channel::<(u8, Vec<u8>)>();
        viewer_pc.on_track(Box::new(move |track, _, _| {
            let audio_tx = audio_tx.clone();
            Box::pin(async move {
                if track.kind() != RTPCodecType::Audio {
                    return;
                }
                let mut buf = vec![0u8; 4096];
                for _ in 0..8 {
                    if let Ok((pkt, _)) = track.read(&mut buf).await {
                        let _ = audio_tx.send((pkt.header.payload_type, pkt.payload.to_vec()));
                    }
                }
            })
        }));

        let offer = viewer_pc.create_offer(None).await?;
        let mut gather = viewer_pc.gathering_complete_promise().await;
        viewer_pc.set_local_description(offer).await?;
        tokio::time::timeout(Duration::from_secs(3), gather.recv())
            .await
            .context("viewer ICE gathering timed out")?;
        let mut offer_sdp = viewer_pc
            .local_description()
            .await
            .ok_or_else(|| anyhow!("missing viewer offer"))?
            .sdp;
        match first_mode {
            "port0" => fb1353_replace_first_audio(&mut offer_sdp, "m=audio 9", "m=audio 0"),
            "sendonly" | "inactive" | "recvonly" => {}
            _ => return Err(anyhow!("unknown first audio mode: {first_mode}")),
        }
        let audio_mids = fb1353_audio_mids(&offer_sdp);
        let first_mid = audio_mids.first().cloned().expect("first audio MID");
        let second_mid = audio_mids.get(1).cloned().expect("second audio MID");
        let lease = format!("fb1353-multiaudio-{first_mode}");
        let answer_sdp = host
            .handle_offer(
                lease.clone(),
                None,
                offer_sdp,
                vec![],
                false,
                VideoSettings {
                    fps: 15,
                    quality: "auto".to_owned(),
                    audio: true,
                },
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: true,
                }),
            )
            .await?;
        let answer_sections = fb1353_audio_sections(&answer_sdp);
        let mut bindings = Vec::new();
        for transceiver in host
            .sessions
            .get(&lease)
            .ok_or_else(|| anyhow!("missing MediaHost session"))?
            .pc
            .get_transceivers()
            .await
            .into_iter()
            .filter(|transceiver| transceiver.kind() == RTPCodecType::Audio)
        {
            let sender_track = transceiver
                .sender()
                .await
                .track()
                .await
                .map(|track| track.id().to_owned())
                .unwrap_or_else(|| "<none>".to_owned());
            bindings.push(format!(
                "mid={} direction={:?} current={:?} sender_track={sender_track}",
                transceiver
                    .mid()
                    .map(|mid| mid.to_string())
                    .unwrap_or_else(|| "<none>".to_owned()),
                transceiver.direction(),
                transceiver.current_direction(),
            ));
        }

        viewer_pc
            .set_remote_description(RTCSessionDescription::answer(answer_sdp)?)
            .await?;
        let mut decoder = rusty_opus::OpusDecoder::new(
            crate::audio_encoder::AUDIO_SAMPLE_RATE as i32,
            crate::audio_encoder::AUDIO_CHANNELS,
        )?;
        let mut pcm = vec![0.0_f32; crate::audio_encoder::AUDIO_FRAME_FLOATS];
        let mut received_packets = 0usize;
        let mut received_payload_types = Vec::new();
        let mut max_rms = 0.0_f32;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        while received_packets < 5 && tokio::time::Instant::now() < deadline {
            if let Ok(Some((payload_type, payload))) =
                tokio::time::timeout(Duration::from_millis(500), audio_rx.recv()).await
            {
                let samples = decoder.decode(
                    &payload,
                    crate::audio_encoder::AUDIO_FRAME_SAMPLES,
                    &mut pcm,
                )?;
                assert_eq!(samples, crate::audio_encoder::AUDIO_FRAME_SAMPLES);
                let energy: f32 = pcm.iter().map(|sample| sample * sample).sum();
                max_rms = max_rms.max((energy / pcm.len() as f32).sqrt());
                received_payload_types.push(payload_type);
                received_packets += 1;
            }
        }

        host.stop(None, "test-done").await;
        let _ = viewer_pc.close().await;
        Ok(Fb1353AudioLoopback {
            answer_sections,
            bindings,
            first_mid,
            second_mid,
            received_packets,
            received_payload_types,
            max_rms,
        })
    }

    #[tokio::test]
    async fn handle_offer_uses_later_usable_audio_section() -> Result<()> {
        for first_mode in ["port0", "inactive", "sendonly", "recvonly"] {
            let result = fb1353_multiaudio_case(first_mode, None).await?;
            assert_eq!(result.answer_sections.len(), 2, "{first_mode}");
            assert_eq!(
                result
                    .answer_sections
                    .iter()
                    .filter(|section| section.contains("a=inactive"))
                    .count(),
                1,
                "{first_mode}: {:?}",
                result.answer_sections
            );
            let first_answer = result
                .answer_sections
                .iter()
                .find(|section| section.contains(&format!("a=mid:{}", result.first_mid)))
                .expect("first audio answer section");
            let second_answer = result
                .answer_sections
                .iter()
                .find(|section| section.contains(&format!("a=mid:{}", result.second_mid)))
                .expect("second audio answer section");
            assert!(
                first_answer.contains(" 0 UDP") || first_answer.contains("a=inactive"),
                "{first_mode}: first audio section must not send: {first_answer}"
            );
            assert!(
                second_answer.contains("a=sendonly"),
                "{first_mode}: second audio section must send: {second_answer}"
            );
            let first_binding = result
                .bindings
                .iter()
                .find(|binding| binding.contains(&format!("mid={}", result.first_mid)))
                .expect("first audio binding");
            let second_binding = result
                .bindings
                .iter()
                .find(|binding| binding.contains(&format!("mid={}", result.second_mid)))
                .expect("second audio binding");
            assert!(
                !first_binding.contains("sender_track=cindy-desktop-audio"),
                "{first_mode}: first audio section unexpectedly owns track: {first_binding}"
            );
            assert!(
                second_binding.contains("direction=Sendonly")
                    && second_binding.contains("sender_track=cindy-desktop-audio"),
                "{first_mode}: second audio section binding mismatch: {second_binding}"
            );
            assert_eq!(
                result
                    .answer_sections
                    .iter()
                    .filter(|section| section.contains("a=sendonly"))
                    .count(),
                1,
                "{first_mode}: {:?}",
                result.answer_sections
            );
            assert_eq!(
                result
                    .bindings
                    .iter()
                    .filter(|binding| binding.contains("sender_track=cindy-desktop-audio"))
                    .count(),
                1,
                "{first_mode}: {:?}",
                result.bindings
            );
            assert!(
                result.received_packets >= 5,
                "{first_mode} received {} packets with max_rms {}",
                result.received_packets,
                result.max_rms
            );
            assert!(
                result.max_rms > 0.1,
                "{first_mode} received a silent tone with max_rms {}",
                result.max_rms
            );
            assert!(
                result
                    .received_payload_types
                    .iter()
                    .all(|payload_type| *payload_type == 111),
                "{first_mode} received unexpected RTP payload types: {:?}",
                result.received_payload_types
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn handle_offer_keeps_selected_opus_payload_type() -> Result<()> {
        let result = fb1353_multiaudio_case("inactive", Some(109)).await?;
        assert_eq!(result.answer_sections.len(), 2);
        let first_answer = result
            .answer_sections
            .iter()
            .find(|section| section.contains(&format!("a=mid:{}", result.first_mid)))
            .expect("first audio answer section");
        let second_answer = result
            .answer_sections
            .iter()
            .find(|section| section.contains(&format!("a=mid:{}", result.second_mid)))
            .expect("second audio answer section");
        assert!(
            first_answer.contains("a=inactive") || first_answer.contains(" 0 UDP"),
            "first audio section must not send: {first_answer}"
        );
        assert!(second_answer.contains("a=sendonly"), "{second_answer}");
        assert!(second_answer.starts_with(" 9 UDP/TLS/RTP/SAVPF 111"), "{second_answer}");
        assert!(!second_answer.contains(" 109"), "{second_answer}");
        assert_eq!(
            result
                .bindings
                .iter()
                .filter(|binding| binding.contains("sender_track=cindy-desktop-audio"))
                .count(),
            1,
            "{:?}",
            result.bindings
        );
        assert!(result.received_packets >= 5, "{}", result.received_packets);
        assert!(
            result
                .received_payload_types
                .iter()
                .all(|payload_type| *payload_type == 111),
            "received unexpected RTP payload types: {:?}",
            result.received_payload_types
        );
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn h264_command_user_stop_exit_reports_capture_user_stopped_and_allows_new_session() {
        let (events_tx, mut events_rx) = mpsc::unbounded_channel();
        let (failure_tx, mut failure_rx) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx);

        let make_offer = || async {
            let mut me = MediaEngine::default();
            me.register_default_codecs().unwrap();
            let mut reg = Registry::new();
            reg = register_default_interceptors(reg, &mut me).unwrap();
            let api = APIBuilder::new()
                .with_media_engine(me)
                .with_interceptor_registry(reg)
                .with_setting_engine(IceMode::current().settings())
                .build();
            let pc = api
                .new_peer_connection(RTCConfiguration {
                    bundle_policy: RTCBundlePolicy::MaxBundle,
                    ..Default::default()
                })
                .await
                .unwrap();
            let _dc = pc.create_data_channel("input-v1", None).await.unwrap();
            pc.add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
            let offer = pc.create_offer(None).await.unwrap();
            let mut gather = pc.gathering_complete_promise().await;
            pc.set_local_description(offer).await.unwrap();
            let _ = tokio::time::timeout(Duration::from_secs(3), gather.recv()).await;
            let sdp = pc.local_description().await.unwrap().sdp;
            let _ = pc.close().await;
            sdp
        };

        let offer_sdp = make_offer().await;
        host.handle_offer(
            "lease-user-stop".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!("exit {}", crate::mac_capture::CAPTURE_USER_STOPPED_EXIT_CODE),
                ],
            }),
        )
        .await
        .expect("offer with exiting helper succeeds");

        let failure = tokio::time::timeout(Duration::from_secs(3), failure_rx.recv())
            .await
            .expect("failure arrives promptly")
            .expect("failure channel open");
        assert_eq!(failure.reason(), "capture-user-stopped");
        host.handle_failure(failure).await;

        let mut saw_user_stopped = false;
        while let Ok(event) = events_rx.try_recv() {
            if let HostEvent::Stopped { lease, reason } = event {
                if lease == "lease-user-stop" && reason == "capture-user-stopped" {
                    saw_user_stopped = true;
                }
            }
        }
        assert!(saw_user_stopped);

        host.handle_offer(
            "lease-regular-exit".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec!["-c".to_string(), "exit 5".to_string()],
            }),
        )
        .await
        .expect("new offer succeeds after user stop");

        let regular = tokio::time::timeout(Duration::from_secs(3), failure_rx.recv())
            .await
            .expect("regular failure arrives promptly")
            .expect("failure channel open");
        assert_eq!(regular.reason(), "capture-helper-exited");
        host.handle_failure(regular).await;

        let restarted_answer = host
            .handle_offer(
                "lease-restarted".to_string(),
                None,
                offer_sdp,
                vec![],
                false,
                VideoSettings::default(),
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: false,
                }),
            )
            .await
            .expect("new sharing session starts cleanly after user stop");
        assert!(restarted_answer.contains("m=video"));
        host.stop(None, "test-done").await;
    }

    #[cfg(unix)]
    async fn build_loopback_video_offer() -> String {
        let mut me = MediaEngine::default();
        me.register_default_codecs().unwrap();
        let api = APIBuilder::new()
            .with_media_engine(me)
            .with_setting_engine(IceMode::LoopbackOnly.settings())
            .build();
        let pc = api
            .new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap();
        pc.add_transceiver_from_kind(RTPCodecType::Video, None)
            .await
            .unwrap();
        let offer = pc.create_offer(None).await.unwrap();
        let mut gather = pc.gathering_complete_promise().await;
        pc.set_local_description(offer).await.unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(3), gather.recv()).await;
        let sdp = pc.local_description().await.unwrap().sdp;
        let _ = pc.close().await;
        sdp
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn startup_preview_uses_current_capture_and_never_crosses_attempts() {
        let (events_tx, mut events) = mpsc::unbounded_channel();
        let (failure_tx, _failures) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx);
        let offer = build_loopback_video_offer().await;
        host.handle_offer(
            "preview".to_owned(),
            Some("current".to_owned()),
            offer,
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "sh".into(),
                args: vec![
                    "-c".into(),
                    r#"while c=$(dd bs=1 count=1 2>/dev/null) && [ -n "$c" ]; do
                        if [ "$c" = j ]; then printf '\000\000\000\005\020\000\000\000\001\377\330\377\377\331'; fi
                    done"#.into(),
                ],
            }),
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while host.sessions["preview"].h264_stdin.lock().await.is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        for (attempt, hidden, valid) in [
            ("old", false, false),
            ("current", true, false),
            ("current", false, true),
        ] {
            host.set_viewer_hidden("preview", hidden).await;
            host.startup_preview("get".into(), "preview", attempt);
            let jpeg = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let HostEvent::Reply { id, value, .. } = events.recv().await.unwrap() {
                        assert_eq!(id, "get");
                        break value.unwrap();
                    }
                }
            })
            .await
            .unwrap();
            if valid {
                assert_eq!(jpeg, json!("/9j//9k="));
            } else {
                assert_eq!(jpeg, Value::Null);
            }
        }
        host.stop(None, "test-done").await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn h264_session_shutdown_gives_graceful_window_and_reports_late_user_stop() {
        let dir = std::env::temp_dir().join(format!(
            "cindy-peer-graceful-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("cleaned");
        let ready = dir.join("ready");
        let offer_sdp = build_loopback_video_offer().await;

        let (events_tx, mut events_rx) = mpsc::unbounded_channel();
        let (failure_tx, mut failure_rx) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx);
        host.set_capture_teardown_policy(crate::mac_capture::CaptureTeardownPolicy {
            quick_wait: Duration::from_secs(1),
            reaper_timeout: Duration::from_secs(2),
            max_reaping: 4,
        });

        host.handle_offer(
            "lease-graceful".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!(
                        "trap 'sleep 0.12; printf ok > \"{}\"; exit 0' TERM; printf ok > \"{}\"; while :; do sleep 0.05; done",
                        marker.display(),
                        ready.display()
                    ),
                ],
            }),
        )
        .await
        .expect("offer starts helper");

        for _ in 0..40 {
            if ready.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(ready.exists());
        host.stop(Some("lease-graceful"), "disconnect").await;
        assert!(marker.exists());

        let ready_late = dir.join("ready-late");
        host.set_capture_teardown_policy(crate::mac_capture::CaptureTeardownPolicy {
            quick_wait: Duration::from_millis(50),
            reaper_timeout: Duration::from_secs(2),
            max_reaping: 4,
        });
        host.handle_offer(
            "lease-late-stop".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!(
                        "trap 'sleep 0.18; exit 6' TERM; printf ok > \"{}\"; while :; do sleep 0.05; done",
                        ready_late.display()
                    ),
                ],
            }),
        )
        .await
        .expect("offer starts slow helper");

        for _ in 0..40 {
            if ready_late.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(ready_late.exists());
        let stop_started = std::time::Instant::now();
        host.stop(Some("lease-late-stop"), "disconnect").await;
        assert!(stop_started.elapsed() < Duration::from_millis(600));

        host.handle_offer(
            "lease-late-stop".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::Synthetic {
                width: 320,
                height: 180,
                fps: 15,
                audio: false,
            }),
        )
        .await
        .expect("replacement offer on same lease");
        assert!(host.sessions.contains_key("lease-late-stop"));

        let late_failure = tokio::time::timeout(Duration::from_secs(2), failure_rx.recv())
            .await
            .expect("late user-stopped failure arrives")
            .expect("failure channel open");
        assert_eq!(late_failure.reason(), "capture-user-stopped");
        host.handle_failure(late_failure).await;
        assert!(!host.sessions.contains_key("lease-late-stop"));

        let mut saw_late_user_stop = false;
        while let Ok(event) = events_rx.try_recv() {
            if let HostEvent::Stopped { lease, reason } = event {
                if lease == "lease-late-stop" && reason == "capture-user-stopped" {
                    saw_late_user_stop = true;
                }
            }
        }
        assert!(saw_late_user_stop);

        let ready1 = dir.join("reconnect-ready1");
        let cleaned1 = dir.join("reconnect-cleaned1");
        let ordered2 = dir.join("reconnect-ordered2");
        let overlap2 = dir.join("reconnect-overlap2");
        host.handle_offer(
            "lease-reconnect".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!(
                        "trap 'sleep 0.22; printf ok > \"{}\"; exit 0' TERM; printf ok > \"{}\"; while :; do sleep 0.05; done",
                        cleaned1.display(),
                        ready1.display()
                    ),
                ],
            }),
        )
        .await
        .expect("initial reconnect offer starts helper 1");
        for _ in 0..40 {
            if ready1.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(ready1.exists());
        host.handle_offer(
            "lease-reconnect".to_string(),
            None,
            offer_sdp,
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!(
                        "if [ -f \"{}\" ]; then printf ok > \"{}\"; else printf overlap > \"{}\"; fi; while :; do sleep 0.05; done",
                        cleaned1.display(),
                        ordered2.display(),
                        overlap2.display()
                    ),
                ],
            }),
        )
        .await
        .expect("replacement reconnect offer waits for draining helper");
        for _ in 0..50 {
            if ordered2.exists() || overlap2.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(cleaned1.exists());
        assert!(ordered2.exists());
        assert!(!overlap2.exists());
        host.stop(None, "test-done").await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn h264_first_frame_timeout_gates_retry_on_fast_non_user_stop_exit() {
        let dir = std::env::temp_dir().join(format!(
            "cindy-peer-timeout-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let offer_sdp = build_loopback_video_offer().await;

        let (events_tx, _events_rx) = mpsc::unbounded_channel();
        let (failure_tx, mut failure_rx) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx, failure_tx);
        host.set_h264_first_frame_budget_override(Some(Duration::from_millis(60)));
        host.set_capture_teardown_policy(crate::mac_capture::CaptureTeardownPolicy {
            quick_wait: Duration::from_millis(50),
            reaper_timeout: Duration::from_secs(2),
            max_reaping: 4,
        });

        let slow_spawns = dir.join("slow-spawns");
        let slow_cleaned = dir.join("slow-cleaned");
        host.handle_offer(
            "lease-slow-timeout".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!(
                        "printf x >> \"{}\"; trap 'sleep 0.16; printf ok > \"{}\"; exit 0' TERM; while :; do sleep 0.05; done",
                        slow_spawns.display(),
                        slow_cleaned.display()
                    ),
                ],
            }),
        )
        .await
        .expect("offer starts slow timeout helper");

        let slow_failure = tokio::time::timeout(Duration::from_secs(2), failure_rx.recv())
            .await
            .expect("slow timeout fails promptly")
            .expect("failure channel open");
        assert_eq!(slow_failure.reason(), "capture-helper-exited");
        host.handle_failure(slow_failure).await;
        for _ in 0..30 {
            if slow_cleaned.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(slow_cleaned.exists());
        assert_eq!(std::fs::read_to_string(&slow_spawns).unwrap(), "x");

        host.set_capture_teardown_policy(crate::mac_capture::CaptureTeardownPolicy {
            quick_wait: Duration::from_millis(600),
            reaper_timeout: Duration::from_secs(2),
            max_reaping: 4,
        });
        let fast_spawns = dir.join("fast-spawns");
        host.handle_offer(
            "lease-fast-timeout".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!(
                        "printf x >> \"{}\"; trap 'exit 0' TERM; while :; do sleep 0.05; done",
                        fast_spawns.display()
                    ),
                ],
            }),
        )
        .await
        .expect("offer starts fast timeout helper");

        let fast_failure = tokio::time::timeout(Duration::from_secs(2), failure_rx.recv())
            .await
            .expect("fast timeout retries and fails")
            .expect("failure channel open");
        assert_eq!(fast_failure.reason(), "capture-helper-exited");
        host.handle_failure(fast_failure).await;
        assert_eq!(std::fs::read_to_string(&fast_spawns).unwrap(), "xx");

        let user_spawns = dir.join("user-spawns");
        host.handle_offer(
            "lease-user-timeout".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!(
                        "printf x >> \"{}\"; trap 'exit 6' TERM; while :; do sleep 0.05; done",
                        user_spawns.display()
                    ),
                ],
            }),
        )
        .await
        .expect("offer starts user-stopped timeout helper");

        let user_failure = tokio::time::timeout(Duration::from_secs(2), failure_rx.recv())
            .await
            .expect("user stop fails without retry")
            .expect("failure channel open");
        assert_eq!(user_failure.reason(), "capture-user-stopped");
        host.handle_failure(user_failure).await;
        assert_eq!(std::fs::read_to_string(&user_spawns).unwrap(), "x");

        host.handle_offer(
            "lease-fast-6-replace".to_string(),
            None,
            offer_sdp.clone(),
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::H264Command {
                executable: "/bin/sh".to_string(),
                args: vec!["-c".to_string(), "exit 6".to_string()],
            }),
        )
        .await
        .expect("fast exit 6 offer succeeds");
        let fast_six_failure = tokio::time::timeout(Duration::from_secs(2), failure_rx.recv())
            .await
            .expect("fast exit 6 failure arrives")
            .expect("failure channel open");
        assert_eq!(fast_six_failure.reason(), "capture-user-stopped");

        host.handle_offer(
            "lease-fast-6-replace".to_string(),
            None,
            offer_sdp,
            vec![],
            false,
            VideoSettings::default(),
            false,
            false,
            Some(VideoSourceConfig::Synthetic {
                width: 320,
                height: 180,
                fps: 15,
                audio: false,
            }),
        )
        .await
        .expect("same-lease replacement offer succeeds before handle_failure");
        assert!(host.sessions.contains_key("lease-fast-6-replace"));
        host.handle_failure(fast_six_failure).await;
        assert!(!host.sessions.contains_key("lease-fast-6-replace"));

        host.stop(None, "test-done").await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_high_resolution_timer_keeps_short_sleeps_under_frame_budget() {
        let guard = WindowsTimerPeriod::enable().expect("winmm timeBeginPeriod(1)");
        let start = std::time::Instant::now();
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        let elapsed = start.elapsed();
        drop(guard);
        assert!(
            elapsed < Duration::from_millis(80),
            "10x 2ms sleep took {elapsed:?} instead of ~20-30ms"
        );
    }

    struct RelayTurnAuth(String);

    impl TurnAuthHandler for RelayTurnAuth {
        fn auth_handle(
            &self,
            user: &str,
            realm: &str,
            src: SocketAddr,
        ) -> std::result::Result<Vec<u8>, TurnError> {
            if !src.ip().is_loopback() || user != "viewer" || realm != "local" {
                return Err(TurnError::ErrFakeErr);
            }
            Ok(generate_auth_key(user, realm, &self.0))
        }
    }

    struct DelayedTurnConn {
        inner: Arc<dyn Conn + Send + Sync>,
        delay: Duration,
    }

    #[async_trait]
    impl Conn for DelayedTurnConn {
        async fn connect(&self, addr: SocketAddr) -> webrtc::util::Result<()> {
            self.inner.connect(addr).await
        }

        async fn recv(&self, buf: &mut [u8]) -> webrtc::util::Result<usize> {
            self.inner.recv(buf).await
        }

        async fn recv_from(
            &self,
            buf: &mut [u8],
        ) -> webrtc::util::Result<(usize, SocketAddr)> {
            self.inner.recv_from(buf).await
        }

        async fn send(&self, buf: &[u8]) -> webrtc::util::Result<usize> {
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            self.inner.send(buf).await
        }

        async fn send_to(
            &self,
            buf: &[u8],
            target: SocketAddr,
        ) -> webrtc::util::Result<usize> {
            if self.delay.is_zero() {
                return self.inner.send_to(buf, target).await;
            }
            let inner = Arc::clone(&self.inner);
            let data = buf.to_vec();
            let len = data.len();
            let delay = self.delay;
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                let _ = inner.send_to(&data, target).await;
            });
            Ok(len)
        }

        fn local_addr(&self) -> webrtc::util::Result<SocketAddr> {
            self.inner.local_addr()
        }

        fn remote_addr(&self) -> Option<SocketAddr> {
            self.inner.remote_addr()
        }

        async fn close(&self) -> webrtc::util::Result<()> {
            self.inner.close().await
        }

        fn as_any(&self) -> &(dyn std::any::Any + Send + Sync) {
            self.inner.as_any()
        }
    }

    async fn start_delayed_turn(delay: Duration) -> (TurnServer, String, String, String) {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        let password = Uuid::new_v4().to_string();
        let conn: Arc<dyn Conn + Send + Sync> = Arc::new(DelayedTurnConn {
            inner: Arc::new(socket),
            delay,
        });
        let server = TurnServer::new(ServerConfig {
            conn_configs: vec![ConnConfig {
                conn,
                relay_addr_generator: Box::new(RelayAddressGeneratorStatic {
                    relay_address: addr.ip(),
                    address: addr.ip().to_string(),
                    net: Arc::new(Net::new(None)),
                }),
            }],
            realm: "local".to_string(),
            auth_handler: Arc::new(RelayTurnAuth(password.clone())),
            channel_bind_timeout: Default::default(),
            alloc_close_notify: None,
        })
        .await
        .unwrap();
        (
            server,
            format!("turn:{addr}?transport=udp"),
            "viewer".to_string(),
            password,
        )
    }

    #[tokio::test]
    async fn relay_only_ice_connects_through_delayed_turn() {
        let (viewer_turn, viewer_turn_url, viewer_turn_user, viewer_turn_pass) =
            start_delayed_turn(Duration::ZERO).await;
        let (host_turn, host_turn_url, host_turn_user, host_turn_pass) =
            start_delayed_turn(Duration::from_millis(150)).await;
        let (events_tx, _events_rx) = mpsc::unbounded_channel();
        let (failure_tx, _failures) = mpsc::unbounded_channel();
        let mut host = MediaHost {
            ice_mode: IceMode::Normal,
            events_tx,
            failure_tx,
            capture_reaper: Arc::new(crate::mac_capture::CaptureReaper::new(
                crate::mac_capture::CaptureTeardownPolicy::default(),
            )),
            h264_first_frame_budget_override: None,
            sessions: HashMap::new(),
        };

        let mut viewer_me = MediaEngine::default();
        viewer_me.register_default_codecs().unwrap();
        let viewer_api = APIBuilder::new().with_media_engine(viewer_me).build();
        let viewer_pc = Arc::new(
            viewer_api
                .new_peer_connection(RTCConfiguration {
                    ice_servers: vec![RTCIceServer {
                        urls: vec![viewer_turn_url.clone()],
                        username: viewer_turn_user.clone(),
                        credential: viewer_turn_pass.clone(),
                        ..Default::default()
                    }],
                    ice_transport_policy: RTCIceTransportPolicy::Relay,
                    bundle_policy: RTCBundlePolicy::MaxBundle,
                    ..Default::default()
                })
                .await
                .unwrap(),
        );
        let viewer_dc = viewer_pc.create_data_channel("input-v1", None).await.unwrap();
        let (open_tx, open_rx) = tokio::sync::oneshot::channel::<()>();
        let open_tx = Arc::new(Mutex::new(Some(open_tx)));
        viewer_dc.on_open(Box::new(move || {
            let open_tx = Arc::clone(&open_tx);
            Box::pin(async move {
                if let Some(tx) = open_tx.lock().await.take() {
                    let _ = tx.send(());
                }
            })
        }));
        viewer_pc
            .add_transceiver_from_kind(
                RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: vec![],
                }),
            )
            .await
            .unwrap();
        let (packet_tx, mut packet_rx) = mpsc::unbounded_channel::<usize>();
        viewer_pc.on_track(Box::new(move |track, _, _| {
            let packet_tx = packet_tx.clone();
            Box::pin(async move {
                let mut buf = vec![0u8; 4096];
                while let Ok((packet, _)) = track.read(&mut buf).await {
                    if packet_tx.send(packet.payload.len()).is_err() {
                        break;
                    }
                }
            })
        }));

        let offer = viewer_pc.create_offer(None).await.unwrap();
        let mut viewer_gather = viewer_pc.gathering_complete_promise().await;
        viewer_pc.set_local_description(offer).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), viewer_gather.recv())
            .await
            .expect("viewer relay gathering completes");
        let offer_sdp = viewer_pc.local_description().await.unwrap().sdp;
        assert!(offer_sdp.contains("typ relay"), "offer must carry a relay candidate");

        let answer_sdp = host
            .handle_offer(
                "lease-relay".to_string(),
                None,
                offer_sdp,
                vec![IceServerConfig {
                    urls: IceUrls::Single(host_turn_url),
                    username: Some(host_turn_user),
                    credential: Some(host_turn_pass),
                }],
                true,
                VideoSettings {
                    fps: 15,
                    quality: "saver".to_string(),
                    audio: false,
                },
                false,
                false,
                Some(VideoSourceConfig::Synthetic {
                    width: 320,
                    height: 180,
                    fps: 15,
                    audio: false,
                }),
            )
            .await
            .expect("host creates relay-only answer");
        assert!(answer_sdp.contains("typ relay"), "answer must carry a relay candidate");

        viewer_pc
            .set_remote_description(RTCSessionDescription::answer(answer_sdp).unwrap())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), open_rx)
            .await
            .expect("relay-only DataChannel opens")
            .expect("open signal");
        let packet = tokio::time::timeout(Duration::from_secs(5), packet_rx.recv())
            .await
            .expect("relay-only video packet arrives")
            .expect("track packet");
        assert!(packet > 0);

        let session = host.sessions.get("lease-relay").unwrap();
        assert_eq!(
            session.pc.connection_state(),
            RTCPeerConnectionState::Connected
        );
        let stats = session.pc.get_stats().await;
        let mut local_types = HashMap::new();
        let mut remote_types = HashMap::new();
        for report in stats.reports.values() {
            if let webrtc::stats::StatsReportType::LocalCandidate(candidate) = report {
                local_types.insert(candidate.id.clone(), candidate.candidate_type);
            } else if let webrtc::stats::StatsReportType::RemoteCandidate(candidate) = report {
                remote_types.insert(candidate.id.clone(), candidate.candidate_type);
            }
        }
        let selected = stats.reports.values().find_map(|report| {
            if let webrtc::stats::StatsReportType::CandidatePair(pair) = report {
                (pair.nominated && pair.state.to_string() == "succeeded").then_some(pair)
            } else {
                None
            }
        }).expect("nominated candidate pair");
        assert_eq!(
            local_types
                .get(&selected.local_candidate_id)
                .map(|kind| kind.to_string())
                .as_deref(),
            Some("relay")
        );
        assert_eq!(
            remote_types
                .get(&selected.remote_candidate_id)
                .map(|kind| kind.to_string())
                .as_deref(),
            Some("relay")
        );

        host.stop(Some("lease-relay"), "test-done").await;
        let _ = viewer_pc.close().await;
        let _ = viewer_turn.close().await;
        let _ = host_turn.close().await;
    }

    #[test]
    fn playout_delay_policy_relaxes_on_high_rtt_or_loss_and_recovers_on_clean_low_rtt() {
        let mut policy = PlayoutDelayPolicy::new(7);
        let max_delay = policy.max_delay();
        let report = |seq: u32, total_lost: u32, jitter_ms: u32| ReceptionReport {
            ssrc: 7,
            last_sequence_number: seq,
            total_lost,
            jitter: jitter_ms * 90,
            ..Default::default()
        };
        assert_eq!(max_delay.load(Ordering::Relaxed), 0);
        policy.observe(&report(100, 0, 2), Some(20), false);
        assert_eq!(max_delay.load(Ordering::Relaxed), 0);
        policy.observe(&report(200, 0, 5), Some(180), false);
        assert_eq!(max_delay.load(Ordering::Relaxed), 36);
        policy.observe(&report(300, 0, 4), Some(25), false);
        assert_eq!(max_delay.load(Ordering::Relaxed), 36);
        policy.observe(&report(400, 0, 4), Some(25), false);
        assert_eq!(max_delay.load(Ordering::Relaxed), 0);
        policy.observe(&report(500, 2, 4), Some(18), false);
        assert_eq!(max_delay.load(Ordering::Relaxed), 8);
        policy.observe(&report(600, 2, 4), Some(18), true);
        assert_eq!(max_delay.load(Ordering::Relaxed), 8);
        policy.observe(&report(700, 2, 4), Some(18), false);
        policy.observe(&report(800, 2, 4), Some(18), false);
        assert_eq!(max_delay.load(Ordering::Relaxed), 0);
    }
}

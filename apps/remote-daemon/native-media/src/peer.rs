use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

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
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_gatherer_state::RTCIceGathererState;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::policy::bundle_policy::RTCBundlePolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTPCodecType};
use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

use crate::encoder::{H264Encoder, H264StreamFramer, SyntheticFrameGenerator};
use crate::protocol::{
    is_link_local_host_candidate, is_valid_channel_request_id, HostEvent, IceCandidateWire,
    IceReplyPayload, IceServerConfig, VideoSettings, VideoSourceConfig, CURSOR_PUSH_INTERVAL_MS,
    DISCONNECTED_GRACE_MS, ICE_BATCH_SIZE, LEGACY_GATHER_MS, MAX_CANDIDATES,
    MAX_CHANNEL_REPLY_BYTES, MAX_CONCURRENT_CHANNEL_REQUESTS, MAX_DATACHANNEL_MESSAGE_BYTES,
    MAX_INPUT_EVENTS_PER_BATCH, VIEW_PING_INTERVAL_MS,
};

async fn send_h264_child_cmd(stdin_slot: &Arc<Mutex<Option<ChildStdin>>>, cmd: u8) {
    let mut guard = stdin_slot.lock().await;
    if let Some(stdin) = guard.as_mut() {
        if stdin.write_all(&[cmd]).await.is_ok() {
            let _ = stdin.flush().await;
        }
    }
}

struct ActiveSession {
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
    data_channel: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
    pending_channel_requests: Arc<AtomicUsize>,
    disconnect_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    tasks: Arc<Mutex<Vec<JoinHandle<()>>>>,
    stopped: Arc<AtomicBool>,
}

impl ActiveSession {
    async fn shutdown(self) {
        self.stopped.store(true, Ordering::SeqCst);
        let _ = self.h264_stdin.lock().await.take();
        if let Some(dt) = self.disconnect_task.lock().await.take() {
            dt.abort();
        }
        let handles: Vec<JoinHandle<()>> = std::mem::take(&mut *self.tasks.lock().await);
        for task in handles {
            task.abort();
        }
        if let Some(dc) = self.data_channel.lock().await.take() {
            let _ = dc.close().await;
        }
        let _ = self.pc.close().await;
    }
}

pub struct MediaHost {
    events_tx: mpsc::UnboundedSender<HostEvent>,
    active: Option<ActiveSession>,
}

impl MediaHost {
    pub fn new(events_tx: mpsc::UnboundedSender<HostEvent>) -> Self {
        Self {
            events_tx,
            active: None,
        }
    }

    pub async fn stop(&mut self, lease: Option<&str>, reason: &str) {
        if let Some(current) = &self.active {
            if let Some(target) = lease {
                if current.lease != target {
                    return;
                }
            }
        }
        if let Some(session) = self.active.take() {
            let ended_lease = session.lease.clone();
            session.shutdown().await;
            let _ = self.events_tx.send(HostEvent::Stopped {
                lease: ended_lease,
                reason: reason.to_string(),
            });
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn handle_offer(
        &mut self,
        lease: String,
        attempt_id: Option<String>,
        sdp: String,
        ice_servers: Vec<IceServerConfig>,
        settings: VideoSettings,
        cursor_overlay: bool,
        background: bool,
        video_source: Option<VideoSourceConfig>,
    ) -> Result<String> {
        if let Some(previous) = self.active.take() {
            previous.shutdown().await;
        }

        let mut media_engine = MediaEngine::default();
        media_engine
            .register_default_codecs()
            .context("register default codecs")?;

        let mut registry = Registry::new();
        registry = register_default_interceptors(registry, &mut media_engine)
            .context("register default interceptors")?;

        let mut setting_engine = SettingEngine::default();
        // Gate loopback ICE candidates behind test/opt-in env so WAN sessions do not
        // advertise 127.0.0.1 / ::1 candidates unnecessarily.
        if cfg!(test)
            || std::env::var("CINDY_REMOTE_MEDIA_ALLOW_LOOPBACK_ICE").as_deref() == Ok("1")
        {
            setting_engine.set_include_loopback_candidate(true);
        }

        let api = APIBuilder::new()
            .with_media_engine(media_engine)
            .with_interceptor_registry(registry)
            .with_setting_engine(setting_engine)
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
                sdp_fmtp_line:
                    "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"
                        .to_owned(),
                ..Default::default()
            },
            "cindy-desktop-video".to_owned(),
            "cindy-desktop-stream".to_owned(),
        ));

        let rtp_sender = pc
            .add_track(Arc::clone(&video_track) as Arc<dyn TrackLocal + Send + Sync>)
            .await
            .context("add H.264 video track")?;

        // Attach an optional Opus track when audio is requested so negotiation keeps the audio m-line active.
        if settings.audio {
            let audio_track = Arc::new(TrackLocalStaticSample::new(
                RTCRtpCodecCapability {
                    mime_type: MIME_TYPE_OPUS.to_owned(),
                    clock_rate: 48_000,
                    channels: 2,
                    ..Default::default()
                },
                "cindy-desktop-audio".to_owned(),
                "cindy-desktop-stream".to_owned(),
            ));
            let _ = pc
                .add_track(audio_track as Arc<dyn TrackLocal + Send + Sync>)
                .await;
        }

        let stopped = Arc::new(AtomicBool::new(false));
        let viewer_hidden = Arc::new(AtomicBool::new(false));
        let bg_flag = Arc::new(AtomicBool::new(background));
        let keyframe_needed = Arc::new(AtomicBool::new(true));
        let local_candidates = Arc::new(Mutex::new(Vec::<IceCandidateWire>::new()));
        let seen_remote_candidates = Arc::new(Mutex::new(HashSet::<String>::new()));
        let gathering_complete = Arc::new(AtomicBool::new(false));
        let latest_cursor = Arc::new(Mutex::new(None::<Value>));
        let h264_stdin = Arc::new(Mutex::new(None::<ChildStdin>));
        let data_channel = Arc::new(Mutex::new(None::<Arc<RTCDataChannel>>));
        let pending_channel_requests = Arc::new(AtomicUsize::new(0));
        let encoder = Arc::new(Mutex::new(H264Encoder::new(
            settings.target_bitrate_bps(background),
            settings.effective_fps(background),
        )));
        let shared_settings = Arc::new(Mutex::new(settings.clone()));
        let disconnect_task: Arc<Mutex<Option<JoinHandle<()>>>> = Arc::new(Mutex::new(None));
        let tasks: Arc<Mutex<Vec<JoinHandle<()>>>> = Arc::new(Mutex::new(Vec::new()));

        // Watch RTCP packets from the viewer (PLI/FIR) so we immediately produce an IDR keyframe.
        {
            let encoder_ref = Arc::clone(&encoder);
            let h264_stdin_ref = Arc::clone(&h264_stdin);
            let keyframe_ref = Arc::clone(&keyframe_needed);
            let stopped_ref = Arc::clone(&stopped);
            let events_tx = self.events_tx.clone();
            let lease_ref = lease.clone();
            tasks.lock().await.push(tokio::spawn(async move {
                while !stopped_ref.load(Ordering::SeqCst) {
                    match rtp_sender.read_rtcp().await {
                        Ok((packets, _)) => {
                            let mut needs_idr = false;
                            for pkt in packets {
                                if pkt.as_any().downcast_ref::<PictureLossIndication>().is_some()
                                    || pkt.as_any().downcast_ref::<FullIntraRequest>().is_some()
                                {
                                    needs_idr = true;
                                }
                            }
                            if needs_idr {
                                keyframe_ref.store(true, Ordering::SeqCst);
                                encoder_ref.lock().await.request_keyframe();
                                send_h264_child_cmd(&h264_stdin_ref, b'k').await;
                                let _ = events_tx.send(HostEvent::KeyframeNeeded {
                                    lease: lease_ref.clone(),
                                });
                            }
                        }
                        Err(_) => break,
                    }
                }
            }));
        }

        // Collect local trickle ICE candidates with link-local filtering and 128-candidate cap.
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

        // Connection state tracking with 5s transient disconnect grace window.
        {
            let events_tx = self.events_tx.clone();
            let lease_ref = lease.clone();
            let stopped_ref = Arc::clone(&stopped);
            let pc_weak = Arc::downgrade(&pc);
            let encoder_ref = Arc::clone(&encoder);
            let h264_stdin_ref = Arc::clone(&h264_stdin);
            let disconnect_task = Arc::clone(&disconnect_task);
            pc.on_peer_connection_state_change(Box::new(move |state| {
                let events_tx = events_tx.clone();
                let lease_ref = lease_ref.clone();
                let stopped_ref = Arc::clone(&stopped_ref);
                let pc_weak = pc_weak.clone();
                let encoder_ref = Arc::clone(&encoder_ref);
                let h264_stdin_ref = Arc::clone(&h264_stdin_ref);
                let disconnect_task = Arc::clone(&disconnect_task);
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
                            handle.abort();
                        }
                        // Force an immediate keyframe as soon as DTLS/SRTP becomes active so
                        // viewers render their first frame in <100ms without waiting for PLI.
                        encoder_ref.lock().await.request_keyframe();
                        send_h264_child_cmd(&h264_stdin_ref, b'k').await;
                        let _ = events_tx.send(HostEvent::KeyframeNeeded {
                            lease: lease_ref.clone(),
                        });
                    } else if state == RTCPeerConnectionState::Disconnected {
                        let mut guard = disconnect_task.lock().await;
                        if guard.is_none() {
                            let events_tx_inner = events_tx.clone();
                            let lease_inner = lease_ref.clone();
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
                                        stopped_inner.store(true, Ordering::SeqCst);
                                        let _ = pc_ref.close().await;
                                        let _ = events_tx_inner.send(HostEvent::Stopped {
                                            lease: lease_inner,
                                            reason: "disconnected-timeout".to_string(),
                                        });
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
                        stopped_ref.store(true, Ordering::SeqCst);
                        let _ = events_tx.send(HostEvent::Stopped {
                            lease: lease_ref,
                            reason: label.to_string(),
                        });
                    }
                })
            }));
        }

        // Wire incoming `input-v1` DataChannel with exact Cindy viewer wire parity.
        {
            let events_tx = self.events_tx.clone();
            let lease_ref = lease.clone();
            let stopped_ref = Arc::clone(&stopped);
            let data_channel_slot = Arc::clone(&data_channel);
            let pending_reqs = Arc::clone(&pending_channel_requests);
            let latest_cursor_ref = Arc::clone(&latest_cursor);
            let encoder_ref = Arc::clone(&encoder);
            let h264_stdin_ref = Arc::clone(&h264_stdin);
            let tasks_dc = Arc::clone(&tasks);
            pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
                let events_tx = events_tx.clone();
                let lease_ref = lease_ref.clone();
                let stopped_ref = Arc::clone(&stopped_ref);
                let data_channel_slot = Arc::clone(&data_channel_slot);
                let pending_reqs = Arc::clone(&pending_reqs);
                let latest_cursor_ref = Arc::clone(&latest_cursor_ref);
                let encoder_ref = Arc::clone(&encoder_ref);
                let h264_stdin_ref = Arc::clone(&h264_stdin_ref);
                let tasks_dc = Arc::clone(&tasks_dc);
                Box::pin(async move {
                    if dc.label() != "input-v1" || stopped_ref.load(Ordering::SeqCst) {
                        let _ = dc.close().await;
                        return;
                    }
                    if let Some(prev_dc) = data_channel_slot.lock().await.replace(Arc::clone(&dc)) {
                        let _ = prev_dc.close().await;
                    }
                    let challenge_slot: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));

                    // Start viewPing + optional cursor push once open.
                    {
                        let dc_open = Arc::clone(&dc);
                        let challenge_open = Arc::clone(&challenge_slot);
                        let stopped_open = Arc::clone(&stopped_ref);
                        let cursor_open = Arc::clone(&latest_cursor_ref);
                        let encoder_open = Arc::clone(&encoder_ref);
                        let h264_stdin_open = Arc::clone(&h264_stdin_ref);
                        let events_open = events_tx.clone();
                        let lease_open = lease_ref.clone();
                        let tasks_open = Arc::clone(&tasks_dc);
                        dc.on_open(Box::new(move || {
                            let dc_open = Arc::clone(&dc_open);
                            let challenge_open = Arc::clone(&challenge_open);
                            let stopped_open = Arc::clone(&stopped_open);
                            let cursor_open = Arc::clone(&cursor_open);
                            let encoder_open = Arc::clone(&encoder_open);
                            let h264_stdin_open = Arc::clone(&h264_stdin_open);
                            let events_open = events_open.clone();
                            let lease_open = lease_open.clone();
                            let tasks_open = Arc::clone(&tasks_open);
                            Box::pin(async move {
                                encoder_open.lock().await.request_keyframe();
                                send_h264_child_cmd(&h264_stdin_open, b'k').await;
                                let _ = events_open.send(HostEvent::KeyframeNeeded {
                                    lease: lease_open,
                                });

                                // Periodic viewPing heartbeat challenge (2s, 1 outstanding at a time).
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

                                // Periodic cursor updates when cursorOverlay is enabled (up to 20Hz).
                                if cursor_overlay {
                                    let dc_cursor = Arc::clone(&dc_open);
                                    let stopped_cursor = Arc::clone(&stopped_open);
                                    let cursor_handle = tokio::spawn(async move {
                                        let mut last_sent = String::new();
                                        let mut ticker = tokio::time::interval(
                                            Duration::from_millis(CURSOR_PUSH_INTERVAL_MS),
                                        );
                                        while !stopped_cursor.load(Ordering::SeqCst) {
                                            ticker.tick().await;
                                            if stopped_cursor.load(Ordering::SeqCst) {
                                                break;
                                            }
                                            let snapshot = cursor_open.lock().await.clone();
                                            let Some(cursor_val) = snapshot else {
                                                continue;
                                            };
                                            let serialized = json!({
                                                "type": "cursor",
                                                "cursor": cursor_val,
                                            })
                                            .to_string();
                                            if serialized != last_sent {
                                                if dc_cursor.send_text(serialized.clone()).await.is_err() {
                                                    break;
                                                }
                                                last_sent = serialized;
                                            }
                                        }
                                    });
                                    tasks_open.lock().await.push(cursor_handle);
                                }
                            })
                        }));
                    }

                    // Handle incoming messages on `input-v1`.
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
                            Box::pin(async move {
                                if stopped_msg.load(Ordering::SeqCst) || !msg.is_string {
                                    return;
                                }
                                let Ok(text) = std::str::from_utf8(&msg.data) else {
                                    return;
                                };

                                // 1. Exact viewPing challenge echo -> ViewHeartbeat.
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

                                // 2. Channel control requests (e.g. signalingContinuity heartbeat).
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

                                // 3. Ordered remote desktop input batches.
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
                                let _ = events_msg.send(HostEvent::Input {
                                    lease: lease_msg,
                                    sequence,
                                    events: events_arr.clone(),
                                });
                            })
                        }));
                    }
                })
            }));
        }

        // Set remote offer & create answer; clean up pc + spawned tasks on any failure.
        let answer_result: Result<String> = async {
            let offer = RTCSessionDescription::offer(sdp).context("parse remote offer SDP")?;
            pc.set_remote_description(offer)
                .await
                .context("set remote description")?;
            if !settings.audio {
                // Explicitly mark offered audio transceivers inactive when audio is disabled;
                // otherwise webrtc-rs answers recvonly audio as sendonly with an empty track,
                // causing browser viewers to fire an extra audio ontrack that overwrites video.srcObject.
                for t in pc.get_transceivers().await {
                    if t.kind() == RTPCodecType::Audio {
                        t.set_direction(RTCRtpTransceiverDirection::Inactive).await;
                    }
                }
            }
            let answer = pc
                .create_answer(None)
                .await
                .context("create WebRTC answer")?;
            let mut gather_complete = pc.gathering_complete_promise().await;
            pc.set_local_description(answer)
                .await
                .context("set local description")?;

            // Legacy full-SDP mode waits for candidate gathering (bounded by 5s);
            // trickle ICE returns the answer immediately.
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

        // Start optional built-in video pump (synthetic source or native H.264 child helper).
        if let Some(source) = video_source {
            match source {
                VideoSourceConfig::External => {}
                VideoSourceConfig::Synthetic { width, height, fps } => {
                    let track_ref = Arc::clone(&video_track);
                    let enc_ref = Arc::clone(&encoder);
                    let stopped_ref = Arc::clone(&stopped);
                    let hidden_ref = Arc::clone(&viewer_hidden);
                    let bg_ref = Arc::clone(&bg_flag);
                    let effective_fps = fps.clamp(5, 60);
                    tasks.lock().await.push(tokio::spawn(async move {
                        let mut gen = SyntheticFrameGenerator::new(width, height);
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
                            if let Some(nal) = encoded {
                                if !nal.is_empty() {
                                    let _ = track_ref
                                        .write_sample(&Sample {
                                            data: Bytes::from(nal),
                                            duration: frame_dur,
                                            ..Default::default()
                                        })
                                        .await;
                                }
                            }
                        }
                    }));
                }
                VideoSourceConfig::H264Command { executable, args } => {
                    let track_ref = Arc::clone(&video_track);
                    let stopped_ref = Arc::clone(&stopped);
                    let hidden_ref = Arc::clone(&viewer_hidden);
                    let cursor_ref = Arc::clone(&latest_cursor);
                    let stdin_slot = Arc::clone(&h264_stdin);
                    let events_tx = self.events_tx.clone();
                    let lease_ref = lease.clone();
                    tasks.lock().await.push(tokio::spawn(async move {
                        let Ok(mut child) = Command::new(&executable)
                            .args(&args)
                            .stdin(std::process::Stdio::piped())
                            .stdout(std::process::Stdio::piped())
                            .stderr(std::process::Stdio::null())
                            .kill_on_drop(true)
                            .spawn()
                        else {
                            if !stopped_ref.swap(true, Ordering::SeqCst) {
                                let _ = events_tx.send(HostEvent::Stopped {
                                    lease: lease_ref,
                                    reason: "capture-helper-spawn-failed".to_string(),
                                });
                            }
                            return;
                        };
                        if let Some(child_stdin) = child.stdin.take() {
                            *stdin_slot.lock().await = Some(child_stdin);
                        }
                        let Some(mut stdout) = child.stdout.take() else {
                            let _ = child.kill().await;
                            if !stopped_ref.swap(true, Ordering::SeqCst) {
                                let _ = events_tx.send(HostEvent::Stopped {
                                    lease: lease_ref,
                                    reason: "capture-helper-no-stdout".to_string(),
                                });
                            }
                            return;
                        };
                        let mut framer = H264StreamFramer::new();
                        let mut buf = vec![0u8; 64 * 1024];
                        while !stopped_ref.load(Ordering::SeqCst) {
                            match stdout.read(&mut buf).await {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    let Ok(packets) = framer.push(&buf[..n]) else {
                                        break;
                                    };
                                    for pkt in packets {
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
                                        let _ = track_ref
                                            .write_sample(&Sample {
                                                data: Bytes::from(pkt.payload),
                                                duration: Duration::from_millis(u64::from(
                                                    pkt.duration_ms,
                                                )),
                                                ..Default::default()
                                            })
                                            .await;
                                    }
                                }
                            }
                        }
                        let _ = stdin_slot.lock().await.take();
                        let _ = child.kill().await;
                        if !stopped_ref.swap(true, Ordering::SeqCst) {
                            let _ = events_tx.send(HostEvent::Stopped {
                                lease: lease_ref,
                                reason: "capture-helper-exited".to_string(),
                            });
                        }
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
                        let track_ref = Arc::clone(&video_track);
                        let enc_ref = Arc::clone(&encoder);
                        let stopped_ref = Arc::clone(&stopped);
                        let hidden_ref = Arc::clone(&viewer_hidden);
                        let bg_ref = Arc::clone(&bg_flag);
                        let kf_ref = Arc::clone(&keyframe_needed);
                        let cursor_ref = Arc::clone(&latest_cursor);
                        let events_tx = self.events_tx.clone();
                        let lease_ref = lease.clone();
                        let effective_cursor_overlay = source_cursor_overlay || cursor_overlay;
                        let target_fps = fps.clamp(5, 60);
                        tasks.lock().await.push(tokio::spawn(async move {
                            let capturer = match crate::windows_capture::WindowsScreenCapturer::new(
                                x,
                                y,
                                width,
                                height,
                                scale_factor,
                                max_edge as i32,
                                effective_cursor_overlay,
                            ) {
                                Ok(c) => Arc::new(Mutex::new(c)),
                                Err(_) => {
                                    if !stopped_ref.swap(true, Ordering::SeqCst) {
                                        let _ = events_tx.send(HostEvent::Stopped {
                                            lease: lease_ref,
                                            reason: "windows-capture-init-failed".to_string(),
                                        });
                                    }
                                    return;
                                }
                            };
                            let mut last_hash: Option<u64> = None;
                            let mut consecutive_errors: u32 = 0;
                            while !stopped_ref.load(Ordering::SeqCst) {
                                let is_bg = bg_ref.load(Ordering::SeqCst);
                                let step_fps = if is_bg { target_fps.min(15) } else { target_fps };
                                let frame_dur = Duration::from_millis((1000 / u64::from(step_fps)).max(16));
                                if hidden_ref.load(Ordering::SeqCst) {
                                    tokio::time::sleep(Duration::from_millis(100)).await;
                                    continue;
                                }
                                let cap_clone = Arc::clone(&capturer);
                                let capture_res = tokio::task::spawn_blocking(move || {
                                    cap_clone.blocking_lock().capture()
                                })
                                .await;
                                match capture_res {
                                    Ok(Ok(frame)) => {
                                        consecutive_errors = 0;
                                        if let Some(c) = frame.cursor {
                                            *cursor_ref.lock().await = Some(c);
                                        }
                                        let force_kf = kf_ref.swap(false, Ordering::SeqCst);
                                        let (rgb, hash) =
                                            crate::windows_capture::bgra_to_rgb24_and_hash(&frame.bgra);
                                        if !force_kf && last_hash == Some(hash) {
                                            tokio::time::sleep(frame_dur).await;
                                            continue;
                                        }
                                        last_hash = Some(hash);
                                        let enc_clone = Arc::clone(&enc_ref);
                                        let w = frame.width as usize;
                                        let h = frame.height as usize;
                                        let encoded = tokio::task::spawn_blocking(move || {
                                            let mut enc = enc_clone.blocking_lock();
                                            if force_kf {
                                                enc.request_keyframe();
                                            }
                                            enc.encode_rgb(&rgb, w, h)
                                        })
                                        .await
                                        .ok()
                                        .and_then(|r| r.ok());
                                        if let Some(nal) = encoded {
                                            if !nal.is_empty() {
                                                let _ = track_ref
                                                    .write_sample(&Sample {
                                                        data: Bytes::from(nal),
                                                        duration: frame_dur,
                                                        ..Default::default()
                                                    })
                                                    .await;
                                            }
                                        }
                                    }
                                    _ => {
                                        consecutive_errors = consecutive_errors.saturating_add(1);
                                        if consecutive_errors >= 10 {
                                            if !stopped_ref.swap(true, Ordering::SeqCst) {
                                                let _ = events_tx.send(HostEvent::Stopped {
                                                    lease: lease_ref,
                                                    reason: "windows-capture-failed".to_string(),
                                                });
                                            }
                                            break;
                                        }
                                    }
                                }
                                tokio::time::sleep(frame_dur).await;
                            }
                        }));
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = (x, y, width, height, scale_factor, fps, max_edge, source_cursor_overlay);
                        if !stopped.swap(true, Ordering::SeqCst) {
                            let _ = self.events_tx.send(HostEvent::Stopped {
                                lease: lease.clone(),
                                reason: "windows-capture-unsupported".to_string(),
                            });
                        }
                    }
                }
            }
        }

        self.active = Some(ActiveSession {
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
            data_channel,
            pending_channel_requests,
            disconnect_task,
            tasks,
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
            .active
            .as_ref()
            .ok_or_else(|| anyhow!("DESKTOP_VIDEO_STOPPED"))?;
        if session.lease != lease || session.attempt_id.as_deref() != Some(attempt_id) {
            return Err(anyhow!("DESKTOP_VIDEO_STOPPED"));
        }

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
        let Some(session) = self.active.as_ref() else {
            return Ok(());
        };
        if session.lease != lease || session.stopped.load(Ordering::SeqCst) {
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
        let Some(session) = self.active.as_ref() else {
            return Ok(());
        };
        if session.lease != lease || session.stopped.load(Ordering::SeqCst) {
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
        if let Some(session) = self.active.as_ref() {
            if session.lease == lease {
                *session.latest_cursor.lock().await = Some(cursor);
            }
        }
    }

    pub async fn set_viewer_hidden(&mut self, lease: &str, hidden: bool) -> bool {
        let Some(session) = self.active.as_ref() else {
            return false;
        };
        if session.lease != lease {
            return false;
        }
        session.viewer_hidden.store(hidden, Ordering::SeqCst);
        if hidden {
            // Pause upstream native H.264 capture (e.g. cindy-macos-h264-capture) to save CPU/GPU.
            send_h264_child_cmd(&session.h264_stdin, b'p').await;
        } else {
            // Resume upstream capture AND force an immediate IDR keyframe for instant paint.
            send_h264_child_cmd(&session.h264_stdin, b'r').await;
            session.keyframe_needed.store(true, Ordering::SeqCst);
            session.encoder.lock().await.request_keyframe();
            let _ = self.events_tx.send(HostEvent::KeyframeNeeded {
                lease: lease.to_string(),
            });
        }
        true
    }

    pub async fn set_background_viewing(&mut self, lease: &str, background: bool) -> bool {
        let Some(session) = self.active.as_ref() else {
            return false;
        };
        if session.lease != lease {
            return false;
        }
        session.background.store(background, Ordering::SeqCst);
        let settings = session.settings.lock().await.clone();
        session.encoder.lock().await.reconfigure(
            settings.target_bitrate_bps(background),
            settings.effective_fps(background),
        );
        true
    }

    pub async fn send_channel_reply(&mut self, lease: &str, reply: Value) {
        let Some(session) = self.active.as_ref() else {
            return;
        };
        if session.lease != lease {
            return;
        }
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
    use webrtc::rtp_transceiver::rtp_codec::RTPCodecType;
    use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
    use webrtc::rtp_transceiver::RTCRtpTransceiverInit;

    #[tokio::test]
    async fn loopback_webrtc_h264_video_and_input_datachannel_end_to_end() {
        let (events_tx, mut events_rx) = mpsc::unbounded_channel();
        let mut host = MediaHost::new(events_tx);

        // Build a viewer PeerConnection mirroring Cindy's viewerRuntime.js.
        let mut viewer_me = MediaEngine::default();
        viewer_me.register_default_codecs().unwrap();
        let mut viewer_reg = Registry::new();
        viewer_reg = register_default_interceptors(viewer_reg, &mut viewer_me).unwrap();
        let mut viewer_se = SettingEngine::default();
        viewer_se.set_include_loopback_candidate(true);
        let viewer_api = APIBuilder::new()
            .with_media_engine(viewer_me)
            .with_interceptor_registry(viewer_reg)
            .with_setting_engine(viewer_se)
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

        let viewer_dc = viewer_pc.create_data_channel("input-v1", None).await.unwrap();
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

        let (rtp_tx, mut rtp_rx) = mpsc::unbounded_channel::<usize>();
        viewer_pc.on_track(Box::new(move |track, _, _| {
            let rtp_tx = rtp_tx.clone();
            Box::pin(async move {
                let mut buf = vec![0u8; 4096];
                for _ in 0..5 {
                    if let Ok((pkt, _)) = track.read(&mut buf).await {
                        let _ = rtp_tx.send(pkt.payload.len());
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
        let _ = tokio::time::timeout(Duration::from_secs(3), gather.recv()).await;
        let offer_sdp = viewer_pc.local_description().await.unwrap().sdp;

        let answer_sdp = host
            .handle_offer(
                "lease-test".to_string(),
                None,
                offer_sdp,
                vec![],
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
                }),
            )
            .await
            .expect("host creates answer");

        let audio_section = answer_sdp
            .split("m=audio")
            .nth(1)
            .and_then(|rest| rest.split("m=").next())
            .expect("answer contains m=audio section");
        assert!(
            audio_section.contains("a=inactive"),
            "disabled audio must be answered as a=inactive, got: {audio_section}"
        );

        viewer_pc
            .set_remote_description(RTCSessionDescription::answer(answer_sdp).unwrap())
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(8), dc_open_rx)
            .await
            .expect("DataChannel opens")
            .expect("open signal");

        // Verify real H.264 RTP packets arrive at the viewer!
        let mut received_packets = 0usize;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while received_packets < 3 && tokio::time::Instant::now() < deadline {
            if let Ok(Some(len)) =
                tokio::time::timeout(Duration::from_millis(500), rtp_rx.recv()).await
            {
                assert!(len > 0);
                received_packets += 1;
            }
        }
        assert!(
            received_packets >= 3,
            "expected at least 3 H.264 RTP packets, got {received_packets}"
        );

        // Verify viewer input arrives at host!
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

        // Verify channel request + reply round-trip (signalingContinuity heartbeat)!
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

        host.stop(Some("lease-test"), "test-complete").await;
        let _ = viewer_pc.close().await;
    }
}

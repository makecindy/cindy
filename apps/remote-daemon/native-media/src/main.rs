mod audio_encoder;
mod capture_clock;
mod encoder;
mod input_order;
mod mac_capture;
mod peer;
mod protocol;
mod video_bitrate;
mod video_fec;
mod video_feedback;
mod video_flight;
mod video_pacer;
mod video_repair;
#[cfg(target_os = "windows")]
mod windows_audio;
mod windows_capture;
#[cfg(target_os = "windows")]
mod windows_capture_wait;
#[cfg(target_os = "windows")]
mod windows_gpu;
#[cfg(target_os = "windows")]
mod windows_encoder;
#[cfg(any(target_os = "windows", test))]
mod windows_nvenc;

use std::io::Write;

use serde_json::json;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;

use crate::peer::MediaHost;
use crate::protocol::{HostCommand, HostEvent};

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn emit_event(event: &HostEvent) {
    if let Ok(line) = serde_json::to_string(event) {
        let mut stdout = std::io::stdout().lock();
        let _ = writeln!(stdout, "{line}");
        let _ = stdout.flush();
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--list-displays") {
        let displays = windows_capture::list_windows_displays();
        println!("{}", serde_json::to_string(&displays).unwrap_or_else(|_| "[]".to_string()));
        return;
    }
    if args.get(1).map(String::as_str) == Some("--snapshot") {
        let parse_i32 = |idx: usize| args.get(idx).and_then(|v| v.parse::<i32>().ok());
        let (Some(x), Some(y), Some(width), Some(height)) =
            (parse_i32(2), parse_i32(3), parse_i32(4), parse_i32(5))
        else {
            std::process::exit(2);
        };
        let mut scale_factor = 1.0_f64;
        let mut quality = 70_u8;
        let mut cursor_overlay = false;
        let mut idx = 6;
        while idx < args.len() {
            match args[idx].as_str() {
                "--cursor-overlay" => {
                    cursor_overlay = true;
                    idx += 1;
                }
                "--scale" => {
                    if let Some(val) = args.get(idx + 1).and_then(|v| v.parse::<f64>().ok()) {
                        scale_factor = val;
                    }
                    idx += 2;
                }
                "--quality" => {
                    if let Some(val) = args.get(idx + 1).and_then(|v| v.parse::<u8>().ok()) {
                        quality = val;
                    }
                    idx += 2;
                }
                _ => idx += 1,
            }
        }
        match windows_capture::snapshot_windows_display(
            x,
            y,
            width,
            height,
            scale_factor,
            cursor_overlay,
            quality,
        ) {
            Ok(line) => {
                println!("{line}");
                return;
            }
            Err(_) => std::process::exit(1),
        }
    }
    if args.iter().any(|a| a == "--check-audio") {
        #[cfg(target_os = "windows")]
        let available = windows_audio::has_default_render_endpoint();
        #[cfg(not(target_os = "windows"))]
        let available = true;
        println!("{}", json!({ "available": available }));
        if !available {
            std::process::exit(1);
        }
        return;
    }
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!(
            "{}",
            json!({
                "name": "cindy-remote-media",
                "version": VERSION,
                "codecs": ["H264", "OPUS"],
                "features": [
                    "trickleIce",
                    "dataChannel",
                    "h264Passthrough",
                    "openh264",
                    "synthetic",
                    "pliKeyframe",
                    "systemAudio"
                ]
            })
        );
        return;
    }

    let (events_tx, mut events_rx) = mpsc::unbounded_channel::<HostEvent>();
    let writer_task = tokio::spawn(async move {
        while let Some(event) = events_rx.recv().await {
            emit_event(&event);
        }
    });

    let _ = events_tx.send(HostEvent::Ready {
        version: VERSION,
        codecs: vec!["H264", "OPUS"],
        features: vec![
            "trickleIce",
            "dataChannel",
            "h264Passthrough",
            "openh264",
            "synthetic",
            "pliKeyframe",
            "systemAudio",
            "startupPreview",
        ],
    });

    let (failure_tx, mut failures) = mpsc::unbounded_channel();
    let mut host = MediaHost::new(events_tx.clone(), failure_tx);
    let stdin = tokio::io::stdin();
    let mut lines = BufReader::new(stdin).lines();

    loop {
        let line = tokio::select! {
            biased;
            Some(failure) = failures.recv() => {
                host.handle_failure(failure).await;
                continue;
            }
            line = lines.next_line() => line,
        };
        let Ok(Some(line)) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cmd: HostCommand = match serde_json::from_str(trimmed) {
            Ok(parsed) => parsed,
            Err(err) => {
                if let Ok(raw) = serde_json::from_str::<serde_json::Value>(trimmed) {
                    if let Some(id) = raw.get("id").and_then(|v| v.as_str()) {
                        let _ = events_tx.send(HostEvent::Reply {
                            id: id.to_string(),
                            ok: false,
                            value: None,
                            error: Some(format!("INVALID_COMMAND: {err}")),
                        });
                    }
                }
                continue;
            }
        };

        match cmd {
            HostCommand::StartupPreview {
                id,
                lease,
                attempt_id,
            } => {
                host.startup_preview(id, &lease, &attempt_id);
            }
            HostCommand::VideoStats { id, lease } => {
                let _ = events_tx.send(HostEvent::Reply {
                    id,
                    ok: true,
                    value: Some(host.video_stats(&lease).await),
                    error: None,
                });
            }
            HostCommand::Ping { id } => {
                let _ = events_tx.send(HostEvent::Reply {
                    id,
                    ok: true,
                    value: Some(json!("pong")),
                    error: None,
                });
            }
            HostCommand::Offer {
                id,
                lease,
                attempt_id,
                sdp,
                ice_servers,
                relay_only,
                settings,
                cursor_overlay,
                background,
                video_source,
            } => {
                match host
                    .handle_offer(
                        lease,
                        attempt_id,
                        sdp,
                        ice_servers,
                        relay_only,
                        settings,
                        cursor_overlay,
                        background,
                        video_source,
                    )
                    .await
                {
                    Ok(answer_sdp) => {
                        let _ = events_tx.send(HostEvent::Reply {
                            id,
                            ok: true,
                            value: Some(json!(answer_sdp)),
                            error: None,
                        });
                    }
                    Err(err) => {
                        let _ = events_tx.send(HostEvent::Reply {
                            id,
                            ok: false,
                            value: None,
                            error: Some(format!("DESKTOP_VIDEO_UNAVAILABLE: {err}")),
                        });
                    }
                }
            }
            HostCommand::Ice {
                id,
                lease,
                attempt_id,
                candidates,
                after,
            } => match host.handle_ice(&lease, &attempt_id, candidates, after).await {
                Ok(payload) => {
                    let _ = events_tx.send(HostEvent::Reply {
                        id,
                        ok: true,
                        value: serde_json::to_value(payload).ok(),
                        error: None,
                    });
                }
                Err(err) => {
                    let _ = events_tx.send(HostEvent::Reply {
                        id,
                        ok: false,
                        value: None,
                        error: Some(err.to_string()),
                    });
                }
            },
            HostCommand::FrameH264 {
                lease,
                data_base64,
                duration_ms,
                cursor,
            } => {
                let _ = host
                    .push_h264_frame(&lease, &data_base64, duration_ms, cursor)
                    .await;
            }
            HostCommand::FrameJpeg {
                lease,
                jpeg_base64,
                duration_ms,
                cursor,
            } => {
                let _ = host
                    .push_jpeg_frame(&lease, &jpeg_base64, duration_ms, cursor)
                    .await;
            }
            HostCommand::Cursor { lease, cursor } => {
                host.update_cursor(&lease, cursor).await;
            }
            HostCommand::ViewerHidden { id, lease, hidden } => {
                let applied = host.set_viewer_hidden(&lease, hidden).await;
                if let Some(id) = id {
                    let _ = events_tx.send(HostEvent::Reply {
                        id,
                        ok: true,
                        value: Some(json!(applied)),
                        error: None,
                    });
                }
            }
            HostCommand::BackgroundViewing {
                id,
                lease,
                background,
            } => {
                let applied = host.set_background_viewing(&lease, background).await;
                if let Some(id) = id {
                    let _ = events_tx.send(HostEvent::Reply {
                        id,
                        ok: true,
                        value: Some(json!(applied)),
                        error: None,
                    });
                }
            }
            HostCommand::ChannelReply { lease, reply } => {
                host.send_channel_reply(&lease, reply).await;
            }
            HostCommand::Stop { id, lease } => {
                host.stop(lease.as_deref(), "command-stop").await;
                if let Some(id) = id {
                    let _ = events_tx.send(HostEvent::Reply {
                        id,
                        ok: true,
                        value: Some(json!(true)),
                        error: None,
                    });
                }
            }
        }
    }

    host.stop(None, "stdin-eof").await;
    drop(host);
    drop(events_tx);
    let _ = writer_task.await;
}

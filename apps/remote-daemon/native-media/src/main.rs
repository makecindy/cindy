mod encoder;
mod peer;
mod protocol;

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
                    "pliKeyframe"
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
        ],
    });

    let mut host = MediaHost::new(events_tx.clone());
    let stdin = tokio::io::stdin();
    let mut lines = BufReader::new(stdin).lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cmd: HostCommand = match serde_json::from_str(trimmed) {
            Ok(parsed) => parsed,
            Err(err) => {
                // If an id was provided on malformed command, report a clean reply error.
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
    drop(events_tx);
    let _ = writer_task.await;
}

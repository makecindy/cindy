use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MAX_CANDIDATES: usize = 128;
pub const ICE_BATCH_SIZE: usize = 16;
pub const MAX_DATACHANNEL_MESSAGE_BYTES: usize = 32_768;
pub const MAX_CHANNEL_REPLY_BYTES: usize = 65_536;
pub const MAX_INPUT_EVENTS_PER_BATCH: usize = 64;
pub const MAX_CONCURRENT_CHANNEL_REQUESTS: usize = 8;
pub const DISCONNECTED_GRACE_MS: u64 = 5_000;
pub const LEGACY_GATHER_MS: u64 = 5_000;
pub const VIEW_PING_INTERVAL_MS: u64 = 2_000;
pub const CURSOR_PUSH_INTERVAL_MS: u64 = 50;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IceServerConfig {
    pub urls: IceUrls,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum IceUrls {
    Single(String),
    List(Vec<String>),
}

impl IceUrls {
    pub fn into_vec(self) -> Vec<String> {
        match self {
            IceUrls::Single(s) => vec![s],
            IceUrls::List(list) => list,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IceCandidateWire {
    pub candidate: String,
    pub sdp_mid: Option<String>,
    pub sdp_m_line_index: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username_fragment: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSettings {
    #[serde(default = "default_fps")]
    pub fps: u32,
    #[serde(default = "default_quality")]
    pub quality: String,
    #[serde(default)]
    pub audio: bool,
}

fn default_fps() -> u32 {
    30
}

fn default_quality() -> String {
    "auto".to_string()
}

impl Default for VideoSettings {
    fn default() -> Self {
        Self {
            fps: 30,
            quality: "auto".to_string(),
            audio: false,
        }
    }
}

impl VideoSettings {
    pub fn target_bitrate_bps(&self, background: bool) -> u32 {
        if background {
            return 1_200_000;
        }
        match self.quality.as_str() {
            "saver" => 1_800_000,
            "hd" => 8_000_000,
            _ => 4_000_000,
        }
    }

    pub fn effective_fps(&self, background: bool) -> u32 {
        let clamped = self.fps.clamp(5, 60);
        if background {
            clamped.min(15)
        } else {
            clamped
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum VideoSourceConfig {
    /// External frames pushed via `frame-h264` or `frame-jpeg` commands.
    External,
    /// Built-in deterministic animated source for automated Chromium WebRTC E2E verification.
    Synthetic {
        #[serde(default = "default_width")]
        width: u32,
        #[serde(default = "default_height")]
        height: u32,
        #[serde(default = "default_fps")]
        fps: u32,
    },
    /// Spawn a native capture helper emitting framed Annex-B H.264 on stdout (`[u32 len][u8 flags][nal...]`).
    H264Command {
        executable: String,
        #[serde(default)]
        args: Vec<String>,
    },
    /// Native Windows physical monitor capture (PerMonitorV2 GDI + cursor + stationary-frame skip).
    #[serde(rename_all = "camelCase")]
    WindowsDisplay {
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        #[serde(default = "default_scale_factor")]
        scale_factor: f64,
        #[serde(default = "default_fps")]
        fps: u32,
        #[serde(default = "default_max_edge")]
        max_edge: u32,
        #[serde(default)]
        cursor_overlay: bool,
    },
}

fn default_scale_factor() -> f64 {
    1.0
}

fn default_max_edge() -> u32 {
    2560
}

fn default_width() -> u32 {
    640
}

fn default_height() -> u32 {
    360
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum HostCommand {
    Ping {
        id: String,
    },
    Offer {
        id: String,
        lease: String,
        #[serde(rename = "attemptId")]
        attempt_id: Option<String>,
        sdp: String,
        #[serde(rename = "iceServers", default)]
        ice_servers: Vec<IceServerConfig>,
        #[serde(default)]
        settings: VideoSettings,
        #[serde(rename = "cursorOverlay", default)]
        cursor_overlay: bool,
        #[serde(default)]
        background: bool,
        #[serde(rename = "videoSource")]
        video_source: Option<VideoSourceConfig>,
    },
    Ice {
        id: String,
        lease: String,
        #[serde(rename = "attemptId")]
        attempt_id: String,
        #[serde(default)]
        candidates: Vec<IceCandidateWire>,
        #[serde(default)]
        after: usize,
    },
    FrameH264 {
        lease: String,
        #[serde(rename = "dataBase64")]
        data_base64: String,
        #[serde(rename = "durationMs", default = "default_frame_duration_ms")]
        duration_ms: u64,
        #[serde(default)]
        cursor: Option<Value>,
    },
    FrameJpeg {
        lease: String,
        #[serde(rename = "jpegBase64")]
        jpeg_base64: String,
        #[serde(rename = "durationMs", default = "default_frame_duration_ms")]
        duration_ms: u64,
        #[serde(default)]
        cursor: Option<Value>,
    },
    Cursor {
        lease: String,
        cursor: Value,
    },
    ViewerHidden {
        id: Option<String>,
        lease: String,
        hidden: bool,
    },
    BackgroundViewing {
        id: Option<String>,
        lease: String,
        background: bool,
    },
    ChannelReply {
        lease: String,
        reply: Value,
    },
    Stop {
        id: Option<String>,
        lease: Option<String>,
    },
}

fn default_frame_duration_ms() -> u64 {
    33
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IceReplyPayload {
    pub attempt_id: String,
    pub candidates: Vec<IceCandidateWire>,
    pub next: usize,
    pub complete: bool,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum HostEvent {
    Ready {
        version: &'static str,
        codecs: Vec<&'static str>,
        features: Vec<&'static str>,
    },
    Reply {
        id: String,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Input {
        lease: String,
        sequence: i64,
        events: Vec<Value>,
    },
    ChannelRequest {
        lease: String,
        id: String,
        request: Value,
    },
    ViewHeartbeat {
        lease: String,
    },
    KeyframeNeeded {
        lease: String,
    },
    ConnectionState {
        lease: String,
        state: String,
    },
    Stopped {
        lease: String,
        reason: String,
    },
}

/// Mirror `packages/device-link/src/remoteDesktopIce.ts`: filter link-local host
/// candidates (169.254.0.0/16, fe80::/10) that waste ICE check slots.
pub fn is_link_local_host_candidate(candidate: &str) -> bool {
    let parts: Vec<&str> = candidate.trim().split_whitespace().collect();
    if parts.len() < 8
        || !parts[0].starts_with("candidate:")
        || parts[6] != "typ"
        || parts[7] != "host"
    {
        return false;
    }
    let addr = parts[4].split('%').next().unwrap_or("").to_ascii_lowercase();
    let ipv4 = addr.strip_prefix("::ffff:").unwrap_or(&addr);
    let octets: Vec<&str> = ipv4.split('.').collect();
    if octets.len() == 4
        && octets[0] == "169"
        && octets[1] == "254"
        && octets[2].parse::<u8>().is_ok()
        && octets[3].parse::<u8>().is_ok()
    {
        return true;
    }
    if addr.len() >= 5 && addr.starts_with("fe") {
        let third = addr.as_bytes()[2];
        let fourth = addr.as_bytes()[3];
        let fifth = addr.as_bytes()[4];
        if matches!(third, b'8' | b'9' | b'a' | b'b')
            && fourth.is_ascii_hexdigit()
            && fifth == b':'
        {
            return true;
        }
    }
    false
}

pub fn is_valid_channel_request_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_link_local_candidates_matching_ts_contract() {
        assert!(is_link_local_host_candidate(
            "candidate:1 1 udp 2122260223 169.254.12.34 51234 typ host"
        ));
        assert!(is_link_local_host_candidate(
            "candidate:2 1 udp 2122260223 fe80::1234:5678%en0 51234 typ host"
        ));
        assert!(is_link_local_host_candidate(
            "candidate:3 1 udp 2122260223 ::ffff:169.254.1.2 51234 typ host"
        ));
        assert!(!is_link_local_host_candidate(
            "candidate:4 1 udp 2122260223 127.0.0.1 51234 typ host"
        ));
        assert!(!is_link_local_host_candidate(
            "candidate:5 1 udp 2122260223 192.168.1.50 51234 typ host"
        ));
        assert!(!is_link_local_host_candidate(
            "candidate:6 1 udp 1686052607 169.254.12.34 51234 typ srflx raddr 10.0.0.1 rport 51234"
        ));
    }

    #[test]
    fn validates_channel_request_ids() {
        assert!(is_valid_channel_request_id("req-1_abc"));
        assert!(!is_valid_channel_request_id(""));
        assert!(!is_valid_channel_request_id("bad id with spaces"));
        assert!(!is_valid_channel_request_id(&"a".repeat(65)));
    }
}

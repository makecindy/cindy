use std::{cell::RefCell, collections::{BTreeMap, BTreeSet}, net::{SocketAddr, UdpSocket}, rc::Rc, sync::{Arc, RwLock}, time::Instant};
use agent_net_core::{Config, Crypto, Endpoint, Incoming, PathAddress, Priority, RecoveryPolicy, StreamEvent};
use serde_json::{Value, json};
use crate::{bytes, crypto::NativeCrypto, encoded, text, udp_paths::{self, Credentials, Intercepted, RelayUdp, Stun, Udp}};

/// Admitted peers mirrored from JS: every device authorized in the account. 512 closed the transport of a computer in an
/// account with more (2026-11-23 review of the Desktop's move to this engine; the WASM transport has no such limit).
const MAX_PEERS: usize = 4096;
const MAX_CONNECTIONS: usize = 256;
const IO_SIZE: usize = 65_536;
const PROLOGUE: &[u8] = b"cindy/agent-net/device-link/2";
/// The same transport settings as the Desktop driver (packages/agent-net-core/wasm/src/lib.rs `init`,
/// packages/agent-net/src/transport.ts): receive up to 1400 bytes as older nodes still send them; send at most
/// 1350 bytes on the wire including what relay UDP adds, so tunnels (VPN, PPPoE) do not split packets
/// (docs/dev-rules/protocol-compatibility/agent-net-send-packet-size.md).
const MAX_PACKET_SIZE: usize = 1400;
const SEND_PACKET_SIZE: usize = 1350 - udp_paths::UP_OVERHEAD;
/// Window and send buffer are memory caps only; congestion control decides what is in flight from the measured
/// bandwidth and round trip. Interop with 128-segment peers is the core's (packages/agent-net-core/sim/results/2026-11-17-window-interop).
const SEND_WINDOW: u32 = 8192;
const SEND_BUFFER_BYTES: usize = 24 << 20;
/// Streams this side opened whose send-buffer size `poll` reports: data, control, the three session lanes and the session's
/// body streams (JS keeps at most 32, nativeTransport.ts `MAX_NATIVE_BODIES`). A stream the core retired is reported once, then
/// leaves the set.
const MAX_REPORTED_STREAMS: usize = 40;
/// What this build adds over the first native release; JS checks it before using any of them (an older
/// installed binary keeps working with newer JS, without these).
/// `stream-levels`（2026-11-22）：`openStream` 认 `level`（核心的八档，0 最急），`abandon` 放弃一条流，`buffered` 的每一项
/// 在 `[流, 缓冲字节]` 后面多两项 `[累计确认字节, 停顿毫秒]`（只读前两项的旧 JS 不受影响）。
/// `stream-retired`（2026-11-22）：`buffered` 里核心已经收回的流报一次就不再报，名额（`MAX_REPORTED_STREAMS`）留给新开的流。
/// `probe-grants`（2026-11-22）：核心回对端探测的确认带上所有流的额度。没有它的核心只带编号最小的两条，对端开的第 6 条流
/// 最初的额度没送到时一直停在 128 个分片上；JS 只在有它的引擎上用会话 v2 的正文流（nativeTransport.ts `bodies`）。
/// `path-routing`（2026-11-23）：`measure` 只验证一条路径、量它的往返，不换数据路径；`preferRelay` 让这条连接优先走中转（中转
/// 代价降到直连以下）；`poll` 里每条连接带 `probeRtts`（`[地址, 往返微秒]`）。和电脑端 WASM 传输一样供选路用（pathRouter.ts）。
/// `relay-udp-health`（2026-11-23）：中转 UDP 只通登记、不通数据时退回 WebSocket（数据静默、发出的数据不被确认、`relayStalled`
/// 报的请求超时；冷却 30 秒、5 分钟、30 分钟），`poll` 报 `relayRoute`（走 UDP 还是 WebSocket、登记往返、停用原因）与套接字的
/// `udpTraffic`。和电脑端 WASM 传输（relayUdp.ts）一致。
/// `udp-rebind`（2026-11-26）：换网（`migrate`）、UDP 发送连续报错/致命 fd 错误（`EPIPE`/`EBADF`/`ENOTSOCK`）或静默黑洞时
/// 重建底层 `UdpSocket`（不中断既有加密连接和中转通道），`Waiter` 自动跟踪新套接字，并在 `poll` 中上报 `udpPort` / `udpRebind`。
/// `relay-udp-outbound-control`（2026-11-29）：`admit` 条目支持可选 `relayUdpSend: false`，保留中转 UDP 入站接收映射
/// （`relay_links`），仅把该对端的出站数据包交给 JS（供 WebRTC DataChannel 承载），避免对端回退中转时丢包。
/// `ipv6-udp`（2026-12-01）：附带非阻塞 IPv6 UDP 套接字（`[::]:0`）与 RFC 7050 NAT64 `/96` 合成回退，
/// 在纯 IPv6 蜂窝网络与原生 IPv6 双端直连下收发 UDP，并在 `identity` / `poll` / `udpRebind` 中上报 `udpPortV6`。
const FEATURES: [&str; 13] = ["stream-buffered", "stun", "relay-udp-v2", "native-wait", "binary-io", "stream-levels", "stream-retired", "probe-grants",
    "relay-udp-health", "path-routing", "udp-rebind", "relay-udp-outbound-control", "ipv6-udp"];
/// Relayed datagrams the application still has to carry over its relay WebSocket; beyond this the oldest go (the
/// transport resends them). Only fills while the application does not poll.
const MAX_OUTBOX: usize = 1024;
/// `pump` asks to be called again at least this often: the relay UDP registration and STUN keep their own timers.
const MAX_PUMP_WAKE_MS: u64 = 250;
/// Stream writes in one `io` call; the application sends a turn's worth (at most a megabyte).
const MAX_IO_WRITES: usize = 1024;
/// Rebind timing and caps (mirrors packages/agent-net/src/transport.ts).
const NETWORK_REBIND_COOLDOWN_US: u64 = 3_000_000;
const BLACKHOLE_TIMEOUT_US: u64 = 4_000_000;
const UDP_HEALTH_POLL_US: u64 = 1_000_000;
const MAX_AUTO_REBINDS_WITHOUT_INBOUND: u32 = 2;
const AUTO_REBIND_COOLDOWNS_US: [u64; 3] = [10_000_000, 30_000_000, 120_000_000];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Address { Udp(SocketAddr), Link(u32) }
impl PathAddress for Address {
    fn same_host(&self, other: &Self) -> bool {
        matches!((self, other), (Self::Udp(a), Self::Udp(b)) if a.ip() == b.ip())
    }
    fn cost(&self) -> u8 { if matches!(self, Self::Link(_)) { 1 } else { 0 } }
}
fn address(value: &Value) -> Result<Address, &'static str> {
    if let Some(id) = value["link"].as_u64() {
        return u32::try_from(id).ok().filter(|id| *id > 0).map(Address::Link).ok_or("INVALID_ADDRESS");
    }
    let host = text(value, "address")?;
    let port = value["port"].as_u64().and_then(|port| u16::try_from(port).ok()).filter(|port| *port > 0).ok_or("INVALID_ADDRESS")?;
    let ip = host.parse().map_err(|_| "INVALID_ADDRESS")?;
    Ok(Address::Udp(SocketAddr::new(ip, port)))
}
fn address_value(address: Address) -> Value {
    match address { Address::Udp(a) => json!({"address":a.ip().to_string(),"port":a.port()}), Address::Link(id) => json!({"link":id}) }
}
fn number(command: &Value, key: &str) -> Result<u32, &'static str> {
    command[key].as_u64().and_then(|value| u32::try_from(value).ok()).ok_or("INVALID_ARGUMENT")
}

/// Host adapter only: the trusted application supplies the root-verified roster.
/// No enrollment, account token, business permission or UI policy lives here.
pub struct NativeEngine {
    crypto: NativeCrypto,
    device_id: String,
    enhanced_transport: bool,
    endpoint: Endpoint<NativeCrypto, Address>,
    admitted: Rc<RefCell<BTreeMap<[u8; 32], u32>>>,
    /// Relay link ↔ the device's tag in relay UDP packets, from the admitted peers' relay device ids.
    relay_tags: BTreeMap<u32, [u8; 8]>,
    relay_links: BTreeMap<[u8; 8], u32>,
    /// Links currently carried over a JS WebRTC overlay (`relayUdpSend: false`): excluded from relay-UDP health accounting.
    rtc_links: BTreeSet<u32>,
    relay_udp: Option<RelayUdp>,
    stun: Option<Stun>,
    local_streams: BTreeMap<u32, BTreeSet<u32>>,
    udp: Option<Udp>,
    clock: Instant,
    now: u64,
    streams: BTreeMap<u32, BTreeSet<u32>>,
    finishing: BTreeMap<u32, BTreeSet<u32>>,
    poisoned: bool,
    /// Datagrams for relay links that did not go over relay UDP, until the next `collect`.
    outbox: Vec<(u32, Vec<u8>)>,
    /// What `pump` collected for the application and `poll` has not handed over yet.
    stash: Option<Value>,
    /// The bytes of the datagrams and stream data `collect` put in a result, which names them by index (`blob`) until `poll`
    /// or `io` hands them over: as base64 in the JSON or raw after the header.
    blobs: Vec<Vec<u8>>,
    /// The connection states the application last saw (`signature`), and the same states as `state_hash` reads them.
    reported: String,
    reported_hash: u64,
    media: crate::media::MediaCrypto,
    media_http: Option<crate::media_http::MediaHttp>,
    /// Shared slot read by `Waiter`s so socket rebinds take effect on existing pump/wait threads without recreating the waiter.
    wait_slot: Arc<RwLock<WaitSlot>>,
    /// Connections that explicitly prefer relay (`preferRelay: true`), excluded from direct-collapse blackhole detection.
    prefer_relay: BTreeSet<u32>,
    /// Per-connection direct state tracked across health checks: `(was_direct, packets_received, retransmitted_segments)`.
    direct_peers: BTreeMap<u32, (bool, u64, u64)>,
    socket_opened_at: u64,
    last_udp_alive_at: Option<u64>,
    last_rebind_at: Option<u64>,
    auto_rebind_streak: u32,
    auto_rebinds_without_inbound: u32,
    direct_collapse_at: Option<u64>,
    raw_udp_inbound: u64,
    last_observed_raw_udp_inbound: u64,
    last_health_check_at: u64,
    udp_rebind_gen: u64,
    last_rebind_reason: Option<&'static str>,
}

impl NativeEngine {
    pub(crate) fn new(crypto: NativeCrypto, device_id: String, udp_enabled: bool, enhanced_transport: bool) -> Result<Self, &'static str> {
        let mut endpoint = Endpoint::new(|| u32::from_le_bytes(NativeCrypto::random()));
        let admitted = Rc::new(RefCell::new(BTreeMap::<[u8; 32], u32>::new()));
        let roster = admitted.clone();
        let listener_crypto = crypto.clone();
        endpoint.listen(PROLOGUE, Self::config(enhanced_transport), &[], move || listener_crypto.clone(),
            move |incoming: &Incoming<NativeCrypto>, from| {
                let roster = roster.borrow();
                let Some(link) = roster.get(incoming.remote_static()) else { return false; };
                !matches!(from, Address::Link(actual) if actual != *link)
            });
        let udp = if udp_enabled {
            let socket = UdpSocket::bind("0.0.0.0:0").map_err(|_| "UDP_BIND_FAILED")?;
            socket.set_nonblocking(true).map_err(|_| "UDP_SETUP_FAILED")?;
            let socket_v6 = udp_paths::bind_optional_v6();
            Some(Udp::with_sockets(socket, socket_v6, [0, 0]))
        } else { None };
        let wait_slot = Arc::new(RwLock::new(WaitSlot::from_udp(udp.as_ref())));
        Ok(Self { crypto, device_id, enhanced_transport, endpoint, admitted, relay_tags: BTreeMap::new(), relay_links: BTreeMap::new(), rtc_links: BTreeSet::new(), relay_udp: None,
            stun: None, local_streams: BTreeMap::new(), udp, clock: Instant::now(), now: 0,
            streams: BTreeMap::new(), finishing: BTreeMap::new(), poisoned: false, outbox: Vec::new(), stash: None, blobs: Vec::new(),
            reported: String::new(), reported_hash: 0, media: Default::default(), media_http: None, wait_slot,
            prefer_relay: BTreeSet::new(), direct_peers: BTreeMap::new(), socket_opened_at: 0, last_udp_alive_at: None,
            last_rebind_at: None, auto_rebind_streak: 0, auto_rebinds_without_inbound: 0, direct_collapse_at: None,
            raw_udp_inbound: 0, last_observed_raw_udp_inbound: 0, last_health_check_at: 0, udp_rebind_gen: 0, last_rebind_reason: None })
    }
    fn config(enhanced_transport: bool) -> Config {
        if !enhanced_transport { return Config { max_packet_size: MAX_PACKET_SIZE, ..Config::default() }; }
        Config { max_packet_size: MAX_PACKET_SIZE, send_packet_size: SEND_PACKET_SIZE, send_window: SEND_WINDOW, recv_window: SEND_WINDOW,
            send_buffer_bytes: SEND_BUFFER_BYTES, ..Config::for_policy(RecoveryPolicy::Auto) }
    }
    fn update_clock(&mut self) {
        self.now = self.now.max(self.clock.elapsed().as_micros().min(u64::MAX as u128) as u64);
    }
    pub fn command(&mut self, command: &Value) -> Result<Value, &'static str> {
        if self.poisoned { return Err("NATIVE_ENGINE_FAILURE"); }
        self.update_clock();
        if text(command, "op")? == "httpMediaStart" {
            if self.media_http.is_some() { return Err("MEDIA_HTTP_EXISTS"); }
            let (server, response) = crate::media_http::MediaHttp::start(command)?;
            self.media_http = Some(server); return Ok(response);
        }
        if text(command, "op")? == "httpMediaStop" { self.media_http = None; return Ok(Value::Null); }
        if text(command, "op")?.starts_with("httpMedia") {
            return self.media_http.as_ref().ok_or("MEDIA_HTTP_CLOSED")?.command(command);
        }
        if text(command, "op")?.starts_with("media") { return self.media.command(&self.crypto, command); }
        match text(command, "op")? {
            "identity" => Ok(json!({"deviceId":self.device_id,"signingKey":encoded(self.crypto.signing_public()),
                "transportKey":encoded(&self.crypto.static_public()),"udpPort":self.udp_port(),
                "udpPortV6":self.udp_port_v6(),
                "features":if self.enhanced_transport { FEATURES.as_slice() } else { &[] }})),
            "sign" => {
                let value = text(command, "text")?;
                if value.len() > 65_536 { return Err("SIGNING_INPUT_TOO_LARGE"); }
                Ok(json!(encoded(&self.crypto.sign(value.as_bytes()))))
            },
            "verify" => Ok(json!(NativeCrypto::verify(&bytes(&command["key"])?,
                text(command, "text")?.as_bytes(), &bytes(&command["signature"])?))),
            "random" => Ok(json!(encoded(&NativeCrypto::random::<32>()))),
            "notificationKey" => Ok(json!({"secret":encoded(&self.crypto.notification_secret()),
                "encryptionKey":encoded(&self.crypto.notification_public())})),
            "notificationOpen" => crate::notification::open(command),
            "notificationSeal" => crate::notification::seal(&self.crypto, command),
            "admit" => self.replace_admission(command),
            "connect" => {
                if self.endpoint.ids().count() >= MAX_CONNECTIONS { return Err("CONNECTION_LIMIT"); }
                let remote: [u8; 32] = bytes(&command["key"])?.try_into().map_err(|_| "INVALID_PUBLIC_KEY")?;
                let to = address(&command["address"])?;
                let admitted = self.admitted.borrow();
                let link = admitted.get(&remote).ok_or("PEER_NOT_ADMITTED")?;
                if matches!(to, Address::Link(actual) if actual != *link) { return Err("PEER_ADDRESS_MISMATCH"); }
                drop(admitted);
                let id = self.endpoint.connect(self.now, self.crypto.clone(), Self::config(self.enhanced_transport), PROLOGUE,
                    &remote, &[], to).map_err(|_| "CONNECT_FAILED")?;
                self.send_now();
                Ok(json!(id))
            },
            "datagram" => {
                let from = address(&command["from"])?;
                // UDP is read directly from the bound socket. JS may inject only
                // authenticated relay channels, never spoof a UDP source address.
                let Address::Link(link) = from else { return Err("INVALID_RELAY_ADDRESS"); };
                if !self.admitted.borrow().values().any(|id| *id == link) { return Err("PEER_NOT_ADMITTED"); }
                let data = bytes(&command["data"])?;
                if data.len() > IO_SIZE { return Err("DATAGRAM_TOO_LARGE"); }
                if let Some(relay) = &mut self.relay_udp {
                    if !self.rtc_links.contains(&link) { relay.note_inbound(false); }
                }
                self.endpoint.on_datagram(self.now, from, &data);
                Ok(Value::Null)
            },
            "openStream" => {
                let priority = if let Some(level) = command.get("level").filter(|level| !level.is_null()) {
                    level.as_u64().and_then(|level| u8::try_from(level).ok()).and_then(Priority::level).ok_or("INVALID_PRIORITY")?
                } else {
                    match command["priority"].as_str().unwrap_or("normal") {
                        "interactive" => Priority::Interactive, "normal" => Priority::Normal,
                        "background" => Priority::Background, _ => return Err("INVALID_PRIORITY"),
                    }
                };
                let id = number(command, "id")?;
                let connection = self.endpoint.connection_mut(id).ok_or("CONNECTION_CLOSED")?;
                let stream = connection.open_stream(priority).ok_or("STREAM_LIMIT")?;
                if self.enhanced_transport {
                    let reported = self.local_streams.entry(id).or_default();
                    if reported.len() < MAX_REPORTED_STREAMS { reported.insert(stream); }
                }
                Ok(json!(stream))
            },
            "write" => {
                let data = bytes(&command["data"])?;
                if data.len() > IO_SIZE { return Err("WRITE_TOO_LARGE"); }
                let connection = self.endpoint.connection_mut(number(command, "id")?).ok_or("CONNECTION_CLOSED")?;
                let written = connection.send_stream(self.now, number(command, "stream")?, &data);
                self.send_now();
                Ok(json!(written))
            },
            "finish" => {
                let connection = self.endpoint.connection_mut(number(command, "id")?).ok_or("CONNECTION_CLOSED")?;
                Ok(json!(connection.finish_stream(number(command, "stream")?)))
            },
            // 没发出的字节不再发，流随即结束；返回丢掉的字节数，流已经结束或不在时是 null（核心的 `abandon_stream`）。
            "abandon" => {
                let connection = self.endpoint.connection_mut(number(command, "id")?).ok_or("CONNECTION_CLOSED")?;
                Ok(json!(connection.abandon_stream(number(command, "stream")?)))
            },
            "close" => {
                let id = number(command, "id")?;
                self.streams.remove(&id);
                self.finishing.remove(&id);
                self.local_streams.remove(&id);
                self.prefer_relay.remove(&id);
                self.direct_peers.remove(&id);
                Ok(json!(self.endpoint.close(id).is_some()))
            },
            "probe" => Ok(json!(self.endpoint.probe(self.now, number(command, "id")?, address(&command["address"])?))),
            "measure" => {
                let started = self.endpoint.measure(self.now, number(command, "id")?, address(&command["address"])?);
                self.send_now();
                Ok(json!(started))
            },
            "preferRelay" => {
                let id = number(command, "id")?;
                let prefer = command["prefer"] == true;
                if prefer { self.prefer_relay.insert(id); } else { self.prefer_relay.remove(&id); }
                Ok(json!(self.endpoint.set_prefer_relay(id, prefer)))
            },
            "migrate" => {
                // Explicit network/proxy change: lift auto-rebind caps and rebind the UDP socket to escape
                // descriptors invalidated by macOS transparent proxies; if still in cooldown, refresh in place.
                self.auto_rebinds_without_inbound = 0;
                self.auto_rebind_streak = 0;
                self.direct_collapse_at = None;
                let rebound = self.trigger_rebind("network-changed");
                if !rebound {
                    self.endpoint.on_local_address_change(self.now);
                    if let Some(stun) = &mut self.stun { stun.restart(); }
                    if let (Some(relay), Some(socket)) = (&mut self.relay_udp, &self.udp) { relay.network_changed(self.now, socket); }
                }
                Ok(json!({"udpPort": self.udp_port(), "udpPortV6": self.udp_port_v6(), "rebound": rebound}))
            },
            "rebind" => {
                let reason = match command["reason"].as_str().unwrap_or("network-changed") {
                    "network-changed" => "network-changed",
                    "send-errors" => "send-errors",
                    "udp-blackhole" => "udp-blackhole",
                    _ => return Err("INVALID_ARGUMENT"),
                };
                if reason == "network-changed" {
                    self.auto_rebinds_without_inbound = 0;
                    self.auto_rebind_streak = 0;
                    self.direct_collapse_at = None;
                }
                let rebound = self.trigger_rebind(reason);
                Ok(json!({"udpPort": self.udp_port(), "udpPortV6": self.udp_port_v6(), "rebound": rebound}))
            },
            "stun" => {
                if self.udp.is_none() { return Err("UDP_DISABLED"); }
                let servers = command["servers"].as_array().filter(|all| all.len() <= udp_paths::MAX_STUN_SERVERS).ok_or("INVALID_STUN_SERVERS")?;
                let parsed = servers.iter().map(|server| server.as_str().and_then(udp_paths::split_host_port).ok_or("INVALID_STUN_SERVERS"))
                    .collect::<Result<Vec<_>, _>>()?;
                self.stun = (!parsed.is_empty()).then(|| Stun::new(&parsed));
                Ok(Value::Null)
            },
            "relayUdp" => self.configure_relay_udp(command),
            // Session requests to a relayed peer timed out (transport.ts `relayStalled`): relay UDP may carry registrations only.
            "relayStalled" => {
                if let (Some(relay), Some(udp)) = (&mut self.relay_udp, &self.udp) { relay.note_stall(self.now, udp); }
                Ok(Value::Null)
            },
            "poll" => self.poll(),
            _ => Err("UNKNOWN_NATIVE_OPERATION"),
        }
    }
    /// The relay's UDP address and this relay session's credentials (`{server, session, key}`), or `{server: null}`.
    /// Credentials change whenever the relay WebSocket reconnects; until a registration is acknowledged everything stays on it.
    fn configure_relay_udp(&mut self, command: &Value) -> Result<Value, &'static str> {
        let Some(server) = command["server"].as_str() else { self.relay_udp = None; return Ok(Value::Null); };
        if self.udp.is_none() { return Err("UDP_DISABLED"); }
        let credentials = if command["session"].is_null() { None } else {
            let session = bytes(&command["session"])?.try_into().map_err(|_| "INVALID_RELAY_UDP_CREDENTIALS")?;
            let key = zeroize::Zeroizing::new(bytes(&command["key"])?);
            let key = key.as_slice().try_into().map_err(|_| "INVALID_RELAY_UDP_CREDENTIALS")?;
            let probe = command["probe"].as_bool().unwrap_or(false);
            Some(Credentials { session, key, probe })
        };
        match self.relay_udp.as_mut() {
            Some(current) => {
                if !current.set_server(server) { return Err("INVALID_RELAY_UDP_SERVER"); }
                current.set_credentials(credentials);
            },
            None => {
                let mut relay = RelayUdp::new(server).ok_or("INVALID_RELAY_UDP_SERVER")?;
                relay.set_credentials(credentials);
                self.relay_udp = Some(relay);
            },
        }
        Ok(Value::Null)
    }
    fn replace_admission(&mut self, command: &Value) -> Result<Value, &'static str> {
        let entries = command["peers"].as_array().filter(|p| p.len() <= MAX_PEERS).ok_or("INVALID_PEER_LIST")?;
        let mut next = BTreeMap::new();
        let mut links = BTreeSet::new();
        let (mut tags, mut tagged, mut rtc_links) = (BTreeMap::new(), BTreeMap::new(), BTreeSet::new());
        for peer in entries {
            let key: [u8; 32] = bytes(&peer["key"])?.try_into().map_err(|_| "INVALID_PUBLIC_KEY")?;
            let link = number(peer, "link")?;
            if link == 0 || next.insert(key, link).is_some() || !links.insert(link) { return Err("DUPLICATE_PEER"); }
            let rtc_excluded = peer["relayUdpSend"].as_bool() == Some(false);
            if rtc_excluded { rtc_links.insert(link); }
            // Older JS sends no relay device id: that peer stays on the relay WebSocket.
            if let Some(relay_id) = peer["relayId"].as_str() {
                if relay_id.is_empty() || relay_id.len() > 256 { return Err("INVALID_RELAY_ID"); }
                let tag = udp_paths::peer_hash(relay_id);
                tagged.insert(tag, link);
                if !rtc_excluded {
                    tags.insert(link, tag);
                }
            }
        }
        let removed: Vec<u32> = self.endpoint.ids().filter(|id| self.endpoint.connection(*id)
            .is_some_and(|c| !next.contains_key(c.remote_static())
                || next.get(c.remote_static()) != self.admitted.borrow().get(c.remote_static()))).collect();
        *self.admitted.borrow_mut() = next;
        self.relay_tags = tags;
        self.relay_links = tagged;
        self.rtc_links = rtc_links;
        for id in removed {
            self.endpoint.close(id);
            self.streams.remove(&id);
            self.finishing.remove(&id);
            self.local_streams.remove(&id);
            self.prefer_relay.remove(&id);
            self.direct_peers.remove(&id);
        }
        Ok(Value::Null)
    }
    fn udp_port(&self) -> Option<u16> {
        self.udp.as_ref().and_then(|s| s.socket().local_addr().ok()).map(|a| a.port())
    }
    fn udp_port_v6(&self) -> Option<u16> {
        self.udp.as_ref().and_then(Udp::port_v6)
    }
    fn note_udp_alive(&mut self, at: u64) {
        if self.last_udp_alive_at.is_none_or(|prev| at > prev) { self.last_udp_alive_at = Some(at); }
        if at > self.socket_opened_at {
            self.auto_rebind_streak = 0;
            self.auto_rebinds_without_inbound = 0;
        }
    }
    /// Safely rebinds the UDP socket in place without tearing down established peer connections or the relay WebSocket.
    /// Bounded by cooldowns and a no-inbound retry cap so firewalled environments never spin-rebind.
    fn trigger_rebind(&mut self, reason: &'static str) -> bool {
        if self.udp.is_none() { return false; }
        let now = self.now;
        if reason != "network-changed" {
            let had_inbound_on_socket = self.last_udp_alive_at.is_some_and(|at| at >= self.socket_opened_at);
            let max_auto = if reason == "udp-blackhole" && !had_inbound_on_socket { 1 } else { MAX_AUTO_REBINDS_WITHOUT_INBOUND };
            if self.auto_rebinds_without_inbound >= max_auto { return false; }
            let cooldown = AUTO_REBIND_COOLDOWNS_US[(self.auto_rebind_streak as usize).min(AUTO_REBIND_COOLDOWNS_US.len() - 1)];
            if self.last_rebind_at.is_some_and(|at| now.saturating_sub(at) < cooldown) { return false; }
            self.auto_rebind_streak = self.auto_rebind_streak.saturating_add(1);
            self.auto_rebinds_without_inbound = self.auto_rebinds_without_inbound.saturating_add(1);
        } else if self.last_rebind_at.is_some_and(|at| now.saturating_sub(at) < NETWORK_REBIND_COOLDOWN_US) {
            return false;
        }
        let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else { return false; };
        if socket.set_nonblocking(true).is_err() { return false; }
        let socket_v6 = udp_paths::bind_optional_v6();
        let traffic = self.udp.as_ref().map_or([0, 0], Udp::traffic);
        let new_udp = Udp::with_sockets(socket, socket_v6, traffic);
        let next_slot = WaitSlot::from_udp(Some(&new_udp));
        self.udp = Some(new_udp);
        if let Ok(mut slot) = self.wait_slot.write() { *slot = next_slot; }
        self.last_rebind_at = Some(now);
        self.socket_opened_at = now;
        self.direct_collapse_at = None;
        self.udp_rebind_gen = self.udp_rebind_gen.saturating_add(1);
        self.last_rebind_reason = Some(reason);
        self.endpoint.on_local_address_change(now);
        if let Some(stun) = &mut self.stun { stun.restart(); }
        if let (Some(relay), Some(udp)) = (&mut self.relay_udp, &self.udp) { relay.network_changed(now, udp); }
        true
    }
    /// Mirrors transport.ts `checkUdpHealth`: detects silent UDP blackholes (all direct peers collapsing back to relay
    /// or relay UDP registrations staying unacked with zero valid UDP inbound) and triggers a bounded rebind.
    fn check_udp_health(&mut self) {
        if self.udp.is_none() || self.now.saturating_sub(self.last_health_check_at) < UDP_HEALTH_POLL_US { return; }
        self.last_health_check_at = self.now;
        let now = self.now;
        let udp_inbound_moved = self.raw_udp_inbound > self.last_observed_raw_udp_inbound;
        self.last_observed_raw_udp_inbound = self.raw_udp_inbound;
        if let Some(verified) = self.relay_udp.as_ref().and_then(RelayUdp::verified_at) {
            self.note_udp_alive(verified);
        }
        let mut direct_count = 0usize;
        let mut direct_retransmitting_without_udp = false;
        let mut unwanted_relay_count = 0usize;
        let mut collapsed_this_tick = false;
        let mut live_ids = BTreeSet::new();
        let ids: Vec<u32> = self.endpoint.ids().take(MAX_CONNECTIONS).collect();
        for id in ids {
            live_ids.insert(id);
            let Some(conn) = self.endpoint.connection(id) else { continue; };
            if !conn.is_established() || conn.is_dead() { continue; }
            let stats = conn.stats();
            let prev = self.direct_peers.get(&id).copied();
            let is_direct = matches!(self.endpoint.peer_addr(id), Some(Address::Udp(_)));
            if is_direct {
                direct_count += 1;
                if prev.is_none_or(|(was_direct, prev_rx, _)| !was_direct || (stats.packets_received > prev_rx && udp_inbound_moved)) {
                    self.note_udp_alive(now);
                } else if !udp_inbound_moved && prev.is_some_and(|(_, _, prev_retx)| stats.retransmitted_segments > prev_retx) {
                    direct_retransmitting_without_udp = true;
                }
                self.direct_peers.insert(id, (true, stats.packets_received, stats.retransmitted_segments));
            } else if matches!(self.endpoint.peer_addr(id), Some(Address::Link(_))) {
                if !self.prefer_relay.contains(&id) {
                    unwanted_relay_count += 1;
                    if prev.is_some_and(|(was_direct, _, _)| was_direct) { collapsed_this_tick = true; }
                }
                self.direct_peers.insert(id, (false, stats.packets_received, stats.retransmitted_segments));
            }
        }
        self.direct_peers.retain(|id, _| live_ids.contains(id));
        let silent_long_enough = self.last_udp_alive_at.is_none_or(|at| now.saturating_sub(at) >= BLACKHOLE_TIMEOUT_US);
        if direct_count > 0 {
            self.direct_collapse_at = None;
            if direct_retransmitting_without_udp
                && let (Some(relay), Some(udp)) = (&mut self.relay_udp, &self.udp)
            {
                relay.probe_registration_now(now, udp);
            }
            let relay_verified_on_socket = self.relay_udp.as_ref().and_then(RelayUdp::verified_at)
                .is_some_and(|at| at >= self.socket_opened_at);
            let relay_unacked = self.relay_udp.as_ref().is_some_and(|r| r.unacked_duration_us(now) >= BLACKHOLE_TIMEOUT_US);
            if relay_verified_on_socket && relay_unacked && silent_long_enough {
                self.trigger_rebind("udp-blackhole");
            }
            return;
        }
        if collapsed_this_tick && unwanted_relay_count > 0 {
            self.direct_collapse_at.get_or_insert(now);
            if let (Some(relay), Some(udp)) = (&mut self.relay_udp, &self.udp) {
                relay.probe_registration_now(now, udp);
            }
        }
        if let Some(collapse_at) = self.direct_collapse_at {
            if self.last_udp_alive_at.is_some_and(|at| at > collapse_at) || unwanted_relay_count == 0 {
                self.direct_collapse_at = None;
            } else if now.saturating_sub(collapse_at) >= BLACKHOLE_TIMEOUT_US {
                self.trigger_rebind("udp-blackhole");
                return;
            } else if let (Some(relay), Some(udp)) = (&mut self.relay_udp, &self.udp) {
                relay.probe_registration_now(now, udp);
            }
        }
        let relay_unacked = self.relay_udp.as_ref().is_some_and(|r| r.unacked_duration_us(now) >= BLACKHOLE_TIMEOUT_US);
        if relay_unacked && silent_long_enough {
            self.trigger_rebind("udp-blackhole");
        }
    }
    /// After a panic inside an engine call: every later call fails (`NATIVE_ENGINE_FAILURE`) instead of using half-updated state.
    pub fn poison(&mut self) { self.poisoned = true; }
    /// Everything the application reads: the state now, with what `pump` already collected in front of it.
    fn poll(&mut self) -> Result<Value, &'static str> {
        let mut result = self.read();
        take_blobs(&mut result, &mut self.blobs, |item, bytes| { item.insert("data".into(), json!(encoded(&bytes))); });
        Ok(result)
    }
    fn read(&mut self) -> Value {
        self.network();
        let mut result = self.collect();
        if let Some(stash) = self.stash.take() { merge(&mut result, stash); }
        self.reported = signature(&result);
        self.reported_hash = self.state_hash();
        result
    }
    /// `binary-io` builds (lib.rs `cindy_agent_net_io`): in one call, relayed datagrams (`datagrams`: `[link, length]`), stream
    /// writes (`writes`: `[connection, stream, length]`) and, with `poll`, everything `poll` reads. The bytes are not in the
    /// header: they follow it raw, in the order it lists them, both ways; a datagram or a stream chunk in the poll carries
    /// `len` where `poll` carries base64 `data`. On the phone, base64 and JSON text of stream data cost the JS thread more
    /// than the request itself, and a write and the poll after it were two bridge round trips (2026-11-21).
    ///
    /// `written` answers each write in order: the bytes the stream took, or -1 when the connection is gone. After a write the
    /// stream did not take in full, later writes to it in the same call take nothing, so what a stream takes stays in order.
    pub fn io(&mut self, header: &Value, payload: &[u8]) -> Result<(Value, Vec<u8>), &'static str> {
        if self.poisoned { return Err("NATIVE_ENGINE_FAILURE"); }
        self.update_clock();
        let mut cursor = 0usize;
        let mut next = |length: &Value| -> Result<&[u8], &'static str> {
            let length = length.as_u64().and_then(|value| usize::try_from(value).ok()).filter(|value| *value <= IO_SIZE).ok_or("INVALID_NATIVE_IO")?;
            let end = cursor.checked_add(length).filter(|end| *end <= payload.len()).ok_or("INVALID_NATIVE_IO")?;
            let bytes = &payload[cursor..end];
            cursor = end;
            Ok(bytes)
        };
        let list = |key: &str| header[key].as_array().map_or(&[][..], Vec::as_slice);
        let (datagrams, writes) = (list("datagrams"), list("writes"));
        if datagrams.len() > MAX_OUTBOX || writes.len() > MAX_IO_WRITES { return Err("INVALID_NATIVE_IO"); }
        for datagram in datagrams {
            let link = datagram[0].as_u64().and_then(|link| u32::try_from(link).ok()).ok_or("INVALID_NATIVE_IO")?;
            let data = next(&datagram[1])?;
            // As the `datagram` operation: only a relay link admitted right now, never a UDP source address.
            if link > 0 && self.admitted.borrow().values().any(|id| *id == link) {
                if let Some(relay) = &mut self.relay_udp {
                    if !self.rtc_links.contains(&link) { relay.note_inbound(false); }
                }
                self.endpoint.on_datagram(self.now, Address::Link(link), data);
            }
        }
        let mut written = Vec::with_capacity(writes.len());
        let mut short = BTreeSet::new();
        for write in writes {
            let id = write[0].as_u64().and_then(|id| u32::try_from(id).ok()).ok_or("INVALID_NATIVE_IO")?;
            let stream = write[1].as_u64().and_then(|stream| u32::try_from(stream).ok()).ok_or("INVALID_NATIVE_IO")?;
            let data = next(&write[2])?;
            if short.contains(&(id, stream)) { written.push(json!(0)); continue; }
            let Some(connection) = self.endpoint.connection_mut(id) else { written.push(json!(-1)); continue; };
            let accepted = connection.send_stream(self.now, stream, data);
            if accepted < data.len() { short.insert((id, stream)); }
            written.push(json!(accepted));
            if accepted > 0 { self.send_now(); }
        }
        if cursor != payload.len() { return Err("INVALID_NATIVE_IO"); }
        let mut out = Vec::new();
        let poll = if header["poll"] == true {
            let mut result = self.read();
            take_blobs(&mut result, &mut self.blobs, |item, bytes| { item.insert("len".into(), json!(bytes.len())); out.extend_from_slice(&bytes); });
            result
        } else { Value::Null };
        Ok((json!({"written":written,"poll":poll}), out))
    }
    /// The engine's own turn, without the application (`native-wait` builds; lib.rs `cindy_agent_net_pump`): read the socket,
    /// run the timers, send what is due. Acknowledgements, retransmissions and keepalives no longer wait for the JS thread.
    /// Returns whether the application has something to read with `poll` (stream data or events, a new or changed
    /// connection, a datagram for its relay WebSocket) and in how many milliseconds to call again when nothing arrives.
    pub fn pump(&mut self) -> Result<(bool, u64), &'static str> {
        if self.poisoned { return Err("NATIVE_ENGINE_FAILURE"); }
        self.update_clock();
        self.network();
        // Nothing is taken from the core unless there is something to hand over: an idle `collect` reads no stream. It is not even
        // built then: the engine takes a turn for every datagram, and building every connection's state as JSON on each one
        // (acknowledgements included) cost as much CPU as the cryptography (2026-11-23, Desktop on this engine).
        if self.stash.is_none() && (self.has_unread_work() || self.state_hash() != self.reported_hash) {
            let result = self.collect();
            if has_work(&result) || signature(&result) != self.reported { self.stash = Some(result); }
        }
        let wake = self.endpoint.next_wake().map_or(MAX_PUMP_WAKE_MS, |at| (at.saturating_sub(self.now) / 1000).min(MAX_PUMP_WAKE_MS));
        Ok((self.stash.is_some(), wake))
    }
    /// What `collect` would hand over as work (`has_work`) can be there: a datagram for the relay WebSocket, an accepted connection,
    /// stream data or events not read yet.
    fn has_unread_work(&self) -> bool {
        !self.outbox.is_empty() || self.endpoint.has_accepted()
            || self.endpoint.ids().any(|id| self.endpoint.connection(id)
                .is_some_and(|connection| connection.connection().has_unread() || connection.has_probe_rtt()))
    }
    /// The states `signature` reads from a `collect` result, read from the engine itself: whether relay UDP is up, the mapped
    /// addresses, the bound UDP port/rebind generation, and which connections exist, established or gone, over which path.
    fn state_hash(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        self.udp_rebind_gen.hash(&mut hasher);
        self.udp_port().hash(&mut hasher);
        self.udp_port_v6().hash(&mut hasher);
        self.relay_udp.as_ref().is_some_and(|relay| relay.up(self.now)).hash(&mut hasher);
        self.stun.as_ref().map(Stun::mapped).unwrap_or_default().hash(&mut hasher);
        self.stun.as_ref().map(Stun::observations).unwrap_or_default().hash(&mut hasher);
        for id in self.endpoint.ids().take(MAX_CONNECTIONS) {
            let Some(connection) = self.endpoint.connection(id) else { continue; };
            (id, connection.is_established(), connection.is_dead(), connection.closed_by_peer()).hash(&mut hasher);
            self.endpoint.peer_addr(id).map(|address| match address { Address::Udp(address) => (0u32, Some(address)), Address::Link(link) => (link, None) })
                .hash(&mut hasher);
        }
        hasher.finish()
    }
    /// A second handle on the UDP socket, to wait for a datagram on another thread while this engine stays usable.
    /// Shares `wait_slot` so rebinding the UDP socket automatically redirects existing waiters to the new descriptor.
    pub fn waiter(&self) -> Waiter {
        Waiter { slot: self.wait_slot.clone() }
    }
    fn network(&mut self) {
        let mut io = [0u8; IO_SIZE];
        let now = self.now;
        let mut udp_alive_from_recv = false;
        if let Some(socket) = &self.udp {
            for _ in 0..256 {
                match socket.recv_from(&mut io) {
                    Ok((len, from)) => {
                        self.raw_udp_inbound = self.raw_udp_inbound.saturating_add(1);
                        let packet = &io[..len];
                        // Relay UDP and STUN answers share this port; like the Desktop driver's `intercept`, they never reach the core.
                        if let Some(relay) = &mut self.relay_udp {
                            match relay.intercept(now, socket, packet) {
                                Intercepted::NotRelay => {},
                                Intercepted::Consumed => continue,
                                Intercepted::Deliver(source, datagram) => {
                                    // Only a peer admitted right now: anyone else's relayed datagram is dropped here.
                                    if let Some(link) = self.relay_links.get(&source) {
                                        relay.note_inbound(true);
                                        udp_alive_from_recv = true;
                                        self.endpoint.on_datagram(now, Address::Link(*link), datagram);
                                    }
                                    continue;
                                },
                            }
                        }
                        if self.stun.as_mut().is_some_and(|stun| stun.intercept(packet)) {
                            udp_alive_from_recv = true;
                            continue;
                        }
                        self.endpoint.on_datagram(now, Address::Udp(from), packet);
                    },
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(_) => break,
                }
            }
            if let Some(relay) = &mut self.relay_udp {
                relay.tick(now, socket);
                if relay.sample_due(now) {
                    let send_stats: Vec<(u32, bool, u64, u64, u64)> = self.endpoint.ids().filter_map(|id| {
                        let is_relay = matches!(self.endpoint.peer_addr(id), Some(Address::Link(link)) if !self.rtc_links.contains(&link));
                        let stats = self.endpoint.connection(id)?.stats();
                        Some((id, is_relay, stats.retransmitted_segments, stats.packets_sent, stats.acknowledged_bytes))
                    }).collect();
                    relay.observe_relayed_sends(now, socket, &send_stats);
                } else if !relay.up(now) {
                    relay.observe_relayed_sends(now, socket, &[]);
                }
            }
            if let Some(stun) = &mut self.stun { stun.tick(now, socket, NativeCrypto::random::<12>); }
        }
        if udp_alive_from_recv { self.note_udp_alive(now); }
        self.endpoint.tick(now);
        self.transmit(&mut io);
        if self.udp.as_ref().is_some_and(Udp::take_send_error_trigger) {
            self.trigger_rebind("send-errors");
        } else {
            self.check_udp_health();
        }
    }
    /// Sends what the core has due now: directly, over relay UDP, or into the outbox for the application's relay WebSocket.
    fn transmit(&mut self, io: &mut [u8; IO_SIZE]) {
        let now = self.now;
        for _ in 0..128 {
            let Some((len, to)) = self.endpoint.poll_transmit(now, io) else { break; };
            match to {
                Address::Udp(to) => { if let Some(socket) = &self.udp { let _ = socket.send_to(&io[..len], to); } },
                Address::Link(link) => {
                    let over_udp = match (&mut self.relay_udp, &self.udp, self.relay_tags.get(&link)) {
                        (Some(relay), Some(socket), Some(tag)) => relay.send(now, socket, tag, &io[..len]),
                        _ => false,
                    };
                    if !over_udp {
                        if self.outbox.len() >= MAX_OUTBOX { self.outbox.remove(0); }
                        self.outbox.push((link, io[..len].to_vec()));
                    }
                },
            }
        }
    }
    /// After the application handed the core something to send: it goes out now, not at the next poll. A request written
    /// from JS used to wait in the core for one more poll, on a phone a display frame or more (2026-11-21).
    fn send_now(&mut self) {
        let mut io = [0u8; IO_SIZE];
        self.transmit(&mut io);
    }
    fn collect(&mut self) -> Value {
        let mut io = [0u8; IO_SIZE];
        let now = self.now;
        let blobs = &mut self.blobs;
        let mut blob = |bytes: Vec<u8>| { blobs.push(bytes); blobs.len() - 1 };
        let packets: Vec<Value> = std::mem::take(&mut self.outbox).into_iter()
            .map(|(link, data)| json!({"link":link,"blob":blob(data)})).collect();
        let mut accepted = Vec::new();
        while accepted.len() < 32 {
            let Some(id) = self.endpoint.accept() else { break; };
            if self.endpoint.ids().count() > MAX_CONNECTIONS { self.endpoint.close(id); }
            else { accepted.push(id); }
        }
        let ids: Vec<u32> = self.endpoint.ids().take(MAX_CONNECTIONS).collect();
        let mut connections = Vec::new();
        let mut remaining = 256 * 1024;
        let mut event_budget = 256;
        let mut overflowed = Vec::new();
        for id in ids {
            let path = self.endpoint.peer_addr(id).map(address_value);
            // Round trips the core measured on paths it validated (`measure`, `probe`): for choosing between direct and relay.
            let mut probe_rtts = Vec::new();
            while let Some((address, rtt_us)) = self.endpoint.poll_probe_rtt(id) { probe_rtts.push(json!([address_value(address), rtt_us])); }
            let Some(connection) = self.endpoint.connection_mut(id) else { continue; };
            let streams = self.streams.entry(id).or_default();
            let finishing = self.finishing.entry(id).or_default();
            let mut events = Vec::new();
            while event_budget > 0 {
                let Some(event) = connection.poll_event() else { break; };
                event_budget -= 1;
                match event {
                    StreamEvent::Opened(stream) => { streams.insert(stream); events.push(json!({"kind":"open","stream":stream})); },
                    StreamEvent::Finished(stream) => { finishing.insert(stream); },
                }
            }
            if streams.len() > 128 { overflowed.push(id); continue; }
            let mut data = Vec::new();
            let mut completed = Vec::new();
            for stream in streams.iter().copied() {
                while remaining > 0 {
                    let limit = remaining.min(io.len());
                    let len = connection.recv_stream(self.now, stream, &mut io[..limit]);
                    if len == 0 {
                        if finishing.contains(&stream) { completed.push(stream); }
                        break;
                    }
                    data.push(json!({"stream":stream,"blob":blob(io[..len].to_vec())}));
                    remaining -= len;
                }
            }
            for stream in completed {
                streams.remove(&stream); finishing.remove(&stream);
                events.push(json!({"kind":"finish","stream":stream}));
            }
            let stats = connection.stats();
            let security = connection.security_stats();
            // Bytes still in the core's send buffer per stream this side opened (not sent yet, or sent and unacknowledged): the
            // session's backlog reading counts them, as the Desktop's does (transport.ts `coreBufferedBytes`).
            let mut retired = Vec::new();
            let buffered: Vec<Value> = self.local_streams.get(&id).into_iter().flatten()
                .map(|stream| match connection.stream_progress(now, *stream) {
                    Some(progress) => json!([stream, progress.buffered, progress.acked_bytes, progress.stalled_us / 1000]),
                    None => { retired.push(*stream); json!([stream, 0, null, 0]) },
                }).collect();
            if let Some(reported) = self.local_streams.get_mut(&id) { for stream in retired { reported.remove(&stream); } }
            connections.push(json!({"id":id,"established":connection.is_established(),"dead":connection.is_dead(),
                "closedByPeer":connection.closed_by_peer(),"remoteKey":encoded(connection.remote_static()),
                "unacked":connection.connection().has_unacked_data(),
                "path":path,"events":events,"data":data,"rttUs":stats.srtt_us,"buffered":buffered,
                "rotations":security.connection_id_rotations,"received":stats.wire_bytes_received,"sent":stats.wire_bytes_sent,
                "probeRtts":probe_rtts}));
        }
        for id in overflowed { self.endpoint.close(id); }
        let live: BTreeSet<u32> = self.endpoint.ids().collect();
        self.streams.retain(|id,_| live.contains(id));
        self.finishing.retain(|id,_| live.contains(id));
        self.local_streams.retain(|id,_| live.contains(id));
        self.prefer_relay.retain(|id| live.contains(id));
        self.direct_peers.retain(|id,_| live.contains(id));
        let mapped: Vec<Value> = self.stun.as_ref().map(Stun::mapped).unwrap_or_default().into_iter()
            .map(|address| json!({"address":address.ip().to_string(),"port":address.port()})).collect();
        let udp_port = self.udp_port();
        let udp_port_v6 = self.udp_port_v6();
        let udp_rebind = self.last_rebind_reason.and_then(|reason| {
            udp_port.map(|port| json!({"gen": self.udp_rebind_gen, "port": port, "portV6": udp_port_v6, "reason": reason}))
        });
        let stun_observations: Vec<Value> = self.stun.as_ref().map(Stun::observations).unwrap_or_default().into_iter()
            .map(|address| json!({"address":address.ip().to_string(),"port":address.port()})).collect();
        json!({"packets":packets,"accepted":accepted,"connections":connections,"mapped":mapped,
            "stunObservations":stun_observations,
            "relayUdp":self.relay_udp.as_ref().is_some_and(|relay| relay.up(now)),
            "relayRoute":self.relay_udp.as_ref().map(|relay| relay.route(now)),
            "udpTraffic":self.udp.as_ref().map(Udp::traffic),
            "udpPort":udp_port,
            "udpPortV6":udp_port_v6,
            "udpRebind":udp_rebind})
    }
}

/// Puts what `pump` collected earlier in front of the state read now: its datagrams, accepted connections, stream data and
/// events are handed over once, in the order they came. Which connections exist and how each is doing is always the state
/// now: the application takes a connection missing from the list for gone, and one it dialled after `pump` collected was
/// missing from the earlier list (PR #11816 review). What was collected for a connection that is gone since is dropped,
/// as the application drops the data of a connection reported dead.
fn merge(result: &mut Value, mut stash: Value) {
    let front = |earlier: &mut Value, now: &mut Value| {
        if let (Some(before), Some(after)) = (earlier.as_array_mut().map(std::mem::take), now.as_array_mut()) {
            let later = std::mem::replace(after, before);
            after.extend(later);
        }
    };
    for key in ["packets", "accepted"] { front(&mut stash[key], &mut result[key]); }
    let earlier = stash["connections"].as_array_mut().map(std::mem::take).unwrap_or_default();
    let Some(connections) = result["connections"].as_array_mut() else { return; };
    for mut old in earlier {
        let Some(current) = connections.iter_mut().find(|current| current["id"] == old["id"]) else { continue; };
        for key in ["events", "data", "probeRtts"] { front(&mut old[key], &mut current[key]); }
    }
}
/// Hands over the bytes a result names by `blob` (see `NativeEngine::blobs`), in the order the application reads them: the
/// datagrams, then each connection's stream data. `finish` puts each in place of its index.
fn take_blobs(result: &mut Value, blobs: &mut Vec<Vec<u8>>, mut finish: impl FnMut(&mut serde_json::Map<String, Value>, Vec<u8>)) {
    let mut take = |item: &mut Value| {
        let Some(item) = item.as_object_mut() else { return; };
        let Some(index) = item.remove("blob").and_then(|index| index.as_u64()) else { return; };
        let bytes = usize::try_from(index).ok().and_then(|index| blobs.get_mut(index)).map(std::mem::take).unwrap_or_default();
        finish(item, bytes);
    };
    for packet in result.get_mut("packets").and_then(Value::as_array_mut).into_iter().flatten() { take(packet); }
    for connection in result.get_mut("connections").and_then(Value::as_array_mut).into_iter().flatten() {
        for chunk in connection.get_mut("data").and_then(Value::as_array_mut).into_iter().flatten() { take(chunk); }
    }
    // What was collected for a connection gone since is not in the result; its bytes go here.
    blobs.clear();
}
/// Something the application must read now: a datagram to relay, a new connection, stream data or events.
fn has_work(result: &Value) -> bool {
    let filled = |value: &Value| value.as_array().is_some_and(|items| !items.is_empty());
    filled(&result["packets"]) || filled(&result["accepted"])
        || result["connections"].as_array().is_some_and(|all| all.iter().any(|c| filled(&c["events"]) || filled(&c["data"]) || filled(&c["probeRtts"])))
}
/// The part of a result the application acts on without any data arriving: which connections exist, whether each is
/// established or gone and over which path, relay UDP, mapped addresses, and UDP port/rebind state. Counters and round trips are left out.
fn signature(result: &Value) -> String {
    let mut text = format!("{}|{}|{}|{}|{}|{}", result["relayUdp"], result["mapped"], result["udpPort"], result["udpPortV6"], result["udpRebind"], result["stunObservations"]);
    for c in result["connections"].as_array().into_iter().flatten() {
        text.push_str(&format!("|{}:{}:{}:{}:{}", c["id"], c["established"], c["dead"], c["closedByPeer"], c["path"]));
    }
    text
}

struct WaitSlot {
    sockets: Vec<Arc<UdpSocket>>,
    /// Windows: arrival events for the engine's IPv4 and optional IPv6 sockets, shared by waiters (wait.rs).
    #[cfg(windows)]
    signals: Vec<Arc<crate::wait::SocketSignal>>,
}
impl WaitSlot {
    fn from_udp(udp: Option<&Udp>) -> Self {
        let mut sockets = Vec::with_capacity(2);
        #[cfg(windows)]
        let mut signals = Vec::with_capacity(2);
        if let Some(u) = udp {
            if let Ok(cloned) = u.socket().try_clone() { sockets.push(Arc::new(cloned)); }
            #[cfg(windows)]
            if let Some(sig) = crate::wait::SocketSignal::new(u.socket()) { signals.push(Arc::new(sig)); }
            if let Some(v6) = u.socket_v6() {
                if let Ok(cloned) = v6.try_clone() { sockets.push(Arc::new(cloned)); }
                #[cfg(windows)]
                if let Some(sig) = crate::wait::SocketSignal::new(v6) { signals.push(Arc::new(sig)); }
            }
        }
        Self { sockets, #[cfg(windows)] signals }
    }
}

/// Waits for a datagram on the engine's UDP sockets from any thread; holds no engine state (lib.rs `cindy_agent_net_wait`).
/// Automatically follows UDP socket rebinds via the shared `WaitSlot`.
pub struct Waiter {
    slot: Arc<RwLock<WaitSlot>>,
}
impl Waiter {
    /// True when a datagram is waiting to be read on IPv4 or IPv6; false after `timeout_ms` without one (or at once without UDP).
    pub fn wait(&self, timeout_ms: u32) -> bool {
        let guard = self.slot.read().ok();
        let sockets = guard.as_ref().map(|g| g.sockets.clone()).unwrap_or_default();
        #[cfg(windows)]
        let signals = guard.as_ref().map(|g| g.signals.clone()).unwrap_or_default();
        drop(guard);
        #[cfg(windows)]
        if !signals.is_empty() && signals.len() == sockets.len() {
            return crate::wait::SocketSignal::wait_many(&signals, timeout_ms);
        }
        if sockets.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(timeout_ms as u64));
            return false;
        }
        let refs: Vec<&UdpSocket> = sockets.iter().map(Arc::as_ref).collect();
        crate::wait::readable(&refs, timeout_ms)
    }
}

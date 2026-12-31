use std::{cell::Cell, collections::BTreeMap, io, net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6, ToSocketAddrs, UdpSocket}, sync::{Arc, Mutex}, thread};
use serde_json::{Value, json};
use ring::{digest, hmac};

const UDP_SEND_ERROR_REBIND_THRESHOLD: u32 = 3;
const RFC7050_IPV4_A: [u8; 4] = [192, 0, 0, 170];
const RFC7050_IPV4_B: [u8; 4] = [192, 0, 0, 171];

fn is_fatal_udp_send_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::BrokenPipe { return true; }
    match err.raw_os_error() {
        #[cfg(target_vendor = "apple")]
        Some(9 | 32 | 38) => true,
        #[cfg(all(unix, not(target_vendor = "apple")))]
        Some(9 | 32 | 88) => true,
        #[cfg(windows)]
        Some(10009 | 10038) => true,
        _ => false,
    }
}

fn is_route_unavailable_error(err: &io::Error) -> bool {
    if matches!(err.kind(), io::ErrorKind::NetworkUnreachable | io::ErrorKind::HostUnreachable | io::ErrorKind::AddrNotAvailable) {
        return true;
    }
    match err.raw_os_error() {
        #[cfg(target_vendor = "apple")]
        Some(47 | 49 | 50 | 51 | 64 | 65) => true,
        #[cfg(all(unix, not(target_vendor = "apple")))]
        Some(97 | 99 | 100 | 101 | 112 | 113) => true,
        #[cfg(windows)]
        Some(10047 | 10049 | 10050 | 10051 | 10064 | 10065) => true,
        _ => false,
    }
}

pub(crate) fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    !(ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || ip.is_broadcast()
        || ip.is_multicast() || ip.is_documentation() || (a == 100 && (64..128).contains(&b)))
}

pub(crate) fn extract_nat64_prefix(addrs: impl IntoIterator<Item = IpAddr>) -> Option<[u8; 12]> {
    for addr in addrs {
        let IpAddr::V6(v6) = addr else { continue; };
        let octets = v6.octets();
        if octets[12..16] != RFC7050_IPV4_A && octets[12..16] != RFC7050_IPV4_B { continue; }
        let prefix: [u8; 12] = octets[..12].try_into().ok()?;
        if prefix == [0; 12] || prefix == [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff] { continue; }
        return Some(prefix);
    }
    None
}

pub(crate) fn synthesize_nat64(prefix: [u8; 12], v4: SocketAddrV4) -> SocketAddrV6 {
    let mut octets = [0u8; 16];
    octets[..12].copy_from_slice(&prefix);
    octets[12..16].copy_from_slice(&v4.ip().octets());
    SocketAddrV6::new(Ipv6Addr::from(octets), v4.port(), 0, 0)
}

pub(crate) fn unmap_nat64(prefix: [u8; 12], v6: SocketAddrV6) -> Option<SocketAddrV4> {
    let octets = v6.ip().octets();
    if octets[..12] != prefix { return None; }
    let ip = Ipv4Addr::new(octets[12], octets[13], octets[14], octets[15]);
    Some(SocketAddrV4::new(ip, v6.port()))
}

pub(crate) fn bind_optional_v6() -> Option<UdpSocket> {
    let socket = UdpSocket::bind("[::]:0").ok()?;
    socket.set_nonblocking(true).ok()?;
    Some(socket)
}

struct Nat64Lookup {
    started: Cell<bool>,
    done: Cell<bool>,
    prefix: Cell<Option<[u8; 12]>>,
    slot: Arc<Mutex<Option<Option<[u8; 12]>>>>,
}
impl Nat64Lookup {
    fn new() -> Self {
        Self {
            started: Cell::new(false),
            done: Cell::new(false),
            prefix: Cell::new(None),
            slot: Arc::new(Mutex::new(None)),
        }
    }
    fn poll(&self) -> Option<[u8; 12]> {
        if !self.done.get() && self.started.get() {
            if let Ok(mut guard) = self.slot.try_lock() {
                if let Some(found) = guard.take() {
                    self.prefix.set(found);
                    self.done.set(true);
                }
            }
        }
        self.prefix.get()
    }
    fn in_flight(&self) -> bool { self.started.get() && !self.done.get() }
    fn ensure_started(&self) {
        if self.started.replace(true) { return; }
        let slot = self.slot.clone();
        let spawned = thread::Builder::new().name("agent-net-nat64".into()).spawn(move || {
            let found = ("ipv4only.arpa", 0u16).to_socket_addrs().ok()
                .and_then(|addrs| extract_nat64_prefix(addrs.map(|a| a.ip())));
            if let Ok(mut guard) = slot.lock() { *guard = Some(found); }
        });
        if spawned.is_err() { self.done.set(true); }
    }
}

pub(crate) struct Udp {
    socket: UdpSocket,
    socket_v6: Option<UdpSocket>,
    nat64: Nat64Lookup,
    prefer_nat64: Cell<bool>,
    poll_v6_first: Cell<bool>,
    sent: Cell<u64>,
    received: Cell<u64>,
    consecutive_send_errors: Cell<u32>,
    fatal_send_error: Cell<bool>,
}
impl Udp {
    #[cfg(test)]
    pub(crate) fn new(socket: UdpSocket) -> Self { Self::with_sockets(socket, None, [0, 0]) }
    pub(crate) fn with_sockets(socket: UdpSocket, socket_v6: Option<UdpSocket>, traffic: [u64; 2]) -> Self {
        Self {
            socket,
            socket_v6,
            nat64: Nat64Lookup::new(),
            prefer_nat64: Cell::new(false),
            poll_v6_first: Cell::new(false),
            sent: Cell::new(traffic[0]),
            received: Cell::new(traffic[1]),
            consecutive_send_errors: Cell::new(0),
            fatal_send_error: Cell::new(false),
        }
    }
    pub(crate) fn socket(&self) -> &UdpSocket { &self.socket }
    pub(crate) fn socket_v6(&self) -> Option<&UdpSocket> { self.socket_v6.as_ref() }
    pub(crate) fn has_v6(&self) -> bool { self.socket_v6.is_some() }
    pub(crate) fn port_v6(&self) -> Option<u16> {
        self.socket_v6.as_ref().and_then(|s| s.local_addr().ok()).map(|a| a.port())
    }
    pub(crate) fn send_to(&self, bytes: &[u8], to: SocketAddr) -> io::Result<usize> {
        let nat64_prefix = self.nat64.poll();
        match to {
            SocketAddr::V6(v6) => {
                let Some(sock) = &self.socket_v6 else {
                    return Err(io::Error::new(io::ErrorKind::AddrNotAvailable, "ipv6 socket unavailable"));
                };
                match sock.send_to(bytes, SocketAddr::V6(v6)) {
                    Ok(sent) => {
                        self.sent.set(self.sent.get().saturating_add(sent as u64));
                        self.consecutive_send_errors.set(0);
                        Ok(sent)
                    },
                    Err(err) => {
                        if is_fatal_udp_send_error(&err) {
                            self.fatal_send_error.set(true);
                        }
                        Err(err)
                    },
                }
            },
            SocketAddr::V4(v4) => {
                if self.prefer_nat64.get() && is_public_ipv4(*v4.ip()) {
                    if let (Some(prefix), Some(sock_v6)) = (nat64_prefix, &self.socket_v6) {
                        if let Ok(sent) = sock_v6.send_to(bytes, SocketAddr::V6(synthesize_nat64(prefix, v4))) {
                            self.sent.set(self.sent.get().saturating_add(sent as u64));
                            self.consecutive_send_errors.set(0);
                            return Ok(sent);
                        }
                    }
                }
                match self.socket.send_to(bytes, SocketAddr::V4(v4)) {
                    Ok(sent) => {
                        self.sent.set(self.sent.get().saturating_add(sent as u64));
                        self.consecutive_send_errors.set(0);
                        self.prefer_nat64.set(false);
                        Ok(sent)
                    },
                    Err(err) => {
                        if is_route_unavailable_error(&err) && is_public_ipv4(*v4.ip()) {
                            if let Some(sock_v6) = &self.socket_v6 {
                                self.nat64.ensure_started();
                                if let Some(prefix) = self.nat64.poll() {
                                    if let Ok(sent) = sock_v6.send_to(bytes, SocketAddr::V6(synthesize_nat64(prefix, v4))) {
                                        self.sent.set(self.sent.get().saturating_add(sent as u64));
                                        self.consecutive_send_errors.set(0);
                                        self.prefer_nat64.set(true);
                                        return Ok(sent);
                                    }
                                } else if self.nat64.in_flight() {
                                    return Err(err);
                                }
                            }
                        }
                        if !matches!(err.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) {
                            if is_fatal_udp_send_error(&err) {
                                self.fatal_send_error.set(true);
                            } else {
                                self.consecutive_send_errors.set(self.consecutive_send_errors.get().saturating_add(1));
                            }
                        }
                        Err(err)
                    },
                }
            },
        }
    }
    fn recv_v6(&self, sock_v6: &UdpSocket, buffer: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        let (length, from) = sock_v6.recv_from(buffer)?;
        self.received.set(self.received.get().saturating_add(length as u64));
        let normalized = match from {
            SocketAddr::V6(v6) => {
                if let Some(mapped) = v6.ip().to_ipv4_mapped() {
                    SocketAddr::V4(SocketAddrV4::new(mapped, v6.port()))
                } else if let Some(prefix) = self.nat64.poll() {
                    unmap_nat64(prefix, v6).map_or(SocketAddr::V6(v6), SocketAddr::V4)
                } else {
                    SocketAddr::V6(v6)
                }
            },
            other => other,
        };
        Ok((length, normalized))
    }
    fn recv_v4(&self, buffer: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        let (length, from) = self.socket.recv_from(buffer)?;
        self.received.set(self.received.get().saturating_add(length as u64));
        Ok((length, from))
    }
    pub(crate) fn recv_from(&self, buffer: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        let Some(sock_v6) = &self.socket_v6 else {
            return self.recv_v4(buffer);
        };
        let v6_first = self.poll_v6_first.replace(!self.poll_v6_first.get());
        if v6_first {
            match self.recv_v6(sock_v6, buffer) {
                Ok(packet) => Ok(packet),
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => self.recv_v4(buffer),
                Err(_) => self.recv_v4(buffer),
            }
        } else {
            match self.recv_v4(buffer) {
                Ok(packet) => Ok(packet),
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => self.recv_v6(sock_v6, buffer),
                Err(_) => self.recv_v6(sock_v6, buffer),
            }
        }
    }
    pub(crate) fn take_send_error_trigger(&self) -> bool {
        let fatal = self.fatal_send_error.replace(false);
        let streak = self.consecutive_send_errors.get();
        if fatal || streak >= UDP_SEND_ERROR_REBIND_THRESHOLD {
            self.consecutive_send_errors.set(0);
            true
        } else {
            false
        }
    }
    pub(crate) fn traffic(&self) -> [u64; 2] { [self.sent.get(), self.received.get()] }
}

pub(crate) fn split_host_port(server: &str) -> Option<(String, u16)> {
    if server.len() > 260 { return None; }
    let index = server.rfind(':')?;
    let host = server[..index].trim_start_matches('[').trim_end_matches(']');
    let port = server[index + 1..].parse::<u16>().ok().filter(|port| *port > 0)?;
    if host.is_empty() { return None; }
    Some((host.to_owned(), port))
}

struct Lookup(Arc<Mutex<Option<Vec<SocketAddr>>>>);
impl Lookup {
    fn start(host: &str, port: u16, allow_ipv6: bool) -> Self {
        let slot = Arc::new(Mutex::new(None));
        if let Ok(ip) = host.parse::<IpAddr>() {
            let addr = SocketAddr::new(ip, port);
            let accepted = addr.is_ipv4() || allow_ipv6;
            *slot.lock().expect("fresh lock") = Some(if accepted { vec![addr] } else { Vec::new() });
            return Self(slot);
        }
        let (writer, host) = (slot.clone(), host.to_owned());
        let spawned = thread::Builder::new().name("agent-net-dns".into()).spawn(move || {
            let found = (host.as_str(), port).to_socket_addrs().ok().map(|all| {
                let (mut v4, mut v6) = (Vec::new(), Vec::new());
                for addr in all {
                    if addr.is_ipv4() {
                        if !v4.contains(&addr) { v4.push(addr); }
                    } else if allow_ipv6 && !v6.contains(&addr) {
                        v6.push(addr);
                    }
                }
                if !v4.is_empty() { v4 } else { v6 }
            }).unwrap_or_default();
            if let Ok(mut slot) = writer.lock() { *slot = Some(found); }
        });
        if spawned.is_err() { *slot.lock().expect("fresh lock") = Some(Vec::new()); }
        Self(slot)
    }
    fn take(&self) -> Option<Vec<SocketAddr>> { self.0.lock().map(|mut slot| slot.take()).unwrap_or_else(|_| Some(Vec::new())) }
}

const MAGIC_COOKIE: u32 = 0x2112_a442;
const BINDING_REQUEST: u16 = 0x0001;
const BINDING_SUCCESS: u16 = 0x0101;
const MAPPED_ADDRESS: u16 = 0x0001;
const XOR_MAPPED_ADDRESS: u16 = 0x0020;
const STUN_ATTEMPTS: u8 = 3;
const STUN_ATTEMPT_US: u64 = 500_000;
pub(crate) const MAX_STUN_SERVERS: usize = 4;

struct StunServer {
    host: String,
    port: u16,
    lookup: Option<Lookup>,
    address: Option<SocketAddr>,
    transaction: Option<[u8; 12]>,
    attempts: u8,
    retry_at: u64,
    mapped: Option<SocketAddr>,
    finished: bool,
}

pub(crate) struct Stun { servers: Vec<StunServer> }

enum StunSend {
    Sent,
    WaitingForNat64,
    Failed,
}

impl Stun {
    pub(crate) fn new(servers: &[(String, u16)]) -> Self {
        Self { servers: servers.iter().take(MAX_STUN_SERVERS).map(|(host, port)| StunServer { host: host.clone(), port: *port,
            lookup: None, address: None, transaction: None, attempts: 0, retry_at: 0, mapped: None, finished: false }).collect() }
    }

    pub(crate) fn restart(&mut self) {
        for server in &mut self.servers {
            *server = StunServer { host: std::mem::take(&mut server.host), port: server.port, lookup: None, address: None,
                transaction: None, attempts: 0, retry_at: 0, mapped: None, finished: false };
        }
    }

    pub(crate) fn tick(&mut self, now: u64, socket: &Udp, random: impl FnMut() -> [u8; 12]) {
        self.tick_with_send(now, socket.has_v6(), random, |request, address| {
            match socket.send_to(request, address) {
                Ok(_) => StunSend::Sent,
                Err(error)
                    if socket.nat64.in_flight()
                        && matches!(address.ip(), IpAddr::V4(ip) if is_public_ipv4(ip))
                        && is_route_unavailable_error(&error) => StunSend::WaitingForNat64,
                Err(_) => StunSend::Failed,
            }
        });
    }

    fn tick_with_send(
        &mut self,
        now: u64,
        has_v6: bool,
        mut random: impl FnMut() -> [u8; 12],
        mut send: impl FnMut(&[u8], SocketAddr) -> StunSend,
    ) {
        for server in &mut self.servers {
            if server.finished { continue; }
            if server.address.is_none() {
                match server.lookup.as_ref().map(Lookup::take) {
                    None => { server.lookup = Some(Lookup::start(&server.host, server.port, has_v6)); continue; },
                    Some(None) => continue,
                    Some(Some(found)) => { server.lookup = None; server.address = found.first().copied(); if server.address.is_none() { server.finished = true; continue; } },
                }
            }
            if now < server.retry_at { continue; }
            if server.attempts >= STUN_ATTEMPTS { server.transaction = None; server.finished = true; continue; }
            let id = random();
            let mut request = [0u8; 20];
            request[..2].copy_from_slice(&BINDING_REQUEST.to_be_bytes());
            request[4..8].copy_from_slice(&MAGIC_COOKIE.to_be_bytes());
            request[8..].copy_from_slice(&id);
            server.retry_at = now.saturating_add(STUN_ATTEMPT_US);
            match send(&request, server.address.expect("resolved above")) {
                StunSend::Sent => {
                    server.transaction = Some(id);
                    server.attempts += 1;
                },
                StunSend::WaitingForNat64 => {},
                StunSend::Failed => {
                    server.transaction = None;
                    server.finished = true;
                },
            }
        }
    }

    pub(crate) fn intercept(&mut self, packet: &[u8]) -> bool {
        if packet.len() < 20 || packet[4..8] != MAGIC_COOKIE.to_be_bytes() { return false; }
        let Some(server) = self.servers.iter_mut().find(|server| server.transaction.as_ref().is_some_and(|id| id[..] == packet[8..20])) else { return false; };
        server.transaction = None;
        server.finished = true;
        if u16::from_be_bytes([packet[0], packet[1]]) == BINDING_SUCCESS { server.mapped = parse_mapped(packet); }
        true
    }

    pub(crate) fn mapped(&self) -> Vec<SocketAddr> {
        let mut found: Vec<SocketAddr> = Vec::new();
        for address in self.servers.iter().filter_map(|server| server.mapped) { if !found.contains(&address) { found.push(address); } }
        found
    }

    pub(crate) fn observations(&self) -> Vec<SocketAddr> {
        self.servers.iter().filter_map(|server| server.mapped).collect()
    }
}

fn parse_mapped(message: &[u8]) -> Option<SocketAddr> {
    if message.len() < 20 { return None; }
    let end = message.len().min(20 + u16::from_be_bytes([message[2], message[3]]) as usize);
    let (mut offset, mut plain) = (20, None);
    while offset + 4 <= end {
        let kind = u16::from_be_bytes([message[offset], message[offset + 1]]);
        let length = u16::from_be_bytes([message[offset + 2], message[offset + 3]]) as usize;
        let value = &message[offset + 4..(offset + 4 + length).min(end)];
        if (kind == XOR_MAPPED_ADDRESS || kind == MAPPED_ADDRESS) && value.len() >= 8 {
            let xor = kind == XOR_MAPPED_ADDRESS;
            let family = value[1];
            let port = u16::from_be_bytes([value[2], value[3]]) ^ if xor { (MAGIC_COOKIE >> 16) as u16 } else { 0 };
            if family == 0x01 {
                let ip = u32::from_be_bytes([value[4], value[5], value[6], value[7]]) ^ if xor { MAGIC_COOKIE } else { 0 };
                let address = SocketAddr::new(IpAddr::from(ip.to_be_bytes()), port);
                if xor { return Some(address); }
                plain = Some(address);
            } else if family == 0x02 && value.len() >= 20 {
                let mut octets = [0u8; 16];
                for i in 0..16 {
                    octets[i] = value[4 + i] ^ if xor { message[4 + i] } else { 0 };
                }
                let address = SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port);
                if xor { return Some(address); }
                plain = Some(address);
            }
        }
        offset += 4 + length + (4 - length % 4) % 4;
    }
    plain
}

const UDP_RELAY_REGISTER: u8 = 0xe1;
const UDP_RELAY_REGISTER_ACK: u8 = 0xe2;
const UDP_RELAY_UP: u8 = 0xe3;
const UDP_RELAY_DOWN: u8 = 0xe4;
const UDP_RELAY_PROBE: u8 = 0xe5;
const UDP_RELAY_PROBE_ACK: u8 = 0xe6;
pub(crate) const SESSION_BYTES: usize = 8;
pub(crate) const KEY_BYTES: usize = 32;
const COOKIE_BYTES: usize = 16;
const HASH_BYTES: usize = 8;
const MAC_BYTES: usize = 16;
const COUNTER_BYTES: usize = 8;
pub(crate) const UP_OVERHEAD: usize = 1 + SESSION_BYTES + COUNTER_BYTES + HASH_BYTES + MAC_BYTES;
const MAX_UDP_PAYLOAD: usize = 1350;
const PROBE_BYTES: usize = 1350;
const PROBE_MIN_BYTES: usize = 1 + SESSION_BYTES + COUNTER_BYTES + MAC_BYTES;
const MAX_DATAGRAM_BYTES: usize = 65_000;

const REGISTER_RETRY_US: u64 = 1_000_000;
const REGISTER_SLOW_RETRY_US: u64 = 5_000_000;
const SLOW_RETRY_AFTER_US: u64 = 10_000_000;
const KEEPALIVE_US: u64 = 15_000_000;
const ACTIVE_REFRESH_US: u64 = 2_000_000;
const ACTIVE_WINDOW_US: u64 = 5_000_000;
const UNACKED_DOWN_US: u64 = 4_000_000;
const UNACKED_DOWN_MAX_US: u64 = 8_000_000;
const ACK_FRESH_US: u64 = 40_000_000;
const RESOLVE_REFRESH_US: u64 = 300_000_000;
const RESOLVE_RETRY_FIRST_US: u64 = 2_000_000;
const RESOLVE_RETRY_MAX_US: u64 = 60_000_000;
const RESOLVE_WHEN_DOWN_US: u64 = 30_000_000;
const PROBE_RETRY_US: u64 = 1_000_000;
const PROBE_RETRY_MAX_US: u64 = 2_500_000;
const PROBE_TIMEOUT_US: u64 = 2_500_000;
const PROBE_TIMEOUT_MAX_US: u64 = 6_000_000;
const PROBE_FRESH_US: u64 = 3_000_000;
const DATA_SILENCE_US: u64 = 4_000_000;
const DATA_SILENCE_MIN_RESENDS: u32 = 3;
const DATA_SILENCE_MIN_SPAN_US: u64 = 1_000_000;
const STALL_WINDOW_US: u64 = 60_000_000;
const STALL_COUNT: usize = 2;
const RETRANSMIT_SAMPLE_US: u64 = 1_000_000;
const RETRANSMIT_WINDOW_US: u64 = 5_000_000;
const RETRANSMIT_MIN_SEGMENTS: u64 = 6;
const HEALTHY_PEER_MIN_ACK_BYTES: u64 = 1_200;
const HIGH_RTT_US: u64 = 500_000;
const MIN_HEALTHY_PROGRESS_WINDOWS: u32 = 3;
const UNACKED_FLAP_WINDOW_US: u64 = 120_000_000;
const UNACKED_FLAP_THRESHOLD: usize = 3;
const LEGACY_COOLDOWNS_US: [u64; 3] = [30_000_000, 300_000_000, 1_800_000_000];
const PROBE_COOLDOWNS_US: [u64; 5] = [15_000_000, 30_000_000, 60_000_000, 120_000_000, 300_000_000];
const MAX_PENDING_REGISTRATIONS: usize = 16;

fn select_relay_server(current: Option<SocketAddr>, candidates: &[SocketAddr], prefer_alternate: bool) -> Option<SocketAddr> {
    let first = *candidates.first()?;
    let Some(cur) = current else { return Some(first); };
    if !candidates.contains(&cur) { return Some(first); }
    if !prefer_alternate { return Some(cur); }
    let mut ordered: Vec<SocketAddr> = candidates.to_vec();
    ordered.sort_unstable();
    ordered.dedup();
    let idx = ordered.iter().position(|addr| *addr == cur).unwrap_or(0);
    Some(ordered[(idx + 1) % ordered.len()])
}

pub(crate) fn peer_hash(device_id: &str) -> [u8; HASH_BYTES] {
    let mut context = digest::Context::new(&digest::SHA256);
    context.update(b"cindy-agent-net/udp-relay/1\0");
    context.update(device_id.as_bytes());
    context.finish().as_ref()[..HASH_BYTES].try_into().expect("sha256 is longer")
}

fn mac(key: &[u8], parts: &[&[u8]]) -> [u8; MAC_BYTES] {
    let mut context = hmac::Context::with_key(&hmac::Key::new(hmac::HMAC_SHA256, key));
    for part in parts { context.update(part); }
    context.sign().as_ref()[..MAC_BYTES].try_into().expect("sha256 is longer")
}
fn same(expected: &[u8], actual: &[u8]) -> bool {
    expected.len() == actual.len() && expected.iter().zip(actual).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Credentials { pub session: [u8; SESSION_BYTES], pub key: [u8; KEY_BYTES], pub probe: bool }
impl Drop for Credentials { fn drop(&mut self) { zeroize::Zeroize::zeroize(&mut self.key); } }

pub(crate) fn encode_register(credentials: &Credentials, counter: u64, receiving: bool, cookie: Option<&[u8; COOKIE_BYTES]>) -> Vec<u8> {
    let mut packet = Vec::with_capacity(1 + SESSION_BYTES + COUNTER_BYTES + 1 + COOKIE_BYTES + MAC_BYTES);
    packet.push(UDP_RELAY_REGISTER);
    packet.extend_from_slice(&credentials.session);
    packet.extend_from_slice(&counter.to_be_bytes());
    packet.push(receiving as u8);
    packet.extend_from_slice(cookie.unwrap_or(&[0; COOKIE_BYTES]));
    let tag = mac(&credentials.key, &[&packet]);
    packet.extend_from_slice(&tag);
    packet
}

pub(crate) fn encode_up(credentials: &Credentials, counter: u64, destination: &[u8; HASH_BYTES], datagram: &[u8]) -> Vec<u8> {
    let mut packet = Vec::with_capacity(UP_OVERHEAD + datagram.len());
    packet.push(UDP_RELAY_UP);
    packet.extend_from_slice(&credentials.session);
    packet.extend_from_slice(&counter.to_be_bytes());
    packet.extend_from_slice(destination);
    let tag = mac(&credentials.key, &[&packet, datagram]);
    packet.extend_from_slice(&tag);
    packet.extend_from_slice(datagram);
    packet
}

fn verify_register_ack(packet: &[u8], credentials: &Credentials) -> Option<(u64, bool, [u8; COOKIE_BYTES])> {
    let counter_end = 1 + COUNTER_BYTES;
    let end = counter_end + 1 + COOKIE_BYTES;
    if packet.first() != Some(&UDP_RELAY_REGISTER_ACK) || packet.len() != end + MAC_BYTES { return None; }
    if !same(&mac(&credentials.key, &[&packet[..end], &credentials.session]), &packet[end..]) { return None; }
    Some((u64::from_be_bytes(packet[1..counter_end].try_into().ok()?), packet[counter_end] == 1, packet[counter_end + 1..end].try_into().ok()?))
}

fn verify_down<'a>(packet: &'a [u8], key: &[u8]) -> Option<([u8; HASH_BYTES], &'a [u8])> {
    let header_end = 1 + HASH_BYTES;
    let mac_end = header_end + MAC_BYTES;
    if packet.first() != Some(&UDP_RELAY_DOWN) || packet.len() <= mac_end || packet.len() - mac_end > MAX_DATAGRAM_BYTES { return None; }
    let datagram = &packet[mac_end..];
    if !same(&mac(key, &[&packet[..header_end], datagram]), &packet[header_end..mac_end]) { return None; }
    Some((packet[1..header_end].try_into().ok()?, datagram))
}

pub(crate) fn encode_probe(credentials: &Credentials, counter: u64, total_bytes: usize) -> Vec<u8> {
    let size = total_bytes.clamp(PROBE_MIN_BYTES, MAX_UDP_PAYLOAD);
    let pad_len = size - PROBE_MIN_BYTES;
    let mut packet = Vec::with_capacity(size);
    packet.push(UDP_RELAY_PROBE);
    packet.extend_from_slice(&credentials.session);
    packet.extend_from_slice(&counter.to_be_bytes());
    let padding = vec![0u8; pad_len];
    let tag = mac(&credentials.key, &[&packet, &padding]);
    packet.extend_from_slice(&tag);
    packet.extend_from_slice(&padding);
    packet
}

fn verify_probe_ack(packet: &[u8], credentials: &Credentials) -> Option<u64> {
    let header_end = 1 + COUNTER_BYTES;
    let mac_end = header_end + MAC_BYTES;
    if packet.first() != Some(&UDP_RELAY_PROBE_ACK) || packet.len() < mac_end || packet.len() > MAX_UDP_PAYLOAD { return None; }
    let padding = &packet[mac_end..];
    if !same(&mac(&credentials.key, &[&packet[..header_end], &credentials.session, padding]), &packet[header_end..mac_end]) { return None; }
    Some(u64::from_be_bytes(packet[1..header_end].try_into().ok()?))
}

pub(crate) enum Intercepted<'a> { NotRelay, Consumed, Deliver([u8; HASH_BYTES], &'a [u8]) }

#[derive(Clone, Copy)]
struct PeerRelayTrack {
    relay: bool,
    last_retrans: u64,
    last_sent: u64,
    last_acked: u64,
    relay_retrans: u64,
    relay_sent: u64,
    relay_acked: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct RttSample {
    us: u64,
    acked_at: u64,
}

#[derive(Clone, Copy)]
struct ProbeTiming {
    started_at: u64,
    retry_us: u64,
    timeout_us: u64,
}

struct SendWindowSample {
    at: u64,
    received: u64,
    retransmitted: u64,
    sent: u64,
    acked: u64,
    peers: BTreeMap<u32, (u64, u64, u64)>,
}

pub(crate) struct RelayUdp {
    pub(crate) server_name: String,
    host: String,
    port: u16,
    lookup: Option<Lookup>,
    server: Option<SocketAddr>,
    prefer_alternate_server: bool,
    credentials: Option<Credentials>,
    counter: u64,
    up_counter: u64,
    probe_counter: u64,
    cookie: Option<[u8; COOKIE_BYTES]>,
    pending: BTreeMap<u64, (u64, Option<[u8; COOKIE_BYTES]>, Option<RttSample>)>,
    pending_probes: BTreeMap<u64, (u64, Option<RttSample>)>,
    acked_at: Option<u64>,
    rtt_sample: Option<RttSample>,
    proven_address: bool,
    probe_verified: bool,
    probe_acked_at: Option<u64>,
    probe_timing: Option<ProbeTiming>,
    probe_last_sent_at: Option<u64>,
    unacked_since: Option<u64>,
    registered_at: Option<u64>,
    sent_at: Option<u64>,
    silent_since: Option<u64>,
    silent_resends: u32,
    silent_last_send: Option<u64>,
    stalls: Vec<u64>,
    stalled_peers: BTreeMap<String, u64>,
    received_udp_datagrams: u64,
    healthy_since: Option<u64>,
    last_healthy_progress_at: Option<u64>,
    healthy_progress_windows: u32,
    peer_tracks: BTreeMap<u32, PeerRelayTrack>,
    total_relay_retrans: u64,
    total_relay_sent: u64,
    total_relay_acked: u64,
    send_samples: Vec<SendWindowSample>,
    last_sample_at: Option<u64>,
    last_healthy_peer_at: Option<u64>,
    unacked_streak_at: Option<u64>,
    last_tick_up: bool,
    unacked_flaps: Vec<u64>,
    suspended_until: Option<u64>,
    suspended_for_us: u64,
    suspension_reason: &'static str,
    suspensions: usize,
    resolved_at: Option<u64>,
    next_resolve_at: u64,
    resolve_retry_us: u64,
}

impl RelayUdp {
    pub(crate) fn new(server_name: &str) -> Option<Self> {
        let (host, port) = split_host_port(server_name)?;
        Some(Self { server_name: server_name.to_owned(), host, port, lookup: None, server: None, prefer_alternate_server: false, credentials: None,
            counter: 0, up_counter: 0, probe_counter: 0, cookie: None, pending: BTreeMap::new(), pending_probes: BTreeMap::new(), acked_at: None,
            rtt_sample: None, proven_address: false, probe_verified: false, probe_acked_at: None, probe_timing: None, probe_last_sent_at: None,
            unacked_since: None, registered_at: None, sent_at: None, silent_since: None, silent_resends: 0, silent_last_send: None,
            stalls: Vec::new(), stalled_peers: BTreeMap::new(), received_udp_datagrams: 0, healthy_since: None, last_healthy_progress_at: None,
            healthy_progress_windows: 0, peer_tracks: BTreeMap::new(), total_relay_retrans: 0, total_relay_sent: 0, total_relay_acked: 0,
            send_samples: Vec::new(), last_sample_at: None, last_healthy_peer_at: None, unacked_streak_at: None, last_tick_up: false, unacked_flaps: Vec::new(), suspended_until: None,
            suspended_for_us: 0, suspension_reason: "", suspensions: 0, resolved_at: None, next_resolve_at: 0, resolve_retry_us: RESOLVE_RETRY_FIRST_US })
    }

    fn probe_supported(&self) -> bool { self.credentials.as_ref().is_some_and(|c| c.probe) }

    fn recent_rtt_us(&self, now: u64) -> Option<u64> {
        self.rtt_sample.filter(|sample| now.saturating_sub(sample.acked_at) < ACK_FRESH_US).map(|sample| sample.us)
    }

    fn record_rtt(&mut self, sent_at: u64, sample_at_send: Option<RttSample>, now: u64) {
        let us = now.saturating_sub(sent_at);
        if let Some(current) = self.rtt_sample && sample_at_send != Some(current) && us > current.us {
            return;
        }
        self.rtt_sample = Some(RttSample { us, acked_at: now });
    }

    pub(crate) fn set_server(&mut self, server_name: &str) -> bool {
        if self.server_name == server_name { return true; }
        let Some((host, port)) = split_host_port(server_name) else { return false; };
        self.server_name = server_name.to_owned();
        self.host = host;
        self.port = port;
        self.lookup = None;
        self.prefer_alternate_server = false;
        self.resolved_at = None;
        self.next_resolve_at = 0;
        self.resolve_retry_us = RESOLVE_RETRY_FIRST_US;
        let numeric = self.host.parse::<IpAddr>().ok()
            .map(|ip| SocketAddr::new(ip, self.port));
        if numeric.is_none() || numeric != self.server {
            self.server = None;
            self.reset_registration();
        }
        true
    }

    pub(crate) fn set_credentials(&mut self, credentials: Option<Credentials>) {
        if self.credentials == credentials { return; }
        self.credentials = credentials;
        self.counter = 0;
        self.up_counter = 0;
        self.probe_counter = 0;
        self.reset_registration();
    }

    pub(crate) fn network_changed(&mut self, now: u64, socket: &Udp) {
        self.suspended_until = None;
        self.suspended_for_us = 0;
        self.suspension_reason = "";
        self.suspensions = 0;
        self.last_tick_up = false;
        self.unacked_flaps.clear();
        self.prefer_alternate_server = false;
        self.silent_since = None;
        self.silent_resends = 0;
        self.silent_last_send = None;
        self.stalls.clear();
        self.stalled_peers.clear();
        self.last_healthy_peer_at = None;
        self.reset_send_window();
        self.proven_address = false;
        self.probe_verified = false;
        self.probe_acked_at = None;
        self.probe_timing = None;
        self.probe_last_sent_at = None;
        self.pending_probes.clear();
        self.pending.clear();
        self.acked_at = None;
        self.rtt_sample = None;
        self.unacked_since = None;
        self.registered_at = None;
        self.cookie = None;
        self.resolve_retry_us = RESOLVE_RETRY_FIRST_US;
        self.next_resolve_at = now;
        if self.server.is_some() && self.credentials.is_some() { self.register(now, socket); }
    }

    pub(crate) fn note_inbound(&mut self, via_udp: bool) {
        self.silent_since = None;
        self.silent_resends = 0;
        if via_udp { self.received_udp_datagrams = self.received_udp_datagrams.saturating_add(1); }
    }

    pub(crate) fn sample_due(&self, now: u64) -> bool {
        self.up(now) && self.last_sample_at.is_none_or(|at| now.saturating_sub(at) >= RETRANSMIT_SAMPLE_US)
    }

    pub(crate) fn note_stall(&mut self, now: u64, socket: &Udp, peer: Option<&str>) {
        if !self.up(now) { return; }
        self.clear_healthy_progress();
        self.stalls.retain(|at| now.saturating_sub(*at) < STALL_WINDOW_US);
        self.stalled_peers.retain(|_, at| now.saturating_sub(*at) < STALL_WINDOW_US);
        self.stalls.push(now);
        if let Some(id) = peer.filter(|id| !id.is_empty()) {
            self.stalled_peers.insert(id.to_owned(), now);
        }
        let multi_peer = self.stalled_peers.len() >= 2;
        if self.stalls.len() >= STALL_COUNT || multi_peer {
            self.stalls.clear();
            self.report_anomaly("request-timeouts", now, socket, multi_peer);
        }
    }

    pub(crate) fn observe_relayed_sends(&mut self, now: u64, socket: &Udp, connections: &[(u32, bool, u64, u64, u64)]) {
        if !self.up(now) {
            self.reset_send_window();
            return;
        }
        if self.last_sample_at.is_some_and(|at| now.saturating_sub(at) < RETRANSMIT_SAMPLE_US) { return; }
        self.last_sample_at = Some(now);
        let mut active_ids = BTreeMap::new();
        let mut peers = BTreeMap::new();
        for &(id, relay, retrans, sent, acked) in connections {
            active_ids.insert(id, ());
            let entry = self.peer_tracks.entry(id).or_insert(PeerRelayTrack {
                relay, last_retrans: retrans, last_sent: sent, last_acked: acked,
                relay_retrans: 0, relay_sent: 0, relay_acked: 0,
            });
            if entry.relay && relay {
                let d_retrans = retrans.saturating_sub(entry.last_retrans);
                let d_sent = sent.saturating_sub(entry.last_sent);
                let d_acked = acked.saturating_sub(entry.last_acked);
                self.total_relay_retrans = self.total_relay_retrans.saturating_add(d_retrans);
                self.total_relay_sent = self.total_relay_sent.saturating_add(d_sent);
                self.total_relay_acked = self.total_relay_acked.saturating_add(d_acked);
                entry.relay_retrans = entry.relay_retrans.saturating_add(d_retrans);
                entry.relay_sent = entry.relay_sent.saturating_add(d_sent);
                entry.relay_acked = entry.relay_acked.saturating_add(d_acked);
            }
            entry.relay = relay;
            entry.last_retrans = retrans;
            entry.last_sent = sent;
            entry.last_acked = acked;
            if relay { peers.insert(id, (entry.relay_retrans, entry.relay_sent, entry.relay_acked)); }
        }
        self.peer_tracks.retain(|id, _| active_ids.contains_key(id));
        if self.send_samples.last().is_some_and(|last| now.saturating_sub(last.at) >= RETRANSMIT_WINDOW_US) {
            self.send_samples.clear();
            self.unacked_streak_at = None;
        }
        self.send_samples.push(SendWindowSample {
            at: now, received: self.received_udp_datagrams, retransmitted: self.total_relay_retrans,
            sent: self.total_relay_sent, acked: self.total_relay_acked, peers,
        });
        while self.send_samples.len() > 1 && now.saturating_sub(self.send_samples[1].at) >= RETRANSMIT_WINDOW_US {
            self.send_samples.remove(0);
        }
        let first = &self.send_samples[0];
        if now.saturating_sub(first.at) < RETRANSMIT_WINDOW_US { return; }
        let retrans = self.total_relay_retrans.saturating_sub(first.retransmitted);
        let sent = self.total_relay_sent.saturating_sub(first.sent);
        let acked = self.total_relay_acked.saturating_sub(first.acked);
        let last = self.send_samples.last().expect("pushed above");
        let mut healthy_peers = 0usize;
        let mut degraded_peers = 0usize;
        for (id, &(r, s, a)) in &last.peers {
            let Some(&(pr, ps, pa)) = first.peers.get(id) else { continue; };
            let da = a.saturating_sub(pa);
            let dr = r.saturating_sub(pr);
            let ds = s.saturating_sub(ps);
            let peer_degraded = (dr >= RETRANSMIT_MIN_SEGMENTS && dr.saturating_mul(4) >= ds.max(1))
                || (ds >= RETRANSMIT_MIN_SEGMENTS && da == 0);
            if peer_degraded {
                degraded_peers += 1;
            } else if da >= HEALTHY_PEER_MIN_ACK_BYTES {
                healthy_peers += 1;
            }
        }
        let another_peer_healthy = last.peers.len() >= 2 && healthy_peers > 0 && degraded_peers <= 1;
        if another_peer_healthy {
            self.last_healthy_peer_at = Some(now);
        } else if degraded_peers >= 2 {
            self.last_healthy_peer_at = None;
        }
        let high_retransmit = retrans >= RETRANSMIT_MIN_SEGMENTS && retrans.saturating_mul(4) >= sent.max(1);
        if high_retransmit && !another_peer_healthy {
            self.clear_healthy_progress();
            let high_rtt = self.recent_rtt_us(now).unwrap_or(0) >= HIGH_RTT_US;
            if acked == 0 && !high_rtt {
                self.reset_send_window();
                self.report_anomaly("unacked-sends", now, socket, degraded_peers >= 2);
            } else if self.unacked_streak_at.is_none() {
                self.unacked_streak_at = Some(now);
            } else if self.unacked_streak_at.is_some_and(|at| now.saturating_sub(at) >= RETRANSMIT_WINDOW_US) {
                self.reset_send_window();
                self.report_anomaly("unacked-sends", now, socket, degraded_peers >= 2);
            }
            return;
        }
        self.unacked_streak_at = None;
        if self.suspensions == 0 { return; }
        if sent > 0 && acked == 0 {
            self.clear_healthy_progress();
            return;
        }
        let bidirectional_progress = self.sent_at.is_some_and(|at| at > first.at)
            && self.received_udp_datagrams > first.received
            && acked > 0;
        if !bidirectional_progress { return; }
        if let Some(last_progress) = self.last_healthy_progress_at {
            if now.saturating_sub(last_progress) < RETRANSMIT_WINDOW_US
                || self.sent_at.is_none_or(|at| at < last_progress.saturating_add(RETRANSMIT_WINDOW_US))
            {
                return;
            }
        }
        let since = *self.healthy_since.get_or_insert(now);
        self.last_healthy_progress_at = Some(now);
        self.healthy_progress_windows = self.healthy_progress_windows.saturating_add(1);
        if self.healthy_progress_windows >= MIN_HEALTHY_PROGRESS_WINDOWS && now.saturating_sub(since) >= STALL_WINDOW_US {
            self.suspensions = 0;
            self.unacked_flaps.clear();
            self.prefer_alternate_server = false;
            self.clear_healthy_progress();
        }
    }

    fn report_anomaly(&mut self, reason: &'static str, now: u64, socket: &Udp, multi_peer: bool) {
        if !self.probe_supported() {
            if reason == "request-timeouts"
                && !multi_peer
                && self.last_healthy_peer_at.is_some_and(|at| now.saturating_sub(at) <= RETRANSMIT_WINDOW_US)
            {
                self.stalls.clear();
                return;
            }
            self.suspend(reason, now, socket);
            return;
        }
        self.silent_since = None;
        self.silent_resends = 0;
        self.stalls.clear();
        self.stalled_peers.clear();
        self.unacked_streak_at = None;
        if self.probe_acked_at.is_some_and(|at| now.saturating_sub(at) < PROBE_FRESH_US) {
            self.reset_send_window();
            return;
        }
        self.clear_healthy_progress();
        if self.probe_timing.is_none() {
            self.start_probe(now, socket);
        }
    }

    fn clear_healthy_progress(&mut self) {
        self.healthy_since = None;
        self.last_healthy_progress_at = None;
        self.healthy_progress_windows = 0;
    }

    fn reset_send_window(&mut self) {
        self.send_samples.clear();
        self.last_sample_at = None;
        self.last_healthy_peer_at = None;
        self.unacked_streak_at = None;
        self.clear_healthy_progress();
    }

    fn reset_registration(&mut self) {
        self.cookie = None;
        self.proven_address = false;
        self.probe_verified = false;
        self.probe_acked_at = None;
        self.probe_timing = None;
        self.probe_last_sent_at = None;
        self.pending_probes.clear();
        self.pending.clear();
        self.acked_at = None;
        self.rtt_sample = None;
        self.unacked_since = None;
        self.registered_at = None;
        self.silent_since = None;
        self.silent_resends = 0;
        self.silent_last_send = None;
        self.stalls.clear();
        self.stalled_peers.clear();
        self.reset_send_window();
    }

    fn suspended(&self, now: u64) -> bool { self.suspended_until.is_some_and(|until| now < until) }

    pub(crate) fn verified_at(&self) -> Option<u64> {
        match (self.acked_at, self.probe_acked_at) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        }
    }

    pub(crate) fn unacked_duration_us(&self, now: u64) -> u64 {
        self.unacked_since.map_or(0, |since| now.saturating_sub(since))
    }

    pub(crate) fn probe_registration_now(&mut self, now: u64, socket: &Udp) {
        if self.server.is_none() || self.credentials.is_none() { return; }
        if self.registered_at.is_some_and(|at| now.saturating_sub(at) < REGISTER_RETRY_US) { return; }
        self.register(now, socket);
    }

    fn unacked_down_us(&self, now: u64) -> u64 {
        self.recent_rtt_us(now)
            .map_or(UNACKED_DOWN_US, |rtt| rtt.saturating_mul(8).clamp(UNACKED_DOWN_US, UNACKED_DOWN_MAX_US))
    }

    pub(crate) fn up(&self, now: u64) -> bool {
        self.server.is_some() && self.credentials.is_some()
            && self.acked_at.is_some_and(|at| now.saturating_sub(at) < ACK_FRESH_US)
            && self.unacked_since.is_none_or(|at| now.saturating_sub(at) < self.unacked_down_us(now))
            && !self.suspended(now)
            && (!self.probe_supported() || self.probe_verified)
    }

    pub(crate) fn route(&self, now: u64) -> Value {
        let up = self.up(now);
        let mut route = json!({"via": if up { "udp" } else { "websocket" }, "rttMs": if up { self.recent_rtt_us(now).map(|us| (us + 500) / 1000) } else { None }});
        if self.suspended(now) {
            route["udpSuspension"] = json!({"reason": self.suspension_reason, "cooldownMs": self.suspended_for_us / 1000});
        }
        route
    }

    pub(crate) fn send(&mut self, now: u64, socket: &Udp, destination: &[u8; HASH_BYTES], datagram: &[u8]) -> bool {
        if !self.up(now) || datagram.len() + UP_OVERHEAD > MAX_UDP_PAYLOAD { return false; }
        let (Some(server), Some(credentials)) = (self.server, self.credentials.as_ref()) else { return false; };
        self.up_counter += 1;
        if socket.send_to(&encode_up(credentials, self.up_counter, destination, datagram), server).is_err() { return false; }
        self.sent_at = Some(now);
        if self.silent_since.is_none() { self.silent_since = Some(now); self.silent_resends = 0; } else { self.silent_resends += 1; }
        self.silent_last_send = Some(now);
        true
    }

    pub(crate) fn intercept<'a>(&mut self, now: u64, socket: &Udp, packet: &'a [u8]) -> Intercepted<'a> {
        if packet.is_empty() || !(UDP_RELAY_REGISTER..=UDP_RELAY_PROBE_ACK).contains(&packet[0]) { return Intercepted::NotRelay; }
        let Some(credentials) = self.credentials.as_ref() else { return Intercepted::Consumed; };
        if packet[0] == UDP_RELAY_REGISTER_ACK {
            if let Some((counter, proven, cookie)) = verify_register_ack(packet, credentials) { self.acknowledge(now, socket, counter, proven, cookie); }
            return Intercepted::Consumed;
        }
        if packet[0] == UDP_RELAY_PROBE_ACK {
            if let Some(counter) = verify_probe_ack(packet, credentials) { self.acknowledge_probe(now, socket, counter); }
            return Intercepted::Consumed;
        }
        if packet[0] == UDP_RELAY_DOWN && let Some((source, datagram)) = verify_down(packet, &credentials.key) {
            return Intercepted::Deliver(source, datagram);
        }
        Intercepted::Consumed
    }

    fn acknowledge(&mut self, now: u64, socket: &Udp, counter: u64, proven: bool, cookie: [u8; COOKIE_BYTES]) {
        let Some(&(sent_at, sent_cookie, sample_at_send)) = self.pending.get(&counter) else { return; };
        if now.saturating_sub(sent_at) >= self.unacked_down_us(now) { return; }
        let was_up = self.up(now);
        self.pending.retain(|pending, _| *pending > counter);
        self.acked_at = Some(now);
        self.record_rtt(sent_at, sample_at_send, now);
        self.unacked_since = self.pending.values().map(|(at, _, _)| *at).min();
        self.cookie = Some(cookie);
        self.proven_address = proven;
        if !was_up && self.up(now) { self.reset_send_window(); }
        let suspended = self.suspended(now);
        if self.probe_supported() && proven && !self.probe_verified && !suspended && self.probe_timing.is_none() {
            self.start_probe(now, socket);
            return;
        }
        if !proven && sent_cookie != Some(cookie) { self.register(now, socket); }
        else if !suspended && !was_up && self.up(now) { self.register(now, socket); }
    }

    fn acknowledge_probe(&mut self, now: u64, socket: &Udp, counter: u64) {
        let Some(timing) = self.probe_timing else { return; };
        let Some(&(sent_at, sample_at_send)) = self.pending_probes.get(&counter) else { return; };
        if now.saturating_sub(timing.started_at) >= timing.timeout_us { return; }
        let was_up = self.up(now);
        self.pending_probes.clear();
        self.probe_timing = None;
        self.probe_acked_at = Some(now);
        self.record_rtt(sent_at, sample_at_send, now);
        self.probe_verified = true;
        self.suspended_until = None;
        self.suspended_for_us = 0;
        self.suspension_reason = "";
        self.silent_since = None;
        self.silent_resends = 0;
        self.stalls.clear();
        self.stalled_peers.clear();
        self.reset_send_window();
        if !was_up && self.up(now) { self.register(now, socket); }
    }

    fn start_probe(&mut self, now: u64, socket: &Udp) {
        if self.server.is_none() || !self.probe_supported() { return; }
        let rtt = self.recent_rtt_us(now).unwrap_or(0);
        let retry_us = rtt.saturating_add(rtt / 2).clamp(PROBE_RETRY_US, PROBE_RETRY_MAX_US);
        let timeout_us = rtt.saturating_mul(3).saturating_add(retry_us).clamp(PROBE_TIMEOUT_US, PROBE_TIMEOUT_MAX_US);
        self.probe_timing = Some(ProbeTiming { started_at: now, retry_us, timeout_us });
        self.send_probe(now, socket);
    }

    fn send_probe(&mut self, now: u64, socket: &Udp) {
        let (Some(server), Some(credentials)) = (self.server, self.credentials.as_ref()) else { return; };
        self.probe_last_sent_at = Some(now);
        self.probe_counter += 1;
        let packet = encode_probe(credentials, self.probe_counter, PROBE_BYTES);
        self.pending_probes.insert(self.probe_counter, (now, self.rtt_sample));
        if self.pending_probes.len() > MAX_PENDING_REGISTRATIONS && let Some(oldest) = self.pending_probes.keys().next().copied() {
            self.pending_probes.remove(&oldest);
        }
        let _ = socket.send_to(&packet, server);
    }

    fn suspend(&mut self, reason: &'static str, now: u64, socket: &Udp) {
        let cooldown = if self.probe_supported() {
            PROBE_COOLDOWNS_US[self.suspensions.min(PROBE_COOLDOWNS_US.len() - 1)]
        } else {
            LEGACY_COOLDOWNS_US[self.suspensions.min(LEGACY_COOLDOWNS_US.len() - 1)]
        };
        self.suspensions = self.suspensions.saturating_add(1);
        self.suspended_until = Some(now.saturating_add(cooldown));
        self.suspended_for_us = cooldown;
        self.suspension_reason = reason;
        self.prefer_alternate_server = true;
        self.probe_verified = false;
        self.probe_timing = None;
        self.pending_probes.clear();
        self.silent_since = None;
        self.silent_resends = 0;
        self.stalls.clear();
        self.stalled_peers.clear();
        self.reset_send_window();
        self.register(now, socket);
    }

    fn apply_resolved_candidates(&mut self, now: u64, candidates: &[SocketAddr]) {
        let unacked_down = self.unacked_since.is_some_and(|at| now.saturating_sub(at) >= self.unacked_down_us(now));
        let prefer_alt = self.prefer_alternate_server || unacked_down;
        match select_relay_server(self.server, candidates, prefer_alt) {
            Some(address) => {
                self.resolved_at = Some(now);
                self.next_resolve_at = now + RESOLVE_REFRESH_US;
                self.resolve_retry_us = RESOLVE_RETRY_FIRST_US;
                if self.server != Some(address) {
                    self.server = Some(address);
                    self.prefer_alternate_server = false;
                    self.reset_registration();
                } else if prefer_alt && candidates.len() <= 1 {
                    self.prefer_alternate_server = false;
                }
            },
            None => {
                self.next_resolve_at = now + self.resolve_retry_us;
                self.resolve_retry_us = (self.resolve_retry_us * 2).min(RESOLVE_RETRY_MAX_US);
            },
        }
    }

    pub(crate) fn tick(&mut self, now: u64, socket: &Udp) {
        if let Some(candidates) = self.lookup.as_ref().and_then(Lookup::take) {
            self.lookup = None;
            self.apply_resolved_candidates(now, &candidates);
        }
        let down_too_long = self.server.is_some() && self.credentials.is_some() && !self.up(now) && !self.suspended(now)
            && self.resolved_at.is_none_or(|at| now.saturating_sub(at) >= RESOLVE_WHEN_DOWN_US)
            && self.unacked_since.is_none_or(|at| now.saturating_sub(at) >= RESOLVE_WHEN_DOWN_US);
        if self.lookup.is_none() && (now >= self.next_resolve_at || (down_too_long && self.resolve_retry_us == RESOLVE_RETRY_FIRST_US)) {
            self.lookup = Some(Lookup::start(&self.host, self.port, socket.has_v6()));
        }
        if self.server.is_none() || self.credentials.is_none() { return; }
        let is_up_now = self.up(now);
        if self.last_tick_up && !is_up_now && !self.suspended(now) {
            self.unacked_flaps.retain(|at| now.saturating_sub(*at) < UNACKED_FLAP_WINDOW_US);
            self.unacked_flaps.push(now);
            if self.unacked_flaps.len() >= UNACKED_FLAP_THRESHOLD {
                self.unacked_flaps.clear();
                self.last_tick_up = false;
                self.suspend("unacked-sends", now, socket);
                return;
            }
        }
        self.last_tick_up = is_up_now;
        if let Some(timing) = self.probe_timing {
            if now.saturating_sub(timing.started_at) >= timing.timeout_us {
                self.suspend("probe-failed", now, socket);
                return;
            }
            if self.probe_last_sent_at.is_none_or(|at| now.saturating_sub(at) >= timing.retry_us) {
                self.send_probe(now, socket);
            }
        }
        if self.up(now)
            && let Some(since) = self.silent_since
            && let Some(last_send) = self.silent_last_send
            && now.saturating_sub(since) >= DATA_SILENCE_US
            && self.silent_resends >= DATA_SILENCE_MIN_RESENDS
            && last_send.saturating_sub(since) >= DATA_SILENCE_MIN_SPAN_US
        {
            self.report_anomaly("data-silence", now, socket, false);
        }
        if self.suspended(now) {
            if self.registered_at.is_none_or(|at| now.saturating_sub(at) >= KEEPALIVE_US) { self.register(now, socket); }
            return;
        }
        if self.suspended_until.is_some() {
            self.suspended_until = None;
            self.suspended_for_us = 0;
            self.suspension_reason = "";
            if self.prefer_alternate_server && self.lookup.is_none() {
                self.next_resolve_at = now;
            }
            if !self.probe_supported() && self.up(now) {
                self.register(now, socket);
                return;
            }
        }
        if self.probe_supported() && !self.probe_verified {
            let interval = if self.unacked_since.is_some() || !self.proven_address {
                if self.unacked_since.is_some_and(|at| now.saturating_sub(at) >= SLOW_RETRY_AFTER_US) { REGISTER_SLOW_RETRY_US } else { REGISTER_RETRY_US }
            } else { KEEPALIVE_US };
            if self.registered_at.is_none_or(|at| now.saturating_sub(at) >= interval) { self.register(now, socket); }
            if self.proven_address && self.acked_at.is_some_and(|at| now.saturating_sub(at) < ACK_FRESH_US) && self.probe_timing.is_none() {
                self.start_probe(now, socket);
            }
            return;
        }
        let interval = if self.unacked_since.is_some() || !self.up(now) {
            if self.unacked_since.is_some_and(|at| now.saturating_sub(at) >= SLOW_RETRY_AFTER_US) { REGISTER_SLOW_RETRY_US } else { REGISTER_RETRY_US }
        } else if self.sent_at.is_some_and(|at| now.saturating_sub(at) < ACTIVE_WINDOW_US) { ACTIVE_REFRESH_US } else { KEEPALIVE_US };
        if self.registered_at.is_none_or(|at| now.saturating_sub(at) >= interval) { self.register(now, socket); }
    }

    fn register(&mut self, now: u64, socket: &Udp) {
        let receiving = self.up(now);
        let (Some(server), Some(credentials)) = (self.server, self.credentials.as_ref()) else { return; };
        self.registered_at = Some(now);
        self.unacked_since.get_or_insert(now);
        self.counter += 1;
        let packet = encode_register(credentials, self.counter, receiving, self.cookie.as_ref());
        self.pending.insert(self.counter, (now, self.cookie, self.rtt_sample));
        if self.pending.len() > MAX_PENDING_REGISTRATIONS && let Some(oldest) = self.pending.keys().next().copied() { self.pending.remove(&oldest); }
        let _ = socket.send_to(&packet, server);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_register_ack_test(credentials: &Credentials, counter: u64, proven: bool, cookie: [u8; COOKIE_BYTES]) -> Vec<u8> {
        let mut packet = Vec::with_capacity(1 + COUNTER_BYTES + 1 + COOKIE_BYTES + MAC_BYTES);
        packet.push(UDP_RELAY_REGISTER_ACK);
        packet.extend_from_slice(&counter.to_be_bytes());
        packet.push(proven as u8);
        packet.extend_from_slice(&cookie);
        let tag = mac(&credentials.key, &[&packet, &credentials.session]);
        packet.extend_from_slice(&tag);
        packet
    }

    fn encode_probe_ack_test(credentials: &Credentials, counter: u64, probe_size: usize) -> Vec<u8> {
        let min_ack = 1 + COUNTER_BYTES + MAC_BYTES;
        let ack_size = probe_size.saturating_sub(SESSION_BYTES).max(min_ack);
        let padding = vec![0u8; ack_size - min_ack];
        let mut packet = Vec::with_capacity(ack_size);
        packet.push(UDP_RELAY_PROBE_ACK);
        packet.extend_from_slice(&counter.to_be_bytes());
        let tag = mac(&credentials.key, &[&packet, &credentials.session, &padding]);
        packet.extend_from_slice(&tag);
        packet.extend_from_slice(&padding);
        packet
    }

    #[test]
    fn full_size_probe_gates_admission_handles_blackhole_and_recovers_on_network_change() {
        let relay_sock = UdpSocket::bind("127.0.0.1:0").expect("bind relay");
        relay_sock.set_read_timeout(Some(std::time::Duration::from_millis(20))).expect("timeout");
        let relay_addr = relay_sock.local_addr().expect("addr");
        let client_raw = UdpSocket::bind("127.0.0.1:0").expect("bind client");
        client_raw.set_nonblocking(true).expect("nonblocking");
        let client_sock = Udp::new(client_raw);

        let creds = Credentials { session: [1; SESSION_BYTES], key: [2; KEY_BYTES], probe: true };
        let cookie = [7; COOKIE_BYTES];
        let mut relay = RelayUdp::new(&relay_addr.to_string()).expect("relay");
        relay.set_credentials(Some(creds.clone()));

        let mut now: u64 = 1_000_000;
        let pump = |relay: &mut RelayUdp, now: u64, answer_probes: bool| -> Vec<(u8, usize)> {
            let mut seen = Vec::new();
            let mut buf = [0u8; 2048];
            while let Ok((len, _)) = relay_sock.recv_from(&mut buf) {
                let pkt = &buf[..len];
                seen.push((pkt[0], len));
                if pkt[0] == UDP_RELAY_REGISTER && len == 1 + SESSION_BYTES + COUNTER_BYTES + 1 + COOKIE_BYTES + MAC_BYTES {
                    let counter = u64::from_be_bytes(pkt[1 + SESSION_BYTES..1 + SESSION_BYTES + COUNTER_BYTES].try_into().unwrap());
                    let sent_cookie: [u8; COOKIE_BYTES] = pkt[1 + SESSION_BYTES + COUNTER_BYTES + 1..1 + SESSION_BYTES + COUNTER_BYTES + 1 + COOKIE_BYTES].try_into().unwrap();
                    let ack = encode_register_ack_test(&creds, counter, sent_cookie == cookie, cookie);
                    let _ = relay.intercept(now, &client_sock, &ack);
                } else if pkt[0] == UDP_RELAY_PROBE && answer_probes {
                    let counter = u64::from_be_bytes(pkt[1 + SESSION_BYTES..1 + SESSION_BYTES + COUNTER_BYTES].try_into().unwrap());
                    let ack = encode_probe_ack_test(&creds, counter, len);
                    let _ = relay.intercept(now, &client_sock, &ack);
                }
            }
            seen
        };

        relay.tick(now, &client_sock);
        relay.tick(now, &client_sock);
        let seen = pump(&mut relay, now, false);
        assert!(seen.iter().any(|&(kind, len)| kind == UDP_RELAY_PROBE && len == PROBE_BYTES));
        assert!(!relay.up(now));
        now += PROBE_TIMEOUT_US + 100_000;
        relay.tick(now, &client_sock);
        let _ = pump(&mut relay, now, false);
        assert!(!relay.up(now));
        assert_eq!(relay.route(now)["udpSuspension"], json!({"reason":"probe-failed","cooldownMs":15_000}));

        now += 500_000;
        relay.network_changed(now, &client_sock);
        let _ = pump(&mut relay, now, true);
        assert!(relay.up(now));
        assert_eq!(relay.route(now)["via"], "udp");
        assert!(relay.route(now)["rttMs"].is_u64());
        assert!(relay.send(now, &client_sock, &[9; HASH_BYTES], &[0u8; 64]));

        now += PROBE_FRESH_US + 1_000_000;
        for _ in 0..4 {
            assert!(relay.send(now, &client_sock, &[9; HASH_BYTES], &[0u8; 64]));
            now += 1_500_000;
            relay.tick(now, &client_sock);
            let _ = pump(&mut relay, now, true);
        }
        assert!(relay.up(now));

        now += PROBE_FRESH_US + 1_000_000;
        let (mut retrans, mut sent) = (0u64, 0u64);
        for _ in 0..7 {
            relay.note_inbound(true);
            retrans += 2;
            sent += 4;
            relay.observe_relayed_sends(now, &client_sock, &[(1, true, retrans, sent, 0)]);
            now += 1_000_000;
            relay.tick(now, &client_sock);
            let _ = pump(&mut relay, now, false);
        }
        now += PROBE_TIMEOUT_US + 100_000;
        relay.tick(now, &client_sock);
        let _ = pump(&mut relay, now, false);
        assert!(!relay.up(now));

        now += 500_000;
        relay.network_changed(now, &client_sock);
        let _ = pump(&mut relay, now, true);
        assert!(relay.up(now));
        now += PROBE_FRESH_US + 1_000_000;
        relay.note_inbound(true);
        relay.note_stall(now, &client_sock, None);
        relay.note_stall(now, &client_sock, None);
        let seen = pump(&mut relay, now, false);
        assert!(seen.iter().any(|&(kind, len)| kind == UDP_RELAY_PROBE && len == PROBE_BYTES));
        now += PROBE_TIMEOUT_US + 100_000;
        relay.tick(now, &client_sock);
        assert!(!relay.up(now));
    }

    struct LegacyFixture {
        relay: UdpSocket,
        udp: Udp,
        credentials: Credentials,
        path: RelayUdp,
        now: u64,
        registrations: Vec<bool>,
    }
    impl LegacyFixture {
        fn up() -> Self {
            let relay = UdpSocket::bind("127.0.0.1:0").expect("bind relay");
            relay.set_nonblocking(true).expect("nonblocking");
            let client = UdpSocket::bind("127.0.0.1:0").expect("bind client");
            client.set_nonblocking(true).expect("nonblocking");
            let credentials = Credentials { session: [3; SESSION_BYTES], key: [4; KEY_BYTES], probe: false };
            let mut path = RelayUdp::new(&relay.local_addr().expect("addr").to_string()).expect("relay");
            path.set_credentials(Some(credentials.clone()));
            let mut fixture = Self { relay, udp: Udp::new(client), credentials, path, now: 1_000_000, registrations: Vec::new() };
            let reg_before = fixture.path.registered_at;
            fixture.path.tick(fixture.now, &fixture.udp);
            fixture.answer_registrations(fixture.path.registered_at != reg_before);
            fixture.step(100);
            assert!(fixture.path.up(fixture.now));
            fixture
        }
        fn step(&mut self, ms: u64) {
            let mut remaining = ms;
            while remaining > 0 {
                let jump = remaining.min(1_000);
                remaining -= jump;
                self.now += jump * 1_000;
                let reg_before = self.path.registered_at;
                self.path.tick(self.now, &self.udp);
                self.answer_registrations(self.path.registered_at != reg_before);
            }
        }
        fn answer_registrations(&mut self, expect_register: bool) {
            let mut buf = [0u8; 2048];
            let cookie = [9; COOKIE_BYTES];
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(200);
            let mut saw_register = false;
            for _ in 0..256 {
                match self.relay.recv_from(&mut buf) {
                    Ok((len, _)) => {
                        let pkt = &buf[..len];
                        if pkt[0] == UDP_RELAY_REGISTER && len == 1 + SESSION_BYTES + COUNTER_BYTES + 1 + COOKIE_BYTES + MAC_BYTES {
                            let counter = u64::from_be_bytes(pkt[1 + SESSION_BYTES..1 + SESSION_BYTES + COUNTER_BYTES].try_into().unwrap());
                            let receiving = pkt[1 + SESSION_BYTES + COUNTER_BYTES] == 1;
                            self.registrations.push(receiving);
                            let ack = encode_register_ack_test(&self.credentials, counter, true, cookie);
                            assert!(matches!(self.path.intercept(self.now, &self.udp, &ack), Intercepted::Consumed));
                            saw_register = true;
                        }
                    },
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        if expect_register && !saw_register && std::time::Instant::now() < deadline {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                            continue;
                        }
                        break;
                    },
                    Err(_) => break,
                }
            }
        }
        fn send(&mut self) -> bool { self.path.send(self.now, &self.udp, &[1; HASH_BYTES], &[0; 1_000]) }
        fn send_unanswered(&mut self) { for _ in 0..4 { assert!(self.send()); self.step(1_000); } }
        fn suspension(&self) -> Value { self.path.route(self.now)["udpSuspension"].clone() }
    }

    #[test]
    fn leaves_relay_udp_when_registrations_are_acknowledged_but_no_data_comes_back_and_retries_after_growing_cooldowns() {
        let mut fixture = LegacyFixture::up();
        assert_eq!(fixture.path.route(fixture.now)["via"], "udp");
        assert!(fixture.path.route(fixture.now)["rttMs"].is_u64());
        fixture.send_unanswered();
        fixture.step(1_000);
        assert!(!fixture.send());
        assert_eq!(fixture.suspension(), json!({"reason":"data-silence","cooldownMs":30_000}));
        assert_eq!(fixture.path.route(fixture.now)["via"], "websocket");
        assert_eq!(fixture.registrations.last(), Some(&false));
        let before = fixture.registrations.len();
        fixture.step(10_000);
        assert!(fixture.registrations.len() - before <= 1);
        fixture.step(20_000);
        assert!(fixture.send());
        assert_eq!(fixture.registrations.last(), Some(&true));
        fixture.send_unanswered();
        fixture.step(1_000);
        assert_eq!(fixture.suspension()["cooldownMs"], 300_000);
        fixture.step(300_000);
        assert!(fixture.send());
        fixture.path.note_inbound(true);
        fixture.send_unanswered();
        fixture.step(1_000);
        assert_eq!(fixture.suspension()["cooldownMs"], 1_800_000);
        fixture.step(1_800_000);
        assert!(fixture.send());
        let (mut sent, mut acked) = (0u64, 0u64);
        let mut sustain_window = |fixture: &mut LegacyFixture| {
            for _ in 0..6 {
                fixture.step(1_000);
                fixture.path.note_inbound(true);
                assert!(fixture.send());
                sent += 2;
                acked += 2_400;
                fixture.path.observe_relayed_sends(fixture.now, &fixture.udp, &[(1, true, 0, sent, acked)]);
            }
        };
        sustain_window(&mut fixture);
        fixture.step(15_000);
        sustain_window(&mut fixture);
        fixture.step(45_000);
        sustain_window(&mut fixture);
        fixture.send_unanswered();
        fixture.step(1_000);
        assert_eq!(fixture.suspension()["cooldownMs"], 30_000);
    }

    #[test]
    fn stays_on_relay_udp_for_an_unanswered_single_packet_and_while_replies_arrive_over_either_path() {
        let mut fixture = LegacyFixture::up();
        assert!(fixture.send());
        fixture.step(10_000);
        assert!(fixture.path.up(fixture.now));
        for _ in 0..5 {
            assert!(fixture.send());
            fixture.step(1_000);
            fixture.path.note_inbound(false);
        }
        assert!(fixture.path.up(fixture.now));
    }

    #[test]
    fn leaves_relay_udp_after_two_request_timeouts_within_a_minute_even_while_data_arrives() {
        let mut fixture = LegacyFixture::up();
        fixture.path.note_stall(fixture.now, &fixture.udp, None);
        fixture.path.note_inbound(true);
        fixture.step(30_000);
        assert!(fixture.path.up(fixture.now));
        fixture.path.note_stall(fixture.now, &fixture.udp, None);
        assert!(!fixture.path.up(fixture.now));
        assert_eq!(fixture.suspension(), json!({"reason":"request-timeouts","cooldownMs":30_000}));
    }

    #[test]
    fn leaves_relay_udp_when_its_relayed_sends_go_unacknowledged_even_on_a_host_that_only_receives() {
        let mut fixture = LegacyFixture::up();
        let (mut retrans, mut sent) = (0u64, 0u64);
        for _ in 0..6 {
            fixture.path.note_inbound(true);
            retrans += 2;
            sent += 4;
            fixture.path.observe_relayed_sends(fixture.now, &fixture.udp, &[(1, true, retrans, sent, 0)]);
            fixture.step(1_000);
        }
        assert!(!fixture.path.up(fixture.now));
        assert_eq!(fixture.suspension(), json!({"reason":"unacked-sends","cooldownMs":30_000}));
    }

    #[test]
    fn suspends_relay_udp_after_repeated_unacked_up_down_flaps_and_resets_on_network_change() {
        let mut fixture = LegacyFixture::up();
        let trigger_unacked_flap = |f: &mut LegacyFixture| {
            assert!(f.path.up(f.now));
            f.path.tick(f.now, &f.udp);
            f.answer_registrations(false);
            f.now += 16_000_000;
            f.path.tick(f.now, &f.udp);
            std::thread::sleep(std::time::Duration::from_millis(5));
            let mut drain = [0u8; 2048];
            while f.relay.recv_from(&mut drain).is_ok() {}
            f.now += 5_000_000;
            f.path.tick(f.now, &f.udp);
            std::thread::sleep(std::time::Duration::from_millis(5));
            while f.relay.recv_from(&mut drain).is_ok() {}
        };
        for _ in 0..2 {
            trigger_unacked_flap(&mut fixture);
            assert!(!fixture.path.up(fixture.now));
            assert!(fixture.suspension().is_null());
            fixture.step(5_000);
            assert!(fixture.path.up(fixture.now));
        }
        trigger_unacked_flap(&mut fixture);
        assert!(!fixture.path.up(fixture.now));
        assert_eq!(fixture.suspension(), json!({"reason":"unacked-sends","cooldownMs":30_000}));
        fixture.path.network_changed(fixture.now, &fixture.udp);
        fixture.answer_registrations(true);
        assert!(fixture.path.up(fixture.now));
        assert!(fixture.suspension().is_null());
    }

    #[test]
    fn legacy_veto_ignores_single_peer_control_acks_and_idle_keepalives_and_breaks_on_multi_peer_stalls() {
        let mut single = LegacyFixture::up();
        let (mut sent, mut acked) = (0u64, 0u64);
        for _ in 0..6 {
            single.path.note_inbound(true);
            sent += 1;
            acked += 80;
            single.path.observe_relayed_sends(single.now, &single.udp, &[(1, true, 0, sent, acked)]);
            single.step(1_000);
        }
        single.path.note_stall(single.now, &single.udp, Some("home-mini"));
        single.path.note_stall(single.now, &single.udp, Some("home-mini"));
        assert!(!single.path.up(single.now));
        assert_eq!(single.suspension(), json!({"reason":"request-timeouts","cooldownMs":30_000}));

        let mut idle_peer = LegacyFixture::up();
        let (mut idle_s, mut idle_a, mut bad_s, mut bad_r) = (0u64, 0u64, 0u64, 0u64);
        for _ in 0..6 {
            idle_peer.path.note_inbound(true);
            idle_s += 1;
            idle_a += 100;
            bad_s += 4;
            bad_r += 4;
            idle_peer.path.observe_relayed_sends(
                idle_peer.now,
                &idle_peer.udp,
                &[(1, true, 0, idle_s, idle_a), (2, true, bad_r, bad_s, 0)],
            );
            idle_peer.step(1_000);
        }
        assert!(idle_peer.path.up(idle_peer.now));
        for _ in 0..6 {
            idle_peer.path.note_inbound(true);
            idle_s += 1;
            idle_a += 100;
            bad_s += 4;
            bad_r += 4;
            idle_peer.path.observe_relayed_sends(
                idle_peer.now,
                &idle_peer.udp,
                &[(1, true, 0, idle_s, idle_a), (2, true, bad_r, bad_s, 0)],
            );
            idle_peer.step(1_000);
        }
        assert!(!idle_peer.path.up(idle_peer.now));
        assert_eq!(idle_peer.suspension(), json!({"reason":"unacked-sends","cooldownMs":30_000}));

        let mut multi = LegacyFixture::up();
        let (mut ok_s, mut ok_a, mut p1_s, mut p1_r) = (0u64, 0u64, 0u64, 0u64);
        for _ in 0..6 {
            multi.path.note_inbound(true);
            ok_s += 4;
            ok_a += 4_800;
            p1_s += 4;
            p1_r += 4;
            multi.path.observe_relayed_sends(
                multi.now,
                &multi.udp,
                &[(1, true, 0, ok_s, ok_a), (2, true, p1_r, p1_s, 0), (3, true, 0, 0, 0)],
            );
            multi.step(1_000);
        }
        multi.path.note_stall(multi.now, &multi.udp, Some("home-mini"));
        multi.path.note_stall(multi.now, &multi.udp, Some("home-mini"));
        assert!(multi.path.up(multi.now));
        multi.path.note_stall(multi.now, &multi.udp, Some("magi-mini"));
        assert!(!multi.path.up(multi.now));
        assert_eq!(multi.suspension(), json!({"reason":"request-timeouts","cooldownMs":30_000}));

        let mut two_degraded = LegacyFixture::up();
        let (mut ok_s, mut ok_a, mut d1_s, mut d1_r, mut d2_s, mut d2_r) = (0u64, 0u64, 0u64, 0u64, 0u64, 0u64);
        for _ in 0..12 {
            two_degraded.path.note_inbound(true);
            ok_s += 4;
            ok_a += 4_800;
            d1_s += 4;
            d1_r += 4;
            d2_s += 4;
            d2_r += 4;
            two_degraded.path.observe_relayed_sends(
                two_degraded.now,
                &two_degraded.udp,
                &[(1, true, 0, ok_s, ok_a), (2, true, d1_r, d1_s, 0), (3, true, d2_r, d2_s, 0)],
            );
            two_degraded.step(1_000);
        }
        assert!(!two_degraded.path.up(two_degraded.now));
        assert_eq!(two_degraded.suspension(), json!({"reason":"unacked-sends","cooldownMs":30_000}));
    }

    #[test]
    fn sticky_relay_server_avoids_round_robin_churn_while_healthy_and_rotates_after_suspension() {
        let addr_a: SocketAddr = "106.15.77.85:3479".parse().unwrap();
        let addr_b: SocketAddr = "47.102.146.103:3479".parse().unwrap();
        let addr_c: SocketAddr = "198.51.100.7:3479".parse().unwrap();

        assert_eq!(select_relay_server(None, &[addr_a, addr_b, addr_c], false), Some(addr_a));
        assert_eq!(select_relay_server(Some(addr_a), &[addr_b, addr_a, addr_c], false), Some(addr_a));
        let next1 = select_relay_server(Some(addr_a), &[addr_a, addr_b, addr_c], true).unwrap();
        let next2 = select_relay_server(Some(next1), &[addr_b, addr_a, addr_c], true).unwrap();
        let next3 = select_relay_server(Some(next2), &[addr_c, addr_b, addr_a], true).unwrap();
        assert_ne!(next1, addr_a);
        assert_ne!(next2, next1);
        assert_ne!(next2, addr_a);
        assert_eq!(next3, addr_a);
        assert_eq!(select_relay_server(Some(addr_a), &[addr_c], false), Some(addr_c));
        assert_eq!(select_relay_server(Some(addr_a), &[], false), None);

        let mut fixture = LegacyFixture::up();
        let initial = fixture.path.server.expect("resolved");
        fixture.path.apply_resolved_candidates(fixture.now, &[addr_b, initial]);
        assert_eq!(fixture.path.server, Some(initial));
        assert!(fixture.path.up(fixture.now));

        fixture.send_unanswered();
        fixture.step(1_000);
        assert!(!fixture.path.up(fixture.now));
        assert!(fixture.path.prefer_alternate_server);
        fixture.path.apply_resolved_candidates(fixture.now, &[initial, addr_b]);
        assert_eq!(fixture.path.server, Some(addr_b));
        assert!(!fixture.path.prefer_alternate_server);
    }

    #[test]
    fn probe_backoff_escalates_without_resetting_on_single_probe_ack() {
        let relay_sock = UdpSocket::bind("127.0.0.1:0").expect("bind relay");
        relay_sock.set_read_timeout(Some(std::time::Duration::from_millis(20))).expect("timeout");
        let relay_addr = relay_sock.local_addr().expect("addr");
        let client_raw = UdpSocket::bind("127.0.0.1:0").expect("bind client");
        client_raw.set_nonblocking(true).expect("nonblocking");
        let client_sock = Udp::new(client_raw);

        let creds = Credentials { session: [11; SESSION_BYTES], key: [12; KEY_BYTES], probe: true };
        let cookie = [13; COOKIE_BYTES];
        let mut relay = RelayUdp::new(&relay_addr.to_string()).expect("relay");
        relay.set_credentials(Some(creds.clone()));
        let mut now: u64 = 1_000_000;
        let pump = |relay: &mut RelayUdp, now: u64, answer_probes: bool| {
            let mut buf = [0u8; 2048];
            while let Ok((len, _)) = relay_sock.recv_from(&mut buf) {
                let pkt = &buf[..len];
                if pkt[0] == UDP_RELAY_REGISTER && len == 1 + SESSION_BYTES + COUNTER_BYTES + 1 + COOKIE_BYTES + MAC_BYTES {
                    let counter = u64::from_be_bytes(pkt[1 + SESSION_BYTES..1 + SESSION_BYTES + COUNTER_BYTES].try_into().unwrap());
                    let sent_cookie: [u8; COOKIE_BYTES] = pkt[1 + SESSION_BYTES + COUNTER_BYTES + 1..1 + SESSION_BYTES + COUNTER_BYTES + 1 + COOKIE_BYTES].try_into().unwrap();
                    let ack = encode_register_ack_test(&creds, counter, sent_cookie == cookie, cookie);
                    let _ = relay.intercept(now, &client_sock, &ack);
                } else if pkt[0] == UDP_RELAY_PROBE && answer_probes {
                    let counter = u64::from_be_bytes(pkt[1 + SESSION_BYTES..1 + SESSION_BYTES + COUNTER_BYTES].try_into().unwrap());
                    let ack = encode_probe_ack_test(&creds, counter, len);
                    let _ = relay.intercept(now, &client_sock, &ack);
                }
            }
        };

        relay.tick(now, &client_sock);
        relay.tick(now, &client_sock);
        pump(&mut relay, now, false);
        now += PROBE_TIMEOUT_US + 100_000;
        relay.tick(now, &client_sock);
        pump(&mut relay, now, false);
        assert_eq!(relay.route(now)["udpSuspension"], json!({"reason":"probe-failed","cooldownMs":15_000}));

        now += 15_000_000;
        relay.tick(now, &client_sock);
        pump(&mut relay, now, true);
        assert!(relay.up(now));

        now += PROBE_FRESH_US + 1_000_000;
        relay.note_stall(now, &client_sock, Some("peer-1"));
        relay.note_stall(now, &client_sock, Some("peer-2"));
        pump(&mut relay, now, false);
        now += PROBE_TIMEOUT_US + 100_000;
        relay.tick(now, &client_sock);
        pump(&mut relay, now, false);
        assert_eq!(relay.route(now)["udpSuspension"], json!({"reason":"probe-failed","cooldownMs":30_000}));
    }

    #[test]
    fn reports_no_round_trip_once_acknowledgements_stop() {
        let mut fixture = LegacyFixture::up();
        assert!(fixture.path.route(fixture.now)["rttMs"].is_u64());
        fixture.now += KEEPALIVE_US;
        fixture.path.tick(fixture.now, &fixture.udp);
        fixture.now += UNACKED_DOWN_US;
        assert_eq!(fixture.path.route(fixture.now), json!({"via":"websocket","rttMs":null}));
    }

    #[test]
    fn set_server_preserves_session_counters_while_resetting_registration() {
        let relay_sock = UdpSocket::bind("127.0.0.1:0").expect("bind relay");
        relay_sock.set_read_timeout(Some(std::time::Duration::from_millis(20))).expect("timeout");
        let relay_addr = relay_sock.local_addr().expect("addr");
        let client_raw = UdpSocket::bind("127.0.0.1:0").expect("bind client");
        client_raw.set_nonblocking(true).expect("nonblocking");
        let client_sock = Udp::new(client_raw);

        let creds = Credentials { session: [5; SESSION_BYTES], key: [6; KEY_BYTES], probe: true };
        let cookie = [8; COOKIE_BYTES];
        let mut relay = RelayUdp::new(&relay_addr.to_string()).expect("relay");
        relay.set_credentials(Some(creds.clone()));

        let mut now: u64 = 1_000_000;
        let mut last = (0u64, 0u64, 0u64);
        let drain = |relay: &mut RelayUdp, now: u64, last: &mut (u64, u64, u64)| {
            let mut buf = [0u8; 2048];
            while let Ok((len, _)) = relay_sock.recv_from(&mut buf) {
                let pkt = &buf[..len];
                let counter = u64::from_be_bytes(pkt[1 + SESSION_BYTES..1 + SESSION_BYTES + COUNTER_BYTES].try_into().unwrap());
                match pkt[0] {
                    UDP_RELAY_REGISTER => {
                        assert!(counter > last.0, "register counter must stay strictly monotonic: {counter} <= {}", last.0);
                        last.0 = counter;
                        let sent_cookie: [u8; COOKIE_BYTES] = pkt[1 + SESSION_BYTES + COUNTER_BYTES + 1..1 + SESSION_BYTES + COUNTER_BYTES + 1 + COOKIE_BYTES].try_into().unwrap();
                        let ack = encode_register_ack_test(&creds, counter, sent_cookie == cookie, cookie);
                        let _ = relay.intercept(now, &client_sock, &ack);
                    },
                    UDP_RELAY_PROBE => {
                        assert!(counter > last.1, "probe counter must stay strictly monotonic: {counter} <= {}", last.1);
                        last.1 = counter;
                        let ack = encode_probe_ack_test(&creds, counter, len);
                        let _ = relay.intercept(now, &client_sock, &ack);
                    },
                    UDP_RELAY_UP => {
                        assert!(counter > last.2, "uplink counter must stay strictly monotonic: {counter} <= {}", last.2);
                        last.2 = counter;
                    },
                    _ => {},
                }
            }
        };

        relay.tick(now, &client_sock);
        relay.tick(now, &client_sock);
        drain(&mut relay, now, &mut last);
        assert!(relay.up(now));
        assert!(relay.send(now, &client_sock, &[9; HASH_BYTES], &[0u8; 64]));
        drain(&mut relay, now, &mut last);
        assert!(last.0 >= 2 && last.1 >= 1 && last.2 == 1);

        assert!(relay.set_server(&format!("localhost:{}", relay_addr.port())));
        relay.set_credentials(Some(creds.clone()));
        assert!(!relay.up(now), "registration state resets on server string change");
        assert!(relay.set_server(&relay_addr.to_string()));
        relay.set_credentials(Some(creds.clone()));
        now += 100_000;
        relay.tick(now, &client_sock);
        relay.tick(now, &client_sock);
        drain(&mut relay, now, &mut last);
        assert!(relay.up(now));
        assert!(relay.send(now, &client_sock, &[9; HASH_BYTES], &[0u8; 64]));
        drain(&mut relay, now, &mut last);
        assert!(last.0 >= 4 && last.1 >= 2 && last.2 == 2);
    }

    #[test]
    fn stun_observations_preserve_duplicate_server_answers_for_cone_nat() {
        let s1 = UdpSocket::bind("127.0.0.1:0").expect("bind stun1");
        let s2 = UdpSocket::bind("127.0.0.1:0").expect("bind stun2");
        let a1 = s1.local_addr().expect("addr1");
        let a2 = s2.local_addr().expect("addr2");
        let client_raw = UdpSocket::bind("127.0.0.1:0").expect("bind client");
        client_raw.set_nonblocking(true).expect("nonblocking");
        let client_sock = Udp::new(client_raw);

        let mut stun = Stun::new(&[(a1.ip().to_string(), a1.port()), (a2.ip().to_string(), a2.port())]);
        let mut seq = 1u8;
        let mut next_tx = || { let id = [seq; 12]; seq += 1; id };
        for _ in 0..20 {
            stun.tick(1_000_000, &client_sock, &mut next_tx);
            if stun.servers.iter().all(|s| s.transaction.is_some()) { break; }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(stun.servers.iter().all(|s| s.transaction.is_some()), "both STUN requests should be sent");

        let make_response = |tx: [u8; 12], ip: [u8; 4], port: u16| -> Vec<u8> {
            let mut msg = vec![0u8; 32];
            msg[0..2].copy_from_slice(&BINDING_SUCCESS.to_be_bytes());
            msg[2..4].copy_from_slice(&12u16.to_be_bytes());
            msg[4..8].copy_from_slice(&MAGIC_COOKIE.to_be_bytes());
            msg[8..20].copy_from_slice(&tx);
            msg[20..22].copy_from_slice(&XOR_MAPPED_ADDRESS.to_be_bytes());
            msg[22..24].copy_from_slice(&8u16.to_be_bytes());
            msg[25] = 0x01;
            let xport = port ^ ((MAGIC_COOKIE >> 16) as u16);
            let xip = u32::from_be_bytes(ip) ^ MAGIC_COOKIE;
            msg[26..28].copy_from_slice(&xport.to_be_bytes());
            msg[28..32].copy_from_slice(&xip.to_be_bytes());
            msg
        };
        let tx1 = stun.servers[0].transaction.unwrap();
        let tx2 = stun.servers[1].transaction.unwrap();
        assert!(stun.intercept(&make_response(tx1, [161, 29, 200, 234], 54520)));
        assert!(stun.intercept(&make_response(tx2, [161, 29, 200, 234], 54520)));

        let expected: SocketAddr = "161.29.200.234:54520".parse().unwrap();
        assert_eq!(stun.mapped(), vec![expected]);
        assert_eq!(stun.observations(), vec![expected, expected]);
    }

    #[test]
    fn stun_preserves_probe_budget_while_nat64_lookup_is_pending() {
        let address: SocketAddr = "8.8.8.8:3478".parse().unwrap();
        let mut stun = Stun::new(&[(address.ip().to_string(), address.port())]);
        stun.servers[0].address = Some(address);
        let mut sends = 0;
        for (now, expected_sends) in [(0, 1), (1, 1), (500_000, 2), (1_000_000, 3)] {
            stun.tick_with_send(now, true, || [1; 12], |_, _| {
                sends += 1;
                StunSend::WaitingForNat64
            });
            assert_eq!(sends, expected_sends);
        }

        for (attempt, now) in [1_500_000, 2_000_000, 2_500_000].into_iter().enumerate() {
            stun.tick_with_send(now, true, || [attempt as u8 + 2; 12], |request, to| {
                assert_eq!(to, address);
                assert_eq!(request.len(), 20);
                sends += 1;
                StunSend::Sent
            });
            assert_eq!(sends, attempt + 4);
        }
        stun.tick_with_send(3_000_000, true, || [5; 12], |_, _| panic!("three probes already sent"));
    }

    #[test]
    fn extracts_rfc7050_nat64_prefix_synthesizes_and_unmaps_public_ipv4() {
        let well_known: IpAddr = "64:ff9b::192.0.0.170".parse().unwrap();
        let prefix = extract_nat64_prefix([well_known]).expect("well-known /96 prefix");
        assert_eq!(prefix, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0]);

        let target: SocketAddrV4 = "203.0.113.5:54205".parse().unwrap();
        let synth = synthesize_nat64(prefix, target);
        assert_eq!(synth.ip(), &"64:ff9b::cb00:7105".parse::<Ipv6Addr>().unwrap());
        assert_eq!(synth.port(), 54205);
        assert_eq!(unmap_nat64(prefix, synth), Some(target));

        let native_v6: SocketAddrV6 = "[2400:cb00:2048:1::1]:443".parse().unwrap();
        assert_eq!(unmap_nat64(prefix, native_v6), None);

        let rejected = [
            "::ffff:192.0.0.170".parse::<IpAddr>().unwrap(),
            "::192.0.0.170".parse::<IpAddr>().unwrap(),
            "64:ff9b::198.51.100.1".parse::<IpAddr>().unwrap(),
        ];
        assert_eq!(extract_nat64_prefix(rejected), None);

        assert!(is_public_ipv4(Ipv4Addr::new(161, 29, 200, 234)));
        assert!(!is_public_ipv4(Ipv4Addr::new(192, 168, 68, 59)));
        assert!(!is_public_ipv4(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(!is_public_ipv4(Ipv4Addr::new(127, 0, 0, 1)));
    }

    #[test]
    fn parses_rfc5389_ipv6_xor_mapped_and_plain_mapped_addresses() {
        let tx = [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc];
        let v6: Ipv6Addr = "2400:cb00:2048:1::6814:155".parse().unwrap();
        let port: u16 = 54321;

        let mut msg = vec![0u8; 44];
        msg[0..2].copy_from_slice(&BINDING_SUCCESS.to_be_bytes());
        msg[2..4].copy_from_slice(&24u16.to_be_bytes());
        msg[4..8].copy_from_slice(&MAGIC_COOKIE.to_be_bytes());
        msg[8..20].copy_from_slice(&tx);
        msg[20..22].copy_from_slice(&XOR_MAPPED_ADDRESS.to_be_bytes());
        msg[22..24].copy_from_slice(&20u16.to_be_bytes());
        msg[25] = 0x02;
        let xport = port ^ ((MAGIC_COOKIE >> 16) as u16);
        msg[26..28].copy_from_slice(&xport.to_be_bytes());
        let octets = v6.octets();
        for i in 0..16 {
            msg[28 + i] = octets[i] ^ msg[4 + i];
        }
        assert_eq!(parse_mapped(&msg), Some(SocketAddr::new(IpAddr::V6(v6), port)));
    }

    #[test]
    fn dual_socket_udp_exchanges_ipv6_loopback_and_ignores_missing_v6_for_rebind_trigger() {
        let v4_only_raw = UdpSocket::bind("127.0.0.1:0").expect("bind v4");
        v4_only_raw.set_nonblocking(true).expect("nonblocking");
        let v4_only = Udp::new(v4_only_raw);
        let v6_target: SocketAddr = "[::1]:54321".parse().unwrap();
        for _ in 0..5 {
            assert!(v4_only.send_to(b"probe", v6_target).is_err());
        }
        assert!(!v4_only.take_send_error_trigger(), "missing IPv6 socket must never trigger v4 send-error rebind");

        let Ok(peer_v6) = UdpSocket::bind("[::1]:0") else { return; };
        peer_v6.set_read_timeout(Some(std::time::Duration::from_millis(200))).expect("timeout");
        let Some(sock_v6) = bind_optional_v6() else { return; };
        let sock_v4 = UdpSocket::bind("127.0.0.1:0").expect("bind v4");
        sock_v4.set_nonblocking(true).expect("nonblocking");
        let udp = Udp::with_sockets(sock_v4, Some(sock_v6), [0, 0]);
        let peer_addr = peer_v6.local_addr().expect("peer v6 addr");
        assert!(udp.send_to(b"hello-v6", peer_addr).is_ok());

        let mut buf = [0u8; 64];
        let (len, from) = peer_v6.recv_from(&mut buf).expect("peer recv v6");
        assert_eq!(&buf[..len], b"hello-v6");
        assert_eq!(from.port(), udp.port_v6().expect("v6 port"));

        peer_v6.send_to(b"reply-v6", from).expect("peer send v6");
        let wait_socks = [udp.socket(), udp.socket_v6().expect("v6 sock")];
        assert!(crate::wait::readable(&wait_socks, 200), "wait::readable must wake on IPv6 socket");
        let (rlen, rfrom) = udp.recv_from(&mut buf).expect("udp recv v6");
        assert_eq!(&buf[..rlen], b"reply-v6");
        assert_eq!(rfrom, peer_addr);
    }
}

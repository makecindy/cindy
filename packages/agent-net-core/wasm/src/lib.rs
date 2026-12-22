#![cfg(target_arch = "wasm32")]

use std::cell::{RefCell, UnsafeCell};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6};

use agent_net_core::{
    BandwidthShare, Config, Crypto, Endpoint, HASH_LEN, Incoming, PRIORITY_LEVELS, PUBLIC_KEY_LEN, PathAddress, Priority, RecoveryPolicy, StreamEvent, TAG_LEN,
};

const IO_LEN: usize = 65_536;
const ADDR_LEN: usize = 24;
const LINK_FAMILY: u8 = b'L';
const SEND_WINDOW: u32 = 8192;
const SEND_BUFFER_BYTES: usize = 24 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Address {
    Udp(SocketAddr),
    Link { id: u32, cost: u8 },
}

impl PathAddress for Address {
    fn same_host(&self, other: &Self) -> bool {
        matches!((self, other), (Address::Udp(a), Address::Udp(b)) if a.ip() == b.ip())
    }

    fn cost(&self) -> u8 {
        match self {
            Address::Udp(_) => 0,
            Address::Link { cost, .. } => *cost,
        }
    }

    fn write_identity(&self, out: &mut Vec<u8>) {
        match self {
            Address::Udp(address) => address.write_identity(out),
            Address::Link { id, .. } => {
                out.push(LINK_FAMILY);
                out.extend_from_slice(&id.to_be_bytes());
            }
        }
    }
}

struct Exchange<const N: usize>(UnsafeCell<[u8; N]>);

unsafe impl<const N: usize> Sync for Exchange<N> {}

static IO: Exchange<IO_LEN> = Exchange(UnsafeCell::new([0; IO_LEN]));
static ADDR: Exchange<ADDR_LEN> = Exchange(UnsafeCell::new([0; ADDR_LEN]));

fn io() -> &'static mut [u8; IO_LEN] {
    unsafe { &mut *IO.0.get() }
}

fn addr() -> &'static mut [u8; ADDR_LEN] {
    unsafe { &mut *ADDR.0.get() }
}

mod host {
    #[link(wasm_import_module = "host")]
    unsafe extern "C" {
        pub fn random(out: *mut u8, len: usize);
        pub fn panic(message: *const u8, len: usize);
        pub fn ephemeral_new(public_out: *mut u8) -> u32;
        pub fn ephemeral_drop(handle: u32);
        pub fn dh_static(peer: *const u8, out: *mut u8) -> i32;
        pub fn dh_ephemeral(handle: u32, peer: *const u8, out: *mut u8) -> i32;
        pub fn sha256(data: *const u8, len: usize, out: *mut u8);
        pub fn hmac_sha256(key: *const u8, data: *const u8, len: usize, out: *mut u8);
        pub fn key_new(bytes: *const u8) -> u32;
        pub fn key_drop(handle: u32);
        #[allow(clippy::too_many_arguments)]
        pub fn seal(key: u32, nonce_high: u32, nonce_low: u32, ad: *const u8, ad_len: usize, buffer: *mut u8, len: usize, tag_out: *mut u8);
        #[allow(clippy::too_many_arguments)]
        pub fn open(key: u32, nonce_high: u32, nonce_low: u32, ad: *const u8, ad_len: usize, buffer: *mut u8, len: usize, tag: *const u8) -> i32;
        pub fn admit(remote_static: *const u8, payload: *const u8, payload_len: usize, address: *const u8) -> i32;
    }
}

struct Ephemeral(u32);

impl Drop for Ephemeral {
    fn drop(&mut self) {
        unsafe { host::ephemeral_drop(self.0) }
    }
}

struct Key(u32);

impl Drop for Key {
    fn drop(&mut self) {
        unsafe { host::key_drop(self.0) }
    }
}

struct Joined(Vec<u8>);

impl Joined {
    fn new(parts: &[&[u8]]) -> Self {
        Self(parts.concat())
    }
}

impl Drop for Joined {
    fn drop(&mut self) {
        self.0.fill(0);
        std::hint::black_box(&mut self.0);
    }
}

#[derive(Clone)]
struct HostCrypto {
    public: [u8; PUBLIC_KEY_LEN],
}

impl Crypto for HostCrypto {
    type Ephemeral = Ephemeral;
    type Key = Key;
    const CIPHER: &'static str = "AESGCM";
    const HASH: &'static str = "SHA256";

    fn static_public(&self) -> [u8; PUBLIC_KEY_LEN] {
        self.public
    }

    fn generate_ephemeral(&self) -> (Ephemeral, [u8; PUBLIC_KEY_LEN]) {
        let mut public = [0; PUBLIC_KEY_LEN];
        let handle = unsafe { host::ephemeral_new(public.as_mut_ptr()) };
        (Ephemeral(handle), public)
    }

    fn dh_static(&self, peer: &[u8; PUBLIC_KEY_LEN]) -> Option<[u8; PUBLIC_KEY_LEN]> {
        let mut out = [0; PUBLIC_KEY_LEN];
        (unsafe { host::dh_static(peer.as_ptr(), out.as_mut_ptr()) } != 0).then_some(out)
    }

    fn dh_ephemeral(&self, secret: &Ephemeral, peer: &[u8; PUBLIC_KEY_LEN]) -> Option<[u8; PUBLIC_KEY_LEN]> {
        let mut out = [0; PUBLIC_KEY_LEN];
        (unsafe { host::dh_ephemeral(secret.0, peer.as_ptr(), out.as_mut_ptr()) } != 0).then_some(out)
    }

    fn hash(&self, parts: &[&[u8]]) -> [u8; HASH_LEN] {
        let joined = Joined::new(parts);
        let mut out = [0; HASH_LEN];
        unsafe { host::sha256(joined.0.as_ptr(), joined.0.len(), out.as_mut_ptr()) };
        out
    }

    fn hmac(&self, key: &[u8; HASH_LEN], parts: &[&[u8]]) -> [u8; HASH_LEN] {
        let joined = Joined::new(parts);
        let mut out = [0; HASH_LEN];
        unsafe { host::hmac_sha256(key.as_ptr(), joined.0.as_ptr(), joined.0.len(), out.as_mut_ptr()) };
        out
    }

    fn key(&self, bytes: &[u8; HASH_LEN]) -> Key {
        Key(unsafe { host::key_new(bytes.as_ptr()) })
    }

    fn seal(&self, key: &Key, nonce: u64, ad: &[u8], buffer: &mut [u8]) -> [u8; TAG_LEN] {
        let mut tag = [0; TAG_LEN];
        unsafe {
            host::seal(key.0, (nonce >> 32) as u32, nonce as u32, ad.as_ptr(), ad.len(), buffer.as_mut_ptr(), buffer.len(), tag.as_mut_ptr())
        };
        tag
    }

    fn open(&self, key: &Key, nonce: u64, ad: &[u8], buffer: &mut [u8], tag: &[u8; TAG_LEN]) -> bool {
        unsafe { host::open(key.0, (nonce >> 32) as u32, nonce as u32, ad.as_ptr(), ad.len(), buffer.as_mut_ptr(), buffer.len(), tag.as_ptr()) != 0 }
    }
}

struct State {
    endpoint: Endpoint<HostCrypto, Address>,
    crypto: HostCrypto,
    config: Config,
}

thread_local! {
    static STATE: RefCell<Option<State>> = const { RefCell::new(None) };
}

fn with<R>(fallback: R, run: impl FnOnce(&mut State) -> R) -> R {
    STATE.with_borrow_mut(|state| state.as_mut().map(run).unwrap_or(fallback))
}

fn micros(now: f64) -> u64 {
    if now.is_finite() && now > 0.0 { now as u64 } else { 0 }
}

fn decode_addr(bytes: &[u8; ADDR_LEN]) -> Option<Address> {
    let port = u16::from_le_bytes([bytes[2], bytes[3]]);
    let scope = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    match bytes[0] {
        4 => Some(Address::Udp(SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(bytes[8], bytes[9], bytes[10], bytes[11]), port)))),
        6 => {
            let ip: [u8; 16] = bytes[8..24].try_into().ok()?;
            Some(Address::Udp(SocketAddr::V6(SocketAddrV6::new(Ipv6Addr::from(ip), port, 0, scope))))
        }
        LINK_FAMILY => Some(Address::Link { id: scope, cost: bytes[1] }),
        _ => None,
    }
}

fn encode_addr(address: Address, out: &mut [u8; ADDR_LEN]) {
    *out = [0; ADDR_LEN];
    let address = match address {
        Address::Udp(address) => address,
        Address::Link { id, cost } => {
            out[0] = LINK_FAMILY;
            out[1] = cost;
            out[4..8].copy_from_slice(&id.to_le_bytes());
            return;
        }
    };
    out[2..4].copy_from_slice(&address.port().to_le_bytes());
    match address {
        SocketAddr::V4(v4) => {
            out[0] = 4;
            out[8..12].copy_from_slice(&v4.ip().octets());
        }
        SocketAddr::V6(v6) => {
            out[0] = 6;
            out[4..8].copy_from_slice(&v6.scope_id().to_le_bytes());
            out[8..24].copy_from_slice(&v6.ip().octets());
        }
    }
}

fn random_id() -> u32 {
    let mut bytes = [0; 4];
    unsafe { host::random(bytes.as_mut_ptr(), bytes.len()) };
    u32::from_le_bytes(bytes)
}

#[unsafe(no_mangle)]
pub extern "C" fn io_ptr() -> *mut u8 {
    io().as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn addr_ptr() -> *mut u8 {
    addr().as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn init(max_packet_size: u32, send_packet_size: u32, recovery: u32, share: u32) -> i32 {
    std::panic::set_hook(Box::new(|info| {
        let message = info.to_string();
        unsafe { host::panic(message.as_ptr(), message.len()) };
    }));
    let recovery_policy = match recovery {
        0 => RecoveryPolicy::Auto,
        1 => RecoveryPolicy::Lean,
        2 => RecoveryPolicy::Fast,
        _ => return -1,
    };
    let bandwidth_share = match share {
        0 => BandwidthShare::Full,
        1 => BandwidthShare::Fair,
        _ => return -1,
    };
    if !(576..=IO_LEN).contains(&(max_packet_size as usize)) || !(576..=max_packet_size as usize).contains(&(send_packet_size as usize)) {
        return -1;
    }
    let public: [u8; PUBLIC_KEY_LEN] = io()[..PUBLIC_KEY_LEN].try_into().expect("32 bytes");
    let config = Config {
        max_packet_size: max_packet_size as usize,
        send_packet_size: send_packet_size as usize,
        bandwidth_share,
        send_window: SEND_WINDOW,
        recv_window: SEND_WINDOW,
        send_buffer_bytes: SEND_BUFFER_BYTES,
        ..Config::for_policy(recovery_policy)
    };
    let state = State { endpoint: Endpoint::new(random_id), crypto: HostCrypto { public }, config };
    STATE.set(Some(state));
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn listen(prologue_len: u32, payload_len: u32) -> i32 {
    let io = io();
    let (prologue_len, payload_len) = (prologue_len as usize, payload_len as usize);
    let Some(payload) = io.get(prologue_len..prologue_len + payload_len) else { return -1 };
    let (prologue, payload) = (io[..prologue_len].to_vec(), payload.to_vec());
    with(-1, |state| {
        let crypto = state.crypto.clone();
        state.endpoint.listen(&prologue, state.config.clone(), &payload, move || crypto.clone(), |incoming: &Incoming<HostCrypto>, from| {
            let mut encoded = [0; ADDR_LEN];
            encode_addr(from, &mut encoded);
            let payload = incoming.payload();
            unsafe { host::admit(incoming.remote_static().as_ptr(), payload.as_ptr(), payload.len(), encoded.as_ptr()) != 0 }
        });
        0
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn connect(now: f64, prologue_len: u32, payload_len: u32) -> u32 {
    let io = io();
    let start = PUBLIC_KEY_LEN + prologue_len as usize;
    let Some(payload) = io.get(start..start + payload_len as usize) else { return 0 };
    let Some(peer) = decode_addr(addr()) else { return 0 };
    let remote: [u8; PUBLIC_KEY_LEN] = io[..PUBLIC_KEY_LEN].try_into().expect("32 bytes");
    let prologue = &io[PUBLIC_KEY_LEN..start];
    with(0, |state| {
        let crypto = state.crypto.clone();
        state.endpoint.connect(micros(now), crypto, state.config.clone(), prologue, &remote, payload, peer).unwrap_or(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn datagram(now: f64, len: u32) {
    let Some(packet) = io().get(..len as usize) else { return };
    let Some(from) = decode_addr(addr()) else { return };
    with((), |state| state.endpoint.on_datagram(micros(now), from, packet));
}

#[unsafe(no_mangle)]
pub extern "C" fn transmit(now: f64) -> i32 {
    let io = io();
    with(-1, |state| {
        let limit = state.config.max_packet_size;
        match state.endpoint.poll_transmit(micros(now), &mut io[..limit]) {
            Some((size, to)) => {
                encode_addr(to, addr());
                size as i32
            }
            None => -1,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn tick(now: f64) {
    with((), |state| state.endpoint.tick(micros(now)));
}

#[unsafe(no_mangle)]
pub extern "C" fn next_wake() -> f64 {
    with(-1.0, |state| state.endpoint.next_wake().map_or(-1.0, |at| at as f64))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_timer(granularity: f64) -> u32 {
    with(0, |state| state.endpoint.needs_fine_timer(micros(granularity)) as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn accept() -> u32 {
    with(0, |state| state.endpoint.accept().unwrap_or(0))
}

#[unsafe(no_mangle)]
pub extern "C" fn close(id: u32) -> i32 {
    with(0, |state| state.endpoint.close(id).is_some() as i32)
}

#[unsafe(no_mangle)]
pub extern "C" fn probe(id: u32, now: f64) -> i32 {
    let Some(address) = decode_addr(addr()) else { return 0 };
    with(0, |state| state.endpoint.probe(micros(now), id, address) as i32)
}

#[unsafe(no_mangle)]
pub extern "C" fn measure_probe(id: u32, now: f64) -> i32 {
    let Some(address) = decode_addr(addr()) else { return 0 };
    with(0, |state| state.endpoint.measure(micros(now), id, address) as i32)
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_set_prefer_relay(id: u32, prefer: u32) -> i32 {
    with(0, |state| state.endpoint.set_prefer_relay(id, prefer != 0) as i32)
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_poll_probe_rtt(id: u32) -> f64 {
    with(-1.0, |state| match state.endpoint.poll_probe_rtt(id) {
        Some((address, rtt_us)) => {
            encode_addr(address, addr());
            rtt_us as f64
        }
        None => -1.0,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn local_address_change(now: f64) {
    with((), |state| state.endpoint.on_local_address_change(micros(now)));
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_state(id: u32) -> i32 {
    with(0, |state| match state.endpoint.connection(id) {
        Some(connection) => {
            1 | (connection.is_established() as i32) << 1
                | (connection.is_dead() as i32) << 2
                | (connection.connection().has_unacked_data() as i32) << 3
                | (connection.closed_by_peer() as i32) << 4
        }
        None => 0,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_remote_static(id: u32) -> i32 {
    let io = io();
    with(-1, |state| match state.endpoint.connection(id) {
        Some(connection) => {
            io[..PUBLIC_KEY_LEN].copy_from_slice(connection.remote_static());
            PUBLIC_KEY_LEN as i32
        }
        None => -1,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_remote_payload(id: u32) -> i32 {
    let io = io();
    with(-1, |state| match state.endpoint.connection(id).and_then(|connection| connection.remote_payload()) {
        Some(payload) => {
            io[..payload.len()].copy_from_slice(payload);
            payload.len() as i32
        }
        None => -1,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_peer(id: u32) -> i32 {
    with(0, |state| match state.endpoint.peer_addr(id) {
        Some(address) => {
            encode_addr(address, addr());
            1
        }
        None => 0,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_open_stream(id: u32, priority: u32) -> u32 {
    let priority = match priority {
        0 => Priority::Interactive,
        1 => Priority::Normal,
        2 => Priority::Background,
        _ => return 0,
    };
    with(0, |state| state.endpoint.connection_mut(id).and_then(|connection| connection.open_stream(priority)).unwrap_or(0))
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_send(id: u32, now: f64, stream: u32, len: u32) -> i32 {
    let Some(data) = io().get(..len as usize) else { return -1 };
    with(-1, |state| match state.endpoint.connection_mut(id) {
        Some(connection) => connection.send_stream(micros(now), stream, data) as i32,
        None => -1,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_stream_buffered(id: u32, stream: u32) -> f64 {
    with(-1.0, |state| state.endpoint.connection(id).map_or(-1.0, |connection| connection.stream_buffered(stream) as f64))
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_finish(id: u32, stream: u32) -> i32 {
    with(0, |state| state.endpoint.connection_mut(id).is_some_and(|connection| connection.finish_stream(stream)) as i32)
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_open_stream_level(id: u32, level: u32) -> u32 {
    let Some(priority) = u8::try_from(level).ok().and_then(Priority::level) else { return 0 };
    with(0, |state| state.endpoint.connection_mut(id).and_then(|connection| connection.open_stream(priority)).unwrap_or(0))
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_set_level(id: u32, stream: u32, level: u32) -> i32 {
    let Some(priority) = u8::try_from(level).ok().and_then(Priority::level) else { return 0 };
    with(0, |state| state.endpoint.connection_mut(id).is_some_and(|connection| connection.set_priority(stream, priority)) as i32)
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_abandon(id: u32, stream: u32) -> f64 {
    with(-2.0, |state| match state.endpoint.connection_mut(id) {
        Some(connection) => connection.abandon_stream(stream).map_or(-1.0, |dropped| dropped as f64),
        None => -2.0,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_stream_progress(id: u32, now: f64, stream: u32) -> i32 {
    let io = io();
    with(-1, |state| {
        let Some(connection) = state.endpoint.connection(id) else { return -1 };
        let Some(progress) = connection.stream_progress(micros(now), stream) else { return 0 };
        write_f64s(io, &[progress.acked_bytes, progress.buffered as u64, progress.stalled_us])
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_send_progress(id: u32, now: f64) -> i32 {
    let io = io();
    with(-1, |state| {
        let Some(connection) = state.endpoint.connection(id) else { return -1 };
        let progress = connection.send_progress(micros(now));
        let mut values = [0u64; PRIORITY_LEVELS + 1];
        for (value, queued) in values.iter_mut().zip(progress.queued) {
            *value = queued as u64;
        }
        values[PRIORITY_LEVELS] = progress.stalled_us;
        write_f64s(io, &values)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_recv(id: u32, now: f64, stream: u32) -> i32 {
    let io = io();
    with(-1, |state| match state.endpoint.connection_mut(id) {
        Some(connection) => connection.recv_stream(micros(now), stream, io) as i32,
        None => -1,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_poll_event(id: u32) -> f64 {
    with(-1.0, |state| match state.endpoint.connection_mut(id).and_then(|connection| connection.poll_event()) {
        Some(StreamEvent::Opened(stream)) => stream as f64,
        Some(StreamEvent::Finished(stream)) => stream as f64 + 4_294_967_296.0,
        None => -1.0,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn conn_stats(id: u32) -> i32 {
    let io = io();
    with(-1, |state| {
        let Some(connection) = state.endpoint.connection(id) else { return -1 };
        let stats = connection.stats();
        let security = connection.security_stats();
        let values = [
            stats.srtt_us,
            stats.min_rtt_us,
            stats.bandwidth,
            stats.packets_sent,
            stats.packets_received,
            stats.wire_bytes_sent,
            stats.wire_bytes_received,
            stats.retransmitted_segments,
            security.handshake_rtt_us,
            security.unauthenticated_packets,
            security.replayed_packets,
            security.path_challenges,
            security.migrations,
            security.path_probes,
            security.fallback_probes,
            security.alternates_kept,
            security.cookies_received,
            security.connection_id_rotations,
            security.connection_id_exhaustions,
            security.connection_ids_retired,
            security.connection_id_packets,
            security.connection_id_retransmissions,
            stats.acknowledged_bytes,
        ];
        write_f64s(io, &values)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn stats() -> i32 {
    let io = io();
    with(-1, |state| {
        let stats = state.endpoint.stats();
        let values = [
            stats.datagrams_received,
            stats.bytes_received,
            stats.datagrams_sent,
            stats.bytes_sent,
            stats.unknown_destination,
            stats.rejected_initiations,
            stats.bad_mac1,
            stats.cookie_replies,
            stats.throttled_initiations,
        ];
        write_f64s(io, &values)
    })
}

fn write_f64s(io: &mut [u8], values: &[u64]) -> i32 {
    for (slot, value) in io.chunks_exact_mut(8).zip(values) {
        slot.copy_from_slice(&(*value as f64).to_le_bytes());
    }
    values.len() as i32
}

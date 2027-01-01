use alloc::boxed::Box;
use alloc::collections::VecDeque;
use alloc::vec;
use alloc::vec::Vec;

use crate::admission::{self, COOKIE_LEN, COOKIE_REPLY, COOKIE_USABLE_US, MAC_LEN};
use crate::connection::{Config, Connection, PacketError, Stats};
use crate::crypto::{Crypto, HASH_LEN, PUBLIC_KEY_LEN, TAG_LEN};
use crate::ids::ConnectionIds;
use crate::noise::{FIRST_MESSAGE_FIXED_LEN, Handshake, HandshakeError, SECOND_MESSAGE_FIXED_LEN, TransportKeys};
use crate::stream::{Priority, SendProgress, StreamEvent, StreamProgress};
use crate::wire;

const INITIATION: u8 = 0x81;
const RESPONSE: u8 = 0x82;
const CONNECTION_ID_LEN: usize = 4;
const LENGTH_PREFIX: usize = 2;
const PAYLOAD_PREFIX: usize = CONNECTION_ID_LEN + LENGTH_PREFIX;
const MACS_LEN: usize = 2 * MAC_LEN;
const INITIATION_OVERHEAD: usize = 1 + FIRST_MESSAGE_FIXED_LEN + PAYLOAD_PREFIX + MACS_LEN;
const RESPONSE_PREFIX: usize = 1 + CONNECTION_ID_LEN;
const RESPONSE_OVERHEAD: usize = RESPONSE_PREFIX + SECOND_MESSAGE_FIXED_LEN + PAYLOAD_PREFIX;
const DATA_PREFIX: usize = wire::PACKET_HEADER_LEN + CONNECTION_ID_LEN;
const MIN_PROBE_LEN: usize = DATA_PREFIX + wire::PATH_FRAME_LEN + TAG_LEN;
pub const SMALL_MTU_PROBE_LEN: usize = 1180;
const MAX_CHALLENGES: u32 = 4;
const VALIDATION_RTOS: u64 = 15;
const MAX_CANDIDATES: usize = 4;
const AMPLIFICATION_FACTOR: u64 = 3;
const MAX_PENDING_RESPONSES: usize = 4;
const MAX_PATH_COSTS: usize = 16;
const CLOSE_COPIES: u8 = 2;
pub(crate) const CLOSE_PACKET_LEN: usize = DATA_PREFIX + wire::CLOSE_FRAME_LEN + TAG_LEN;
const MAX_ALTERNATES: usize = 4;
const MAX_PROBE_RTTS: usize = 16;
const ACTIVE_QUIET_US: u64 = 300_000;
const ACTIVE_QUIET_RTTS: u64 = 3;
const FAILING_TIMEOUTS: u32 = 3;
const FAILING_TIMEOUTS_AFTER_SWITCH: u32 = 2;
const DEAD_QUIET_US: u64 = 300_000;
const SILENCE_PING_US: u64 = 1_000_000;
const SILENCE_PING_RTTS: u64 = 4;
const SILENCE_PROBE_INTERVALS: u64 = 3;
const REPLAY_WINDOW: u64 = 4096;
const REPLAY_WORDS: usize = (REPLAY_WINDOW / 64) as usize;
pub(crate) const REKEY_SHIFT: u32 = 20;
const MAX_FORGERIES: u64 = 1 << 36;
const REKEY_NONCE: u64 = u64::MAX;

pub fn is_initiation(packet: &[u8]) -> bool {
    packet.first() == Some(&INITIATION)
}

pub fn is_cookie_reply(packet: &[u8]) -> bool {
    packet.first() == Some(&COOKIE_REPLY)
}

pub fn destination_id(packet: &[u8]) -> Option<u32> {
    match *packet.first()? {
        INITIATION | COOKIE_REPLY => None,
        RESPONSE => read_id(packet, 1),
        _ => wire::parse_header(packet).and_then(|_| read_id(packet, wire::PACKET_HEADER_LEN)),
    }
}

pub fn max_handshake_payload(config: &Config) -> usize {
    config.send_limit().saturating_sub(INITIATION_OVERHEAD)
}

fn read_id(bytes: &[u8], at: usize) -> Option<u32> {
    let id: [u8; CONNECTION_ID_LEN] = bytes.get(at..at + CONNECTION_ID_LEN)?.try_into().ok()?;
    Some(u32::from_be_bytes(id))
}

fn padded(id: u32, payload: &[u8], total: usize) -> Vec<u8> {
    let mut plain = Vec::with_capacity(total);
    plain.extend_from_slice(&id.to_be_bytes());
    plain.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    plain.extend_from_slice(payload);
    plain.resize(total, 0);
    plain
}

fn unpadded(plain: &[u8]) -> Option<(u32, &[u8])> {
    let id = read_id(plain, 0)?;
    let length = u16::from_be_bytes([*plain.get(CONNECTION_ID_LEN)?, *plain.get(CONNECTION_ID_LEN + 1)?]) as usize;
    Some((id, plain.get(PAYLOAD_PREFIX..PAYLOAD_PREFIX + length)?))
}

fn packet_error(error: HandshakeError) -> PacketError {
    match error {
        HandshakeError::Malformed | HandshakeError::PayloadTooLarge => PacketError::Malformed,
        HandshakeError::Decrypt | HandshakeError::InvalidKey => PacketError::Unauthenticated,
    }
}

fn ephemeral_of(initiation: &[u8]) -> Option<&[u8]> {
    initiation.get(1..1 + PUBLIC_KEY_LEN)
}

fn same_request(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.len() >= MAC_LEN && a[..a.len() - MAC_LEN] == b[..b.len() - MAC_LEN]
}

fn rekey<C: Crypto>(crypto: &C, key: &C::Key) -> C::Key {
    let mut bytes = [0; HASH_LEN];
    let _ = crypto.seal(key, REKEY_NONCE, &[], &mut bytes);
    let next = crypto.key(&bytes);
    bytes = [0; HASH_LEN];
    core::hint::black_box(&mut bytes);
    next
}

fn epoch_of(number: u64) -> u64 {
    number >> REKEY_SHIFT
}

struct SendKey<C: Crypto> {
    epoch: u64,
    key: C::Key,
}

impl<C: Crypto> SendKey<C> {
    fn for_packet(&mut self, crypto: &C, number: u64) -> &C::Key {
        while self.epoch < epoch_of(number) {
            self.key = rekey(crypto, &self.key);
            self.epoch += 1;
        }
        &self.key
    }
}

struct RecvKeys<C: Crypto> {
    epoch: u64,
    current: C::Key,
    previous: Option<C::Key>,
    next: Option<C::Key>,
}

#[derive(Clone, Copy)]
enum RecvSlot {
    Previous,
    Current,
    Next,
}

impl<C: Crypto> RecvKeys<C> {
    fn slot(&mut self, crypto: &C, number: u64) -> Option<RecvSlot> {
        let epoch = epoch_of(number);
        if epoch == self.epoch {
            Some(RecvSlot::Current)
        } else if epoch + 1 == self.epoch && self.previous.is_some() {
            Some(RecvSlot::Previous)
        } else if epoch == self.epoch + 1 {
            if self.next.is_none() {
                self.next = Some(rekey(crypto, &self.current));
            }
            Some(RecvSlot::Next)
        } else {
            None
        }
    }

    fn key(&self, slot: RecvSlot) -> &C::Key {
        match slot {
            RecvSlot::Previous => self.previous.as_ref().unwrap_or(&self.current),
            RecvSlot::Current => &self.current,
            RecvSlot::Next => self.next.as_ref().unwrap_or(&self.current),
        }
    }

    fn advance(&mut self) {
        if let Some(next) = self.next.take() {
            self.previous = Some(core::mem::replace(&mut self.current, next));
            self.epoch += 1;
        }
    }
}

struct ReplayWindow {
    largest: Option<u64>,
    seen: [u64; REPLAY_WORDS],
}

impl ReplayWindow {
    fn new() -> Self {
        Self { largest: None, seen: [0; REPLAY_WORDS] }
    }

    fn expected(&self, initial: u64) -> u64 {
        self.largest.map_or(initial, |largest| largest + 1)
    }

    fn slot(number: u64) -> (usize, u64) {
        let index = number % REPLAY_WINDOW;
        ((index / 64) as usize, 1 << (index % 64))
    }

    fn is_fresh(&self, number: u64) -> bool {
        match self.largest {
            None => true,
            Some(largest) if number > largest => true,
            Some(largest) if largest - number >= REPLAY_WINDOW => false,
            Some(_) => {
                let (word, bit) = Self::slot(number);
                self.seen[word] & bit == 0
            }
        }
    }

    fn is_newest(&self, number: u64) -> bool {
        self.largest.is_none_or(|largest| number > largest)
    }

    fn mark(&mut self, number: u64) {
        if let Some(largest) = self.largest.filter(|&largest| number > largest) {
            if number - largest >= REPLAY_WINDOW {
                self.seen = [0; REPLAY_WORDS];
            } else {
                for cleared in largest + 1..number {
                    let (word, bit) = Self::slot(cleared);
                    self.seen[word] &= !bit;
                }
            }
        }
        if self.largest.is_none_or(|largest| number > largest) {
            self.largest = Some(number);
        }
        let (word, bit) = Self::slot(number);
        self.seen[word] |= bit;
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SecurityStats {
    pub handshake_packets_sent: u64,
    pub handshake_retransmissions: u64,
    pub unauthenticated_packets: u64,
    pub replayed_packets: u64,
    pub handshake_rtt_us: u64,
    pub role_switches: u64,
    pub rekeys: u64,
    pub path_challenges: u64,
    pub migrations: u64,
    pub port_migrations: u64,
    pub path_failures: u64,
    pub silence_pings: u64,
    pub path_probes: u64,
    pub fallback_probes: u64,
    pub alternates_kept: u64,
    pub cookies_received: u64,
    pub connection_id_rotations: u64,
    pub connection_id_exhaustions: u64,
    pub connection_ids_retired: u64,
    pub connection_id_packets: u64,
    pub connection_id_retransmissions: u64,
}

pub struct Incoming<C: Crypto> {
    handshake: Handshake<C>,
    payload: Vec<u8>,
    initiation: Vec<u8>,
    remote_id: u32,
}

impl<C: Crypto> Incoming<C> {
    pub fn read(crypto: &C, prologue: &[u8], packet: &[u8]) -> Result<Self, PacketError> {
        if !is_initiation(packet) || packet.len() < 1 + MACS_LEN {
            return Err(PacketError::Malformed);
        }
        if !admission::check_mac1(crypto, &admission::mac1_key(crypto, &crypto.static_public()), packet) {
            return Err(PacketError::Unauthenticated);
        }
        let mut handshake = Handshake::responder(crypto, prologue);
        let mut plain = Vec::new();
        handshake.read_first(crypto, &packet[1..packet.len() - MACS_LEN], &mut plain).map_err(packet_error)?;
        let (remote_id, payload) = unpadded(&plain).ok_or(PacketError::Malformed)?;
        let payload = payload.to_vec();
        Ok(Self { handshake, payload, initiation: packet.to_vec(), remote_id })
    }

    pub fn remote_static(&self) -> &[u8; PUBLIC_KEY_LEN] {
        self.handshake.remote_static()
    }

    pub fn payload(&self) -> &[u8] {
        &self.payload
    }

    pub fn accept(self, crypto: C, config: Config, payload: &[u8], now_us: u64) -> Result<SecureConnection<C>, HandshakeError> {
        let known_ephemeral = ephemeral_of(&self.initiation).and_then(|bytes| bytes.try_into().ok());
        let (phase, accepted) = respond(&crypto, &config, self, payload, now_us)?;
        let mut connection = SecureConnection::new(crypto, config, phase, accepted.remote_static, now_us);
        connection.adopt(accepted);
        connection.known_ephemeral = known_ephemeral;
        Ok(connection)
    }
}

struct Accepted {
    remote_static: [u8; PUBLIC_KEY_LEN],
    remote_payload: Vec<u8>,
    handshake_hash: [u8; HASH_LEN],
    remote_id: u32,
}

fn respond<C: Crypto>(crypto: &C, config: &Config, incoming: Incoming<C>, payload: &[u8], now_us: u64) -> Result<(Phase<C>, Accepted), HandshakeError> {
    let Incoming { mut handshake, payload: remote_payload, initiation, remote_id } = incoming;
    let total = config.send_limit().min(initiation.len());
    if total < RESPONSE_OVERHEAD || payload.len() > total - RESPONSE_OVERHEAD {
        return Err(HandshakeError::PayloadTooLarge);
    }
    let mut message = vec![RESPONSE];
    message.extend_from_slice(&remote_id.to_be_bytes());
    handshake.write_second(crypto, &padded(config.connection_id, payload, total - RESPONSE_PREFIX - SECOND_MESSAGE_FIXED_LEN), &mut message)?;
    let remote_static = *handshake.remote_static();
    let keys = handshake.finish(crypto).ok_or(HandshakeError::Malformed)?;
    let handshake_hash = keys.handshake_hash;
    let phase = Phase::Established {
        keys: Keys::new(keys, config),
        confirmed: false,
        established_at: now_us,
        response: Some(Response { message, initiation, due: true }),
    };
    Ok((phase, Accepted { remote_static, remote_payload, handshake_hash, remote_id }))
}

struct Keys<C: Crypto> {
    send: SendKey<C>,
    recv: RecvKeys<C>,
}

impl<C: Crypto> Keys<C> {
    fn new(keys: TransportKeys<C>, config: &Config) -> Self {
        let epoch = epoch_of(config.initial_packet_number);
        Self {
            send: SendKey { epoch, key: keys.send },
            recv: RecvKeys { epoch, current: keys.recv, previous: None, next: None },
        }
    }
}

struct Initiation<C: Crypto> {
    handshake: Option<Handshake<C>>,
    message: Vec<u8>,
    prologue: Vec<u8>,
    payload: Vec<u8>,
    started_at: u64,
    first_sent_at: Option<u64>,
    next_send_at: u64,
    interval_us: u64,
    cookie: Option<([u8; COOKIE_LEN], u64)>,
}

impl<C: Crypto> Initiation<C> {
    fn mac1(&self) -> &[u8] {
        admission::mac1_of(&self.message).unwrap_or(&[])
    }

    fn usable_cookie(&self, now_us: u64) -> Option<&[u8; COOKIE_LEN]> {
        self.cookie.as_ref().filter(|(_, at)| now_us.saturating_sub(*at) < COOKIE_USABLE_US).map(|(cookie, _)| cookie)
    }
}

struct Response {
    message: Vec<u8>,
    initiation: Vec<u8>,
    due: bool,
}

enum Phase<C: Crypto> {
    Initiating(Box<Initiation<C>>),
    Established {
        keys: Keys<C>,
        confirmed: bool,
        established_at: u64,
        response: Option<Response>,
    },
}

#[derive(Clone, Copy)]
struct IdlePathCheck {
    active_heard: u64,
    until: Option<u64>,
    validated_limit: Option<usize>,
}

impl IdlePathCheck {
    fn needs_probe(self, active_heard: u64) -> bool {
        self.active_heard == active_heard && self.until.is_none()
    }
}

struct Candidate {
    path: u64,
    received: u64,
    sent: u64,
    first: u64,
    challenges: u32,
    sent_at: [u64; MAX_CHALLENGES as usize],
    sent_size: [usize; MAX_CHALLENGES as usize],
    stepped_down: [bool; MAX_CHALLENGES as usize],
    due_at: u64,
    interval_us: u64,
    deadline: u64,
    same_route: bool,
    proactive: bool,
    switch_on_pass: bool,
    idle_check: Option<IdlePathCheck>,
}

struct Paths {
    active: u64,
    candidates: Vec<Candidate>,
    responses: VecDeque<(u64, u64, usize)>,
    recent_responses: Vec<(u64, u64)>,
    probe_rtts: VecDeque<(u64, u64)>,
    next_value: u64,
    costs: Vec<(u64, u8)>,
    alternates: Vec<u64>,
    active_heard: u64,
    active_heard_since_switch: bool,
    previous_srtt_us: u64,
}

impl Paths {
    fn new(now_us: u64) -> Self {
        Self {
            active: 0,
            candidates: Vec::new(),
            responses: VecDeque::new(),
            recent_responses: Vec::new(),
            probe_rtts: VecDeque::new(),
            next_value: 0,
            costs: Vec::new(),
            alternates: Vec::new(),
            active_heard: now_us,
            active_heard_since_switch: true,
            previous_srtt_us: 0,
        }
    }

    fn candidate(&self, path: u64) -> Option<&Candidate> {
        self.candidates.iter().find(|candidate| candidate.path == path)
    }

    fn cost(&self, path: u64) -> u8 {
        self.costs.iter().find(|(known, _)| *known == path).map_or(0, |(_, cost)| *cost)
    }

    fn set_cost(&mut self, path: u64, cost: u8) {
        self.costs.retain(|(known, _)| *known != path);
        if cost == 0 {
            return;
        }
        if self.costs.len() >= MAX_PATH_COSTS {
            let busy = |known: u64| known == self.active || self.candidate(known).is_some() || self.alternates.contains(&known);
            if let Some(index) = self.costs.iter().position(|(known, _)| !busy(*known)) {
                self.costs.remove(index);
            } else {
                return;
            }
        }
        self.costs.push((path, cost));
        let costs = &self.costs;
        let cost_of = |known: &u64| costs.iter().find(|(path, _)| path == known).map_or(0, |(_, cost)| *cost);
        self.alternates.sort_by_key(cost_of);
    }

    fn room(&self, path: u64) -> Option<usize> {
        let candidate = self.candidate(path).filter(|candidate| !candidate.proactive)?;
        let room = candidate.received.saturating_mul(AMPLIFICATION_FACTOR).saturating_sub(candidate.sent);
        Some(usize::try_from(room).unwrap_or(usize::MAX))
    }

    fn can_challenge(&self, candidate: &Candidate) -> bool {
        candidate.idle_check.is_none_or(|check| check.validated_limit.is_none())
            && candidate.challenges < MAX_CHALLENGES && (candidate.proactive || self.room(candidate.path).is_some_and(|room| room >= MIN_PROBE_LEN))
    }

    fn on_received(&mut self, now_us: u64, path: u64, bytes: usize) {
        if path == self.active {
            self.active_heard = now_us;
            self.active_heard_since_switch = true;
        }
        if let Some(candidate) = self.candidates.iter_mut().find(|candidate| candidate.path == path) {
            candidate.received += bytes as u64;
        }
    }

    fn on_sent(&mut self, path: u64, bytes: usize) {
        if let Some(candidate) = self.candidates.iter_mut().find(|candidate| candidate.path == path) {
            candidate.sent += bytes as u64;
        }
    }

    fn push_candidate(&mut self, now_us: u64, path: u64, interval_us: u64, same_route: bool, proactive: bool, switch_on_pass: bool) -> &mut Candidate {
        if self.candidates.len() == MAX_CANDIDATES {
            let index = self.candidates.iter().position(|candidate| !candidate.proactive).unwrap_or(0);
            self.candidates.remove(index);
        }
        let deadline = now_us + interval_us * VALIDATION_RTOS;
        self.candidates.push(Candidate {
            path,
            received: 0,
            sent: 0,
            first: self.next_value,
            challenges: 0,
            sent_at: [0; MAX_CHALLENGES as usize],
            sent_size: [0; MAX_CHALLENGES as usize],
            stepped_down: [false; MAX_CHALLENGES as usize],
            due_at: now_us,
            interval_us,
            deadline,
            same_route,
            proactive,
            switch_on_pass,
            idle_check: None,
        });
        self.next_value += MAX_CHALLENGES as u64;
        self.candidates.last_mut().expect("just inserted")
    }

    fn probe(&mut self, now_us: u64, path: u64, interval_us: u64, switch_on_pass: bool) -> bool {
        if path == self.active {
            return false;
        }
        if let Some(index) = self.candidates.iter().position(|candidate| candidate.path == path) {
            let candidate = &mut self.candidates[index];
            candidate.proactive = true;
            if switch_on_pass && !candidate.switch_on_pass {
                if candidate.challenges >= MAX_CHALLENGES {
                    self.candidates.remove(index);
                    self.push_candidate(now_us, path, interval_us, false, true, true);
                } else {
                    candidate.switch_on_pass = true;
                    candidate.due_at = now_us;
                    candidate.deadline = candidate.deadline.max(now_us + interval_us * VALIDATION_RTOS);
                }
                return true;
            }
            return false;
        }
        self.push_candidate(now_us, path, interval_us, false, true, switch_on_pass);
        true
    }

    fn fallback(&self) -> Option<u64> {
        let active = self.cost(self.active);
        self.alternates.iter().copied().find(|&path| {
            self.cost(path) > active
                && self.candidate(path).is_none_or(|candidate| !candidate.switch_on_pass)
        })
    }

    fn next_challenge(&mut self, now_us: u64, max_packet_size: usize) -> Option<(u64, u64, usize, bool)> {
        let index = self.candidates.iter().position(|candidate| candidate.due_at <= now_us && self.can_challenge(candidate))?;
        let step_down = self.candidates[index].challenges >= 2 && max_packet_size > SMALL_MTU_PROBE_LEN;
        let budget = if step_down { SMALL_MTU_PROBE_LEN } else { max_packet_size };
        let size = match self.room(self.candidates[index].path) {
            Some(room) => (room / 2).clamp(MIN_PROBE_LEN, budget),
            None => budget,
        };
        let candidate = &mut self.candidates[index];
        let challenge_index = candidate.challenges as usize;
        let value = candidate.first + candidate.challenges as u64;
        if challenge_index < candidate.sent_at.len() {
            candidate.sent_at[challenge_index] = now_us;
            candidate.sent_size[challenge_index] = size;
            candidate.stepped_down[challenge_index] = step_down;
        }
        candidate.due_at = now_us + (candidate.interval_us << candidate.challenges);
        candidate.challenges += 1;
        Some((candidate.path, value, size, candidate.same_route))
    }

    fn on_response(&mut self, now_us: u64, value: u64, response_size: usize, full_limit: usize) -> Option<(u64, usize)> {
        let candidate = self.candidates.iter().find(|candidate| (candidate.first..candidate.first + candidate.challenges as u64).contains(&value))?;
        let offset = (value - candidate.first) as usize;
        let rtt_us = candidate.sent_at.get(offset).copied().map(|sent| now_us.saturating_sub(sent)).unwrap_or(0);
        let stepped_down = candidate.stepped_down.get(offset).copied().unwrap_or(false);
        let sent_size = candidate.sent_size.get(offset).copied().unwrap_or(0);
        let full_proven = !stepped_down && (sent_size >= full_limit || (!candidate.proactive && response_size >= full_limit));
        let limit = if full_proven { full_limit } else { full_limit.min(SMALL_MTU_PROBE_LEN) };
        if self.probe_rtts.len() == MAX_PROBE_RTTS {
            self.probe_rtts.pop_front();
        }
        self.probe_rtts.push_back((candidate.path, rtt_us));
        Some((candidate.path, limit))
    }

    fn switch_to(&mut self, now_us: u64, path: u64, srtt_us: u64) {
        let previous = self.active;
        self.active = path;
        self.active_heard = now_us;
        self.active_heard_since_switch = false;
        self.previous_srtt_us = srtt_us;
        self.candidates.clear();
        self.recent_responses.retain(|&(known, _)| known != path);
        self.alternates.retain(|&known| known != path);
        if self.cost(previous) > self.cost(path) {
            self.remember_alternate(previous);
        }
    }

    fn keep_alternate(&mut self, path: u64) {
        self.candidates.retain(|candidate| candidate.path != path);
        self.remember_alternate(path);
    }

    fn remember_alternate(&mut self, path: u64) {
        if !self.alternates.contains(&path) {
            self.alternates.push(path);
        }
        let costs = &self.costs;
        let cost_of = |known: &u64| costs.iter().find(|(path, _)| path == known).map_or(0, |(_, cost)| *cost);
        self.alternates.sort_by_key(cost_of);
        self.alternates.truncate(MAX_ALTERNATES);
    }

    fn queue_response(&mut self, path: u64, value: u64, size: usize) {
        if self.responses.len() == MAX_PENDING_RESPONSES {
            self.responses.pop_front();
        }
        self.responses.push_back((path, value, size));
    }

    fn record_response(&mut self, path: u64, until: u64) {
        if path == self.active {
            return;
        }
        if let Some(entry) = self.recent_responses.iter_mut().find(|(known, _)| *known == path) {
            entry.1 = entry.1.max(until);
            return;
        }
        if self.recent_responses.len() == MAX_PENDING_RESPONSES
            && let Some((index, _)) = self.recent_responses.iter().enumerate().min_by_key(|(_, (_, at))| *at)
        {
            self.recent_responses.remove(index);
        }
        self.recent_responses.push((path, until));
    }

    fn next_response(&mut self, now_us: u64, max_packet_size: usize, hold_us: u64) -> Option<(u64, u64, usize)> {
        while let Some((path, value, size)) = self.responses.pop_front() {
            let size = if path == self.active { max_packet_size } else { self.room(path).map_or(size, |room| room.min(size)) };
            if size >= MIN_PROBE_LEN {
                self.record_response(path, now_us.saturating_add(hold_us));
                return Some((path, value, size));
            }
        }
        None
    }

    fn expire(&mut self, now_us: u64) -> u64 {
        let before = self.candidates.len();
        self.candidates.retain(|candidate| candidate.deadline > now_us);
        if !self.recent_responses.is_empty() {
            self.recent_responses.retain(|&(_, until)| until > now_us);
        }
        (before - self.candidates.len()) as u64
    }

    fn wake_at(&self) -> Option<u64> {
        let candidates = self
            .candidates
            .iter()
            .map(|candidate| match candidate.idle_check {
                Some(check) if check.needs_probe(self.active_heard) => 0,
                Some(check) if check.validated_limit.is_some() => check.until.unwrap_or(0),
                _ if self.can_challenge(candidate) => candidate.due_at.min(candidate.deadline),
                _ => candidate.deadline,
            })
            .min();
        let recent = self.recent_responses.iter().map(|&(_, until)| until).min();
        match (candidates, recent) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }
}

pub struct SecureConnection<C: Crypto> {
    crypto: C,
    config: Config,
    connection: Connection,
    phase: Phase<C>,
    replay: ReplayWindow,
    scratch: Vec<u8>,
    local_static: [u8; PUBLIC_KEY_LEN],
    remote_static: [u8; PUBLIC_KEY_LEN],
    remote_payload: Option<Vec<u8>>,
    handshake_hash: Option<[u8; HASH_LEN]>,
    ids: ConnectionIds,
    known_ephemeral: Option<[u8; PUBLIC_KEY_LEN]>,
    paths: Paths,
    silence_heard: u64,
    silence_sent_at: Option<u64>,
    silence_started_at: u64,
    ticked_at: u64,
    moved_at: Option<u64>,
    switched_at: Option<u64>,
    last_id_challenge: Option<u32>,
    dead: bool,
    closing: u8,
    closed_by_peer: bool,
    stats: SecurityStats,
}

impl<C: Crypto> SecureConnection<C> {
    fn new(crypto: C, config: Config, phase: Phase<C>, remote_static: [u8; PUBLIC_KEY_LEN], now_us: u64) -> Self {
        let local_static = crypto.static_public();
        let connection = Connection::with_overhead(config.clone(), now_us, CONNECTION_ID_LEN + TAG_LEN);
        let scratch = vec![0; config.max_packet_size];
        let ids = ConnectionIds::new(config.connection_id);
        Self {
            crypto,
            config,
            connection,
            phase,
            replay: ReplayWindow::new(),
            scratch,
            local_static,
            remote_static,
            remote_payload: None,
            handshake_hash: None,
            ids,
            known_ephemeral: None,
            paths: Paths::new(now_us),
            silence_heard: 0,
            silence_sent_at: None,
            silence_started_at: 0,
            ticked_at: 0,
            moved_at: None,
            switched_at: None,
            last_id_challenge: None,
            dead: false,
            closing: 0,
            closed_by_peer: false,
            stats: SecurityStats::default(),
        }
    }

    pub fn connect(
        crypto: C,
        config: Config,
        prologue: &[u8],
        remote_static: &[u8; PUBLIC_KEY_LEN],
        payload: &[u8],
        now_us: u64,
    ) -> Result<Self, HandshakeError> {
        if config.send_limit() < INITIATION_OVERHEAD || payload.len() > max_handshake_payload(&config) {
            return Err(HandshakeError::PayloadTooLarge);
        }
        let mut handshake = Handshake::initiator(&crypto, prologue, remote_static);
        let mut message = vec![INITIATION];
        handshake.write_first(&crypto, &padded(config.connection_id, payload, config.send_limit() - 1 - FIRST_MESSAGE_FIXED_LEN - MACS_LEN), &mut message)?;
        let mac1 = admission::mac(&crypto, &admission::mac1_key(&crypto, remote_static), &message);
        message.extend_from_slice(&mac1);
        message.extend_from_slice(&[0; MAC_LEN]);
        let phase = Phase::Initiating(Box::new(Initiation {
            handshake: Some(handshake),
            message,
            prologue: prologue.to_vec(),
            payload: payload.to_vec(),
            started_at: now_us,
            first_sent_at: None,
            next_send_at: now_us,
            interval_us: config.initial_rto_us,
            cookie: None,
        }));
        Ok(Self::new(crypto, config, phase, *remote_static, now_us))
    }

    fn adopt(&mut self, accepted: Accepted) {
        self.remote_payload = Some(accepted.remote_payload);
        self.handshake_hash = Some(accepted.handshake_hash);
        self.ids.set_remote(accepted.remote_id);
    }

    pub fn is_established(&self) -> bool {
        !self.is_dead() && matches!(self.phase, Phase::Established { confirmed: true, .. })
    }

    pub fn remote_static(&self) -> &[u8; PUBLIC_KEY_LEN] {
        &self.remote_static
    }

    pub fn remote_payload(&self) -> Option<&[u8]> {
        self.remote_payload.as_deref()
    }

    pub fn handshake_hash(&self) -> Option<&[u8; HASH_LEN]> {
        self.handshake_hash.as_ref()
    }

    pub fn security_stats(&self) -> SecurityStats {
        self.stats
    }

    pub fn local_connection_ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.ids.local_ids()
    }

    pub fn add_connection_id(&mut self, id: u32) -> bool {
        self.is_established() && self.ids.add(id)
    }

    pub fn connection(&self) -> &Connection {
        &self.connection
    }

    pub fn stats(&self) -> Stats {
        self.connection.stats()
    }

    pub fn is_dead(&self) -> bool {
        self.dead || self.connection.is_dead()
    }

    pub fn close(&mut self) {
        if self.is_dead() || self.closing > 0 {
            return;
        }
        if matches!(self.phase, Phase::Established { confirmed: true, .. }) {
            self.closing = CLOSE_COPIES;
        } else {
            self.dead = true;
        }
    }

    pub fn closed_by_peer(&self) -> bool {
        self.closed_by_peer
    }

    pub(crate) fn poll_close(&mut self, out: &mut [u8]) -> Option<(usize, u64)> {
        if self.closing == 0 {
            return None;
        }
        self.closing -= 1;
        if self.closing == 0 {
            self.dead = true;
        }
        let plain = DATA_PREFIX + wire::CLOSE_FRAME_LEN;
        let number = self.connection.take_packet_number(CLOSE_PACKET_LEN);
        wire::write_header(out, number, false);
        self.address(out, self.paths.active);
        wire::write_close_frame(&mut out[DATA_PREFIX..plain]);
        let size = self.seal_into(out, plain, number)?;
        Some((size, self.paths.active))
    }

    pub fn path(&self) -> u64 {
        self.paths.active
    }

    pub fn active_send_packet_size(&self) -> usize {
        self.connection.effective_send_limit()
    }

    pub fn try_set_send_packet_size(&mut self, size: usize) -> bool {
        self.connection.try_set_send_packet_size(size)
    }

    pub fn on_overlay_path_change(&mut self, now_us: u64) {
        if self.is_established() {
            self.connection.on_path_change(now_us);
        }
    }

    pub fn validating(&self) -> impl Iterator<Item = u64> + '_ {
        self.paths.candidates.iter().map(|candidate| candidate.path)
    }

    pub fn alternates(&self) -> impl Iterator<Item = u64> + '_ {
        self.paths.alternates.iter().copied()
    }

    pub fn set_path_cost(&mut self, path: u64, cost: u8) {
        self.paths.set_cost(path, cost);
    }

    pub fn probe_path(&mut self, now_us: u64, path: u64) -> bool {
        if !self.is_established() {
            return false;
        }
        let started = self.paths.probe(now_us, path, self.config.initial_rto_us, true);
        if started {
            self.stats.path_probes += 1;
        }
        started
    }

    pub fn measure_path(&mut self, now_us: u64, path: u64) -> bool {
        if !self.is_established() {
            return false;
        }
        let started = self.paths.probe(now_us, path, self.config.initial_rto_us, false);
        if started {
            self.stats.path_probes += 1;
        }
        started
    }

    pub fn has_probe_rtt(&self) -> bool {
        !self.paths.probe_rtts.is_empty()
    }

    pub fn poll_probe_rtt(&mut self) -> Option<(u64, u64)> {
        self.paths.probe_rtts.pop_front()
    }

    fn active_quiet(connection: &Connection, paths: &Paths, now_us: u64, floor_us: u64) -> bool {
        let quiet = floor_us.max(ACTIVE_QUIET_RTTS * connection.srtt_us().max(paths.previous_srtt_us));
        now_us.saturating_sub(paths.active_heard) >= quiet
    }

    fn active_dead(connection: &Connection, paths: &Paths, now_us: u64) -> bool {
        let threshold = if paths.active_heard_since_switch { FAILING_TIMEOUTS } else { FAILING_TIMEOUTS_AFTER_SWITCH };
        connection.timeouts_in_a_row() >= threshold && Self::active_quiet(connection, paths, now_us, DEAD_QUIET_US)
    }

    fn observe_peer_path(&mut self, now_us: u64, path: u64, same_route: bool) {
        let paths = &mut self.paths;
        if path == paths.active {
            paths.candidates.retain(|candidate| candidate.proactive);
            return;
        }
        let idle_check = if paths.cost(path) > paths.cost(paths.active) {
            let current_check = |candidate: &Candidate| candidate.idle_check.filter(|check| check.active_heard == paths.active_heard);
            if paths.candidate(path).and_then(current_check).is_some() {
                return;
            }
            let until = if Self::active_dead(&self.connection, paths, now_us) {
                Some(now_us)
            } else if let Some(check) = paths.candidates.iter().find_map(current_check) {
                check.until
            } else {
                if self.connection.bytes_in_flight() != 0 || !Self::active_quiet(&self.connection, paths, now_us, ACTIVE_QUIET_US) {
                    return;
                }
                None
            };
            Some(IdlePathCheck { active_heard: paths.active_heard, until, validated_limit: None })
        } else {
            None
        };
        if let Some(candidate) = paths.candidates.iter_mut().find(|candidate| candidate.path == path) {
            if idle_check.is_some() {
                candidate.idle_check = idle_check;
            }
            return;
        }
        paths.push_candidate(now_us, path, self.config.initial_rto_us, same_route, false, true).idle_check = idle_check;
        self.stats.path_challenges += 1;
    }

    pub fn send(&mut self, now_us: u64, data: &[u8]) -> usize {
        self.connection.send(now_us, data)
    }

    pub fn open_stream(&mut self, priority: Priority) -> Option<u32> {
        self.connection.open_stream(priority)
    }

    pub fn set_priority(&mut self, stream: u32, priority: Priority) -> bool {
        self.connection.set_priority(stream, priority)
    }

    pub fn send_stream(&mut self, now_us: u64, stream: u32, data: &[u8]) -> usize {
        self.connection.send_stream(now_us, stream, data)
    }

    pub fn finish_stream(&mut self, stream: u32) -> bool {
        self.connection.finish_stream(stream)
    }

    pub fn stream_buffered(&self, stream: u32) -> usize {
        self.connection.stream_buffered(stream)
    }

    pub fn stream_progress(&self, now_us: u64, stream: u32) -> Option<StreamProgress> {
        self.connection.stream_progress(now_us, stream)
    }

    pub fn send_progress(&self, now_us: u64) -> SendProgress {
        self.connection.send_progress(now_us)
    }

    pub fn abandon_stream(&mut self, stream: u32) -> Option<usize> {
        self.connection.abandon_stream(stream)
    }

    pub fn poll_event(&mut self) -> Option<StreamEvent> {
        self.connection.poll_event()
    }

    pub fn recv(&mut self, now_us: u64, out: &mut [u8]) -> usize {
        self.connection.recv(now_us, out)
    }

    pub fn recv_stream(&mut self, now_us: u64, stream: u32, out: &mut [u8]) -> usize {
        self.connection.recv_stream(now_us, stream, out)
    }

    pub fn ping(&mut self) {
        self.connection.ping();
    }

    pub fn on_local_address_change(&mut self, now_us: u64) {
        if self.is_established() {
            self.paths.recent_responses.clear();
            self.retain_connection_id_paths(now_us);
            self.rotate_connection_ids();
            self.last_id_challenge = None;
            self.moved_at = Some(now_us);
            self.connection.on_path_change(now_us);
            self.ping();
        }
    }

    pub fn on_packet(&mut self, now_us: u64, packet: &[u8]) -> Result<(), PacketError> {
        self.on_packet_via(now_us, self.paths.active, packet)
    }

    pub fn on_packet_via(&mut self, now_us: u64, path: u64, packet: &[u8]) -> Result<(), PacketError> {
        self.on_packet_via_route(now_us, path, false, packet)
    }

    pub fn on_packet_via_route(&mut self, now_us: u64, path: u64, same_route: bool, packet: &[u8]) -> Result<(), PacketError> {
        if self.is_dead() {
            return Err(PacketError::Dead);
        }
        let result = match packet.first() {
            Some(&INITIATION) => self.on_initiation(now_us, path, packet),
            Some(&RESPONSE) => self.on_response(now_us, packet),
            Some(&COOKIE_REPLY) => self.on_cookie_reply(now_us, packet),
            _ => self.on_transport(now_us, path, same_route, packet),
        };
        match result {
            Err(PacketError::Unauthenticated) => self.stats.unauthenticated_packets += 1,
            Err(PacketError::Replayed) => self.stats.replayed_packets += 1,
            _ => {}
        }
        result
    }

    fn on_transport(&mut self, now_us: u64, path: u64, same_route: bool, packet: &[u8]) -> Result<(), PacketError> {
        let Phase::Established { keys, confirmed, response, .. } = &mut self.phase else {
            return Err(PacketError::Unauthenticated);
        };
        if packet.len() < DATA_PREFIX + 1 + TAG_LEN || packet.len() > self.config.max_packet_size {
            return Err(PacketError::Malformed);
        }
        let (truncated, _) = wire::parse_header(packet).ok_or(PacketError::Malformed)?;
        let destination = read_id(packet, wire::PACKET_HEADER_LEN).ok_or(PacketError::Malformed)?;
        if !self.ids.accepts(destination) {
            return Err(PacketError::Unauthenticated);
        }
        let number = wire::expand(truncated, self.replay.expected(self.config.initial_packet_number), wire::PACKET_NUMBER_BITS);
        let duplicate = !self.replay.is_fresh(number);
        if duplicate && (self.replay.largest != Some(number) || path == self.paths.active) {
            return Err(PacketError::Replayed);
        }
        let Some(slot) = keys.recv.slot(&self.crypto, number) else {
            return Err(Self::forgery(&mut self.dead, &self.stats));
        };
        let body_end = packet.len() - TAG_LEN;
        let tag: [u8; TAG_LEN] = packet[body_end..].try_into().map_err(|_| PacketError::Malformed)?;
        let plain = &mut self.scratch[..body_end];
        plain.copy_from_slice(&packet[..body_end]);
        let (header, body) = plain.split_at_mut(DATA_PREFIX);
        if !self.crypto.open(keys.recv.key(slot), number, header, body, &tag) {
            return Err(Self::forgery(&mut self.dead, &self.stats));
        }
        if duplicate {
            if !wire::is_path_frame(&self.scratch[DATA_PREFIX..body_end]) {
                self.observe_peer_path(now_us, path, same_route);
            }
            self.paths.on_received(now_us, path, packet.len());
            return Err(PacketError::Replayed);
        }
        if matches!(slot, RecvSlot::Next) {
            keys.recv.advance();
            self.stats.rekeys += 1;
        }
        let newest = self.replay.is_newest(number);
        self.replay.mark(number);
        if !*confirmed {
            *confirmed = true;
            *response = None;
        }
        let frames = &self.scratch[DATA_PREFIX..body_end];
        if wire::is_close_frame(frames) {
            self.closed_by_peer = true;
            self.dead = true;
            return Ok(());
        }
        if wire::is_path_frame(frames) {
            let (frame, value) = wire::parse_path_frame(frames).ok_or(PacketError::Malformed)?;
            self.on_probe(now_us, path, packet.len(), destination, frame, value);
            return Ok(());
        }
        if ConnectionIds::is_frame(frames) {
            self.stats.connection_ids_retired += self.ids.receive(frames, destination)?;
            self.connection.on_probe_received(packet.len());
            if newest {
                self.observe_peer_path(now_us, path, same_route);
            }
            self.paths.on_received(now_us, path, packet.len());
            return Ok(());
        }
        self.scratch.copy_within(..wire::PACKET_HEADER_LEN, CONNECTION_ID_LEN);
        let result = self.connection.on_packet_numbered(now_us, Some(number), &self.scratch[CONNECTION_ID_LEN..body_end]);
        if result.is_ok() && newest {
            self.observe_peer_path(now_us, path, same_route);
        }
        self.paths.on_received(now_us, path, packet.len());
        result
    }

    fn on_probe(&mut self, now_us: u64, path: u64, size: usize, destination: u32, frame: wire::PathFrame, value: u64) {
        self.connection.on_probe_received(size);
        self.paths.on_received(now_us, path, size);
        if path == self.paths.active {
            self.paths.candidates.retain(|candidate| candidate.proactive || candidate.idle_check.is_none());
        }
        match frame {
            wire::PathFrame::Challenge { same_route } => {
                self.paths.queue_response(path, value, size);
                let window = self.config.initial_rto_us * VALIDATION_RTOS;
                let recently_switched = self.switched_at.is_some_and(|at| now_us.saturating_sub(at) < window);
                if path == self.paths.active && self.last_id_challenge != Some(destination) {
                    self.paths.recent_responses.clear();
                    self.retain_connection_id_paths(now_us);
                    self.rotate_connection_ids();
                    self.last_id_challenge = Some(destination);
                }
                if same_route && path == self.paths.active {
                    self.connection.hold_timeouts(now_us + 2 * self.connection.srtt_us());
                } else if path == self.paths.active && !recently_switched && self.moved_at.is_none_or(|at| now_us.saturating_sub(at) >= window) {
                    self.moved_at = Some(now_us);
                    self.connection.on_path_change(now_us);
                }
            }
            wire::PathFrame::Response => {
                if let Some((path, limit)) = self.paths.on_response(now_us, value, size, self.config.send_limit()) {
                    self.finish_validation(now_us, path, limit);
                }
            }
        }
    }

    fn finish_validation(&mut self, now_us: u64, path: u64, limit: usize) {
        let costlier = self.paths.cost(path) > self.paths.cost(self.paths.active);
        let dead = costlier && Self::active_dead(&self.connection, &self.paths, now_us);
        let Some(candidate) = self.paths.candidates.iter_mut().find(|candidate| candidate.path == path) else { return };
        let same_route = candidate.same_route;
        let mut switch = candidate.switch_on_pass && (!costlier || dead);
        if let Some(check) = &mut candidate.idle_check
            && check.active_heard == self.paths.active_heard
        {
            if costlier && !dead && check.until.is_none_or(|at| now_us < at) {
                check.validated_limit = Some(limit);
                return;
            }
            switch = true;
        }
        if !switch || !self.connection.try_set_send_packet_size(limit) {
            self.paths.keep_alternate(path);
            self.stats.alternates_kept += 1;
            return;
        }
        self.paths.switch_to(now_us, path, self.connection.srtt_us());
        self.switched_at = Some(now_us);
        if same_route {
            self.connection.on_port_change();
            self.connection.ack_now(now_us);
            self.stats.port_migrations += 1;
        } else {
            self.connection.on_path_change(now_us);
        }
        self.stats.migrations += 1;
    }

    fn forgery(dead: &mut bool, stats: &SecurityStats) -> PacketError {
        if stats.unauthenticated_packets + 1 >= MAX_FORGERIES {
            *dead = true;
        }
        PacketError::Unauthenticated
    }

    pub fn awaits_cookie(&self, packet: &[u8]) -> bool {
        matches!(&self.phase, Phase::Initiating(initiation)
            if is_cookie_reply(packet) && packet.get(1..1 + MAC_LEN).is_some_and(|mac1| admission::same(mac1, initiation.mac1())))
    }

    fn on_cookie_reply(&mut self, now_us: u64, packet: &[u8]) -> Result<(), PacketError> {
        let Phase::Initiating(initiation) = &mut self.phase else {
            return Err(PacketError::Replayed);
        };
        let cookie = admission::open_cookie(&self.crypto, &self.remote_static, initiation.mac1(), packet).ok_or(PacketError::Unauthenticated)?;
        if initiation.usable_cookie(now_us).is_none() {
            initiation.next_send_at = now_us;
        }
        initiation.cookie = Some((cookie, now_us));
        self.stats.cookies_received += 1;
        Ok(())
    }

    fn on_initiation(&mut self, now_us: u64, path: u64, packet: &[u8]) -> Result<(), PacketError> {
        if let Phase::Established { response: Some(response), .. } = &mut self.phase
            && same_request(&response.initiation, packet)
        {
            response.due = true;
            self.paths.active = path;
            self.ids.handshake_path(path);
            return Ok(());
        }
        if self.known_ephemeral.is_some_and(|known| ephemeral_of(packet) == Some(&known[..])) {
            return Err(PacketError::Replayed);
        }
        let Phase::Initiating(initiation) = &self.phase else {
            return Err(PacketError::Handshake);
        };
        let incoming = Incoming::read(&self.crypto, &initiation.prologue, packet)?;
        if incoming.remote_static() != &self.remote_static {
            return Err(PacketError::Handshake);
        }
        let ephemeral = ephemeral_of(packet).and_then(|bytes| bytes.try_into().ok());
        if self.local_static > self.remote_static {
            self.known_ephemeral = ephemeral;
            return Ok(());
        }
        let payload = initiation.payload.clone();
        let (phase, accepted) = respond(&self.crypto, &self.config, incoming, &payload, now_us).map_err(packet_error)?;
        self.phase = phase;
        self.known_ephemeral = ephemeral;
        self.adopt(accepted);
        self.connection.reset_clock(now_us);
        self.stats.role_switches += 1;
        Ok(())
    }

    fn on_response(&mut self, now_us: u64, packet: &[u8]) -> Result<(), PacketError> {
        let Phase::Initiating(initiation) = &mut self.phase else {
            return Err(PacketError::Replayed);
        };
        let handshake = initiation.handshake.as_mut().ok_or(PacketError::Malformed)?;
        let mut plain = Vec::new();
        handshake.read_second(&self.crypto, packet.get(RESPONSE_PREFIX..).unwrap_or(&[]), &mut plain).map_err(packet_error)?;
        let Some((remote_id, remote_payload)) = unpadded(&plain).map(|(id, payload)| (id, payload.to_vec())) else {
            self.dead = true;
            return Err(PacketError::Malformed);
        };
        if self.stats.handshake_retransmissions == 0 {
            self.stats.handshake_rtt_us = initiation.first_sent_at.map_or(0, |sent| now_us.saturating_sub(sent));
        }
        let keys = initiation.handshake.take().and_then(|handshake| handshake.finish(&self.crypto)).ok_or(PacketError::Malformed)?;
        self.handshake_hash = Some(keys.handshake_hash);
        self.remote_payload = Some(remote_payload);
        self.ids.set_remote(remote_id);
        self.phase = Phase::Established { keys: Keys::new(keys, &self.config), confirmed: true, established_at: now_us, response: None };
        self.connection.reset_clock(now_us);
        self.connection.ping();
        Ok(())
    }

    pub fn poll_transmit(&mut self, now_us: u64, out: &mut [u8]) -> Option<usize> {
        self.poll_transmit_via(now_us, out).map(|(size, _)| size)
    }

    pub fn poll_transmit_via(&mut self, now_us: u64, out: &mut [u8]) -> Option<(usize, u64)> {
        if self.is_dead() {
            return None;
        }
        if self.closing > 0 {
            return self.poll_close(out);
        }
        let current = self.paths.active;
        match &mut self.phase {
            Phase::Initiating(initiation) => {
                if initiation.next_send_at > now_us {
                    return None;
                }
                if initiation.first_sent_at.is_some() {
                    self.stats.handshake_retransmissions += 1;
                } else {
                    initiation.first_sent_at = Some(now_us);
                }
                initiation.next_send_at = now_us + initiation.interval_us;
                initiation.interval_us = (initiation.interval_us * 2).min(self.config.max_rto_us);
                let size = initiation.message.len();
                out[..size].copy_from_slice(&initiation.message);
                if let Some(cookie) = initiation.usable_cookie(now_us) {
                    let mac2 = admission::mac(&self.crypto, cookie, &out[..size - MAC_LEN]);
                    out[size - MAC_LEN..size].copy_from_slice(&mac2);
                }
                self.stats.handshake_packets_sent += 1;
                Some((size, current))
            }
            Phase::Established { confirmed, response, .. } => {
                if let Some(response) = response.as_mut().filter(|response| response.due) {
                    response.due = false;
                    let size = response.message.len();
                    out[..size].copy_from_slice(&response.message);
                    self.stats.handshake_packets_sent += 1;
                    return Some((size, current));
                }
                if !*confirmed {
                    return None;
                }
                self.poll_established(now_us, out)
            }
        }
    }

    fn poll_established(&mut self, now_us: u64, out: &mut [u8]) -> Option<(usize, u64)> {
        self.retain_connection_id_paths(now_us);
        let mut sent_idle_probe = false;
        let (size, number, path) = match self.write_probe(now_us, out) {
            Some(probe) => probe,
            None => {
                self.address(out, self.paths.active);
                if let Some(control) = self.write_connection_ids(now_us, out) {
                    let (plain, number, path) = control;
                    let size = self.seal_into(out, plain, number)?;
                    self.paths.on_sent(path, size);
                    return Some((size, path));
                }
                let active_heard = self.paths.active_heard;
                let probe = self.paths.candidates.iter().any(|candidate| candidate.idle_check.is_some_and(|check| check.needs_probe(active_heard)));
                let (size, ping_sent) = self.connection.poll_transmit_with_probe(now_us, &mut out[CONNECTION_ID_LEN..], probe)?;
                sent_idle_probe = probe && ping_sent;
                out.copy_within(CONNECTION_ID_LEN..DATA_PREFIX, 0);
                self.address(out, self.paths.active);
                (size + CONNECTION_ID_LEN, self.connection.last_packet_number(), self.paths.active)
            }
        };
        let sealed = self.seal_into(out, size, number)?;
        if sent_idle_probe {
            let until = now_us + self.config.initial_rto_us.min(ACTIVE_QUIET_US);
            let active_heard = self.paths.active_heard;
            for check in self.paths.candidates.iter_mut().filter_map(|candidate| candidate.idle_check.as_mut()) {
                if check.needs_probe(active_heard) {
                    check.until = Some(until);
                }
            }
        }
        self.paths.on_sent(path, sealed);
        Some((sealed, path))
    }

    fn seal_into(&mut self, out: &mut [u8], size: usize, number: u64) -> Option<usize> {
        let Phase::Established { keys, .. } = &mut self.phase else {
            return None;
        };
        let before = keys.send.epoch;
        let key = keys.send.for_packet(&self.crypto, number);
        let (header, body) = out[..size].split_at_mut(DATA_PREFIX);
        let tag = self.crypto.seal(key, number, header, body);
        self.stats.rekeys += keys.send.epoch - before;
        out[size..size + TAG_LEN].copy_from_slice(&tag);
        Some(size + TAG_LEN)
    }

    fn address(&mut self, out: &mut [u8], path: u64) {
        let (id, rotated, exhausted) = self.ids.address(path, false);
        self.stats.connection_id_rotations += u64::from(rotated);
        self.stats.connection_id_exhaustions += u64::from(exhausted);
        out[wire::PACKET_HEADER_LEN..DATA_PREFIX].copy_from_slice(&id.to_be_bytes());
    }

    fn rotate_connection_ids(&mut self) {
        let (rotated, exhausted) = self.ids.rotate();
        self.stats.connection_id_rotations += rotated;
        self.stats.connection_id_exhaustions += exhausted;
    }

    fn retain_connection_id_paths(&mut self, now_us: u64) {
        if !self.paths.recent_responses.is_empty() {
            self.paths.recent_responses.retain(|&(_, until)| until > now_us);
        }
        let paths = &self.paths;
        self.ids.retain_paths(|path| {
            path == paths.active
                || paths.candidate(path).is_some()
                || paths.responses.iter().any(|(reply, _, _)| *reply == path)
                || paths.recent_responses.iter().any(|&(reply, _)| reply == path)
        });
    }

    fn write_connection_ids(&mut self, now_us: u64, out: &mut [u8]) -> Option<(usize, u64, u64)> {
        let retry = self.config.initial_rto_us.max(2 * self.connection.srtt_us()).min(self.config.max_rto_us);
        let (length, retransmission) = self.ids.write(now_us, retry, &mut out[DATA_PREFIX..])?;
        let plain = DATA_PREFIX + length;
        let number = self.connection.take_packet_number(plain + TAG_LEN);
        wire::write_header(out, number, false);
        self.stats.connection_id_packets += 1;
        self.stats.connection_id_retransmissions += u64::from(retransmission);
        Some((plain, number, self.paths.active))
    }

    fn write_probe(&mut self, now_us: u64, out: &mut [u8]) -> Option<(usize, u64, u64)> {
        let hold_us = (self.config.initial_rto_us * VALIDATION_RTOS).max(1);
        let (frame, path, value, size) = match self.paths.next_response(now_us, self.connection.effective_send_limit(), hold_us) {
            Some((path, value, size)) => (wire::PathFrame::Response, path, value, size),
            None => {
                let (path, value, size, same_route) = self.paths.next_challenge(now_us, self.config.send_limit())?;
                (wire::PathFrame::Challenge { same_route }, path, value, size)
            }
        };
        let number = self.connection.take_packet_number(size);
        let plain = size - TAG_LEN;
        wire::write_header(out, number, false);
        self.address(out, path);
        wire::write_path_frame(&mut out[DATA_PREFIX..plain], frame, value);
        Some((plain, number, path))
    }

    fn silence_ping_at(&self) -> Option<u64> {
        if self.connection.bytes_in_flight() > 0 {
            return None;
        }
        let heard = self.connection.last_heard();
        let answered = self.silence_sent_at.is_some_and(|sent| heard > sent && self.connection.last_data_at() <= sent);
        if answered {
            return Some(heard + self.config.dead_after_us / 2);
        }
        let base = self.silence_interval();
        let last = match self.silence_sent_at {
            Some(sent) if self.silence_heard == heard => sent,
            _ => heard,
        };
        let at = last + base;
        (at - heard < self.config.dead_after_us || at < self.silence_started_at + SILENCE_PROBE_INTERVALS * base).then_some(at)
    }

    fn silence_interval(&self) -> u64 {
        SILENCE_PING_US.max(SILENCE_PING_RTTS * self.connection.srtt_us())
    }

    fn silent_past_deadline(&self, now_us: u64) -> bool {
        let heard = self.connection.last_heard();
        self.silence_sent_at.is_some_and(|sent| sent >= heard)
            && now_us.saturating_sub(heard) >= self.config.dead_after_us
            && now_us >= self.silence_deadline(heard)
    }

    fn silence_deadline(&self, heard: u64) -> u64 {
        (heard + self.config.dead_after_us).max(self.silence_started_at + SILENCE_PROBE_INTERVALS * self.silence_interval())
    }

    pub fn tick(&mut self, now_us: u64) {
        if self.is_dead() {
            return;
        }
        let pending_since = match &self.phase {
            Phase::Initiating(initiation) => Some(initiation.started_at),
            Phase::Established { confirmed: false, established_at, .. } => Some(*established_at),
            Phase::Established { .. } => None,
        };
        match pending_since {
            Some(since) if now_us.saturating_sub(since) >= self.config.dead_after_us => self.dead = true,
            Some(_) => {}
            None => self.tick_established(now_us),
        }
    }

    fn tick_established(&mut self, now_us: u64) {
        self.stats.path_failures += self.paths.expire(now_us);
        while let Some((path, limit)) = self.paths.candidates.iter().filter_map(|candidate| {
            let check = candidate.idle_check.filter(|check| check.until.map_or(check.active_heard != self.paths.active_heard, |at| at <= now_us))?;
            Some((candidate.path, check.validated_limit?))
        }).min_by_key(|(path, _)| self.paths.cost(*path)) {
            self.finish_validation(now_us, path, limit);
        }
        self.retain_connection_id_paths(now_us);
        self.connection.tick(now_us);
        if now_us.saturating_sub(self.ticked_at) > 2 * self.silence_interval()
            && self.silence_sent_at.is_some_and(|sent| sent >= self.connection.last_heard())
        {
            self.silence_sent_at = None;
        }
        self.ticked_at = now_us;
        if self.silent_past_deadline(now_us) {
            self.dead = true;
            return;
        }
        if Self::active_dead(&self.connection, &self.paths, now_us)
            && let Some(path) = self.paths.fallback()
            && self.paths.probe(now_us, path, self.config.initial_rto_us, true)
        {
            self.stats.path_probes += 1;
            self.stats.fallback_probes += 1;
        }
        if self.silence_ping_at().is_some_and(|at| at <= now_us) {
            let heard = self.connection.last_heard();
            let continues = self.silence_heard == heard
                && self.silence_sent_at.is_some_and(|sent| now_us.saturating_sub(sent) <= 2 * self.silence_interval());
            if !continues {
                self.silence_started_at = now_us;
            }
            self.silence_heard = heard;
            self.silence_sent_at = Some(now_us);
            self.stats.silence_pings += 1;
            self.ping();
        }
    }

    pub fn needs_fine_timer(&self, granularity_us: u64) -> bool {
        matches!(self.phase, Phase::Established { confirmed: true, .. }) && self.connection.needs_fine_timer(granularity_us)
    }

    pub fn next_wake(&self) -> Option<u64> {
        if self.is_dead() {
            return None;
        }
        if self.closing > 0 {
            return Some(0);
        }
        match &self.phase {
            Phase::Initiating(initiation) => Some(initiation.next_send_at.min(initiation.started_at + self.config.dead_after_us)),
            Phase::Established { confirmed: false, established_at, response, .. } => {
                if response.as_ref().is_some_and(|response| response.due) {
                    Some(*established_at)
                } else {
                    Some(established_at + self.config.dead_after_us)
                }
            }
            Phase::Established { established_at, .. } => {
                let mut wake = self.paths.wake_at();
                let mut consider = |at: u64| wake = Some(wake.map_or(at, |value: u64| value.min(at)));
                if !self.paths.responses.is_empty() || self.connection.ping_pending() {
                    consider(*established_at);
                }
                if let Some(at) = self.connection.next_wake() {
                    consider(at);
                }
                if let Some(at) = self.silence_ping_at() {
                    consider(at);
                }
                if self.silence_sent_at.is_some_and(|sent| sent >= self.connection.last_heard()) {
                    consider(self.silence_deadline(self.connection.last_heard()));
                }
                if let Some(at) = self.ids.next_wake() {
                    consider(at);
                }
                wake
            }
        }
    }
}

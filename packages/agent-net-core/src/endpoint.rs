use alloc::boxed::Box;
use alloc::collections::{BTreeMap, VecDeque};
use alloc::string::String;
use alloc::vec::Vec;
use core::fmt::{Debug, Write};
use core::net::{IpAddr, SocketAddr};

use crate::admission::{Admission, Admitter, Gate, Verdict};

use crate::connection::{Config, PacketError};
use crate::crypto::{Crypto, PUBLIC_KEY_LEN};
use crate::ids::MAX_IDS;
use crate::noise::HandshakeError;
use crate::secure::{CLOSE_PACKET_LEN, INITIATION_OVERHEAD, Incoming, SecureConnection, destination_id, is_cookie_reply, is_initiation};

const MAX_PATHS: usize = 16;
const MAX_UNCONFIRMED: usize = 1024;
const MAX_OUTGOING: usize = 256;

pub trait PathAddress: Copy + Eq + Debug {
    fn same_host(&self, other: &Self) -> bool;
    fn cost(&self) -> u8 {
        0
    }
    fn write_identity(&self, out: &mut Vec<u8>) {
        let mut text = String::new();
        let _ = write!(text, "{self:?}");
        out.extend_from_slice(text.as_bytes());
    }
}

impl PathAddress for SocketAddr {
    fn same_host(&self, other: &Self) -> bool {
        self.ip() == other.ip()
    }

    fn write_identity(&self, out: &mut Vec<u8>) {
        match self.ip() {
            IpAddr::V4(ip) => out.extend_from_slice(&ip.octets()),
            IpAddr::V6(ip) => out.extend_from_slice(&ip.octets()),
        }
        out.extend_from_slice(&self.port().to_be_bytes());
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct EndpointStats {
    pub datagrams_received: u64,
    pub bytes_received: u64,
    pub datagrams_sent: u64,
    pub bytes_sent: u64,
    pub unknown_destination: u64,
    pub rejected_initiations: u64,
    pub bad_mac1: u64,
    pub cookie_replies: u64,
    pub throttled_initiations: u64,
}

struct Slot<C: Crypto, A: PathAddress> {
    connection: SecureConnection<C>,
    routing_ids: Vec<u32>,
    paths: BTreeMap<u64, (A, u64)>,
    next_path: u64,
    prefer_relay: bool,
}

impl<C: Crypto, A: PathAddress> Slot<C, A> {
    fn new(mut connection: SecureConnection<C>, peer: A, now_us: u64) -> Self {
        if peer.cost() != 0 {
            connection.set_path_cost(0, peer.cost());
        }
        let routing_ids = connection.local_connection_ids().collect();
        Self { connection, routing_ids, paths: BTreeMap::from([(0, (peer, now_us))]), next_path: 1, prefer_relay: false }
    }

    fn effective_cost(&self, address: A) -> u8 {
        if self.prefer_relay {
            if address.cost() > 0 { 0 } else { 2 }
        } else {
            address.cost()
        }
    }

    fn set_prefer_relay(&mut self, prefer: bool) {
        if self.prefer_relay == prefer {
            return;
        }
        self.prefer_relay = prefer;
        for (&path, &(address, _)) in &self.paths {
            self.connection.set_path_cost(path, self.effective_cost(address));
        }
    }

    fn knows(&self, address: A) -> bool {
        self.paths.values().any(|(known, _)| *known == address)
    }

    fn same_route(&self, from: A) -> bool {
        self.paths.get(&self.connection.path()).is_some_and(|(active, _)| active.same_host(&from) && *active != from)
    }

    fn path_of(&mut self, from: A, now_us: u64) -> u64 {
        if let Some((&path, entry)) = self.paths.iter_mut().find(|(_, (address, _))| *address == from) {
            entry.1 = now_us;
            return path;
        }
        if self.paths.len() >= MAX_PATHS {
            let keep: Vec<u64> = core::iter::once(self.connection.path()).chain(self.connection.validating()).chain(self.connection.alternates()).collect();
            let oldest = self.paths.iter().filter(|(path, _)| !keep.contains(path)).min_by_key(|(_, (_, seen))| *seen).map(|(&path, _)| path);
            if let Some(path) = oldest {
                self.paths.remove(&path);
            }
        }
        let path = self.next_path;
        self.next_path += 1;
        self.paths.insert(path, (from, now_us));
        let cost = self.effective_cost(from);
        if cost != 0 {
            self.connection.set_path_cost(path, cost);
        }
        path
    }
}

type Admit<C, A> = Box<dyn FnMut(&Incoming<C>, A) -> bool>;

struct Listener<C: Crypto, A> {
    prologue: Vec<u8>,
    config: Config,
    payload: Vec<u8>,
    crypto: Box<dyn FnMut() -> C>,
    admit: Admit<C, A>,
    gate: Gate<C>,
}

pub struct Endpoint<C: Crypto, A: PathAddress = SocketAddr> {
    connections: BTreeMap<u32, Slot<C, A>>,
    destinations: BTreeMap<u32, u32>,
    listener: Option<Listener<C, A>>,
    accepted: VecDeque<u32>,
    random: Box<dyn FnMut() -> u32>,
    admitter: Admitter,
    outgoing: VecDeque<(Vec<u8>, A)>,
    stats: EndpointStats,
}

impl<C: Crypto, A: PathAddress> Endpoint<C, A> {
    pub fn new(random: impl FnMut() -> u32 + 'static) -> Self {
        Self {
            connections: BTreeMap::new(),
            destinations: BTreeMap::new(),
            listener: None,
            accepted: VecDeque::new(),
            random: Box::new(random),
            admitter: Admitter::new(),
            outgoing: VecDeque::new(),
            stats: EndpointStats::default(),
        }
    }

    pub fn set_admission(&mut self, admission: Admission) {
        self.admitter.config = admission;
    }

    pub fn stats(&self) -> EndpointStats {
        self.stats
    }

    fn allocate_id(&mut self) -> u32 {
        loop {
            let id = (self.random)();
            if id != 0 && !self.connections.contains_key(&id) && !self.destinations.contains_key(&id) {
                return id;
            }
        }
    }

    fn maintain_ids(&mut self, handle: u32) {
        let Some(slot) = self.connections.get_mut(&handle) else { return };
        slot.routing_ids.retain(|id| {
            if slot.connection.local_connection_ids().any(|local| local == *id) {
                true
            } else {
                self.destinations.remove(id);
                false
            }
        });
        if !slot.connection.is_established() {
            return;
        }
        while self.connections.get(&handle).is_some_and(|slot| slot.routing_ids.len() < MAX_IDS) {
            let id = self.allocate_id();
            let slot = self.connections.get_mut(&handle).expect("live handle");
            if !slot.connection.add_connection_id(id) {
                break;
            }
            slot.routing_ids.push(id);
            self.destinations.insert(id, handle);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn connect(
        &mut self,
        now_us: u64,
        crypto: C,
        config: Config,
        prologue: &[u8],
        remote_static: &[u8; PUBLIC_KEY_LEN],
        payload: &[u8],
        peer: A,
    ) -> Result<u32, HandshakeError> {
        let id = self.allocate_id();
        let connection = SecureConnection::connect(crypto, Config { connection_id: id, ..config }, prologue, remote_static, payload, now_us)?;
        self.connections.insert(id, Slot::new(connection, peer, now_us));
        self.destinations.insert(id, id);
        Ok(id)
    }

    pub fn listen(
        &mut self,
        prologue: &[u8],
        config: Config,
        payload: &[u8],
        mut crypto: impl FnMut() -> C + 'static,
        admit: impl FnMut(&Incoming<C>, A) -> bool + 'static,
    ) {
        let gate = Gate::new(crypto());
        self.listener = Some(Listener { prologue: prologue.to_vec(), config, payload: payload.to_vec(), crypto: Box::new(crypto), admit: Box::new(admit), gate });
    }

    pub fn has_accepted(&self) -> bool {
        !self.accepted.is_empty()
    }

    pub fn accept(&mut self) -> Option<u32> {
        self.accepted.pop_front()
    }

    pub fn ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.connections.keys().copied()
    }

    pub fn connection(&self, id: u32) -> Option<&SecureConnection<C>> {
        self.connections.get(&id).map(|slot| &slot.connection)
    }

    pub fn connection_mut(&mut self, id: u32) -> Option<&mut SecureConnection<C>> {
        self.connections.get_mut(&id).map(|slot| &mut slot.connection)
    }

    pub fn peer_addr(&self, id: u32) -> Option<A> {
        let slot = self.connections.get(&id)?;
        slot.paths.get(&slot.connection.path()).map(|(address, _)| *address)
    }

    pub fn close(&mut self, id: u32) -> Option<SecureConnection<C>> {
        let mut slot = self.connections.remove(&id)?;
        for routing_id in &slot.routing_ids {
            self.destinations.remove(routing_id);
        }
        slot.connection.close();
        let mut packet = [0; CLOSE_PACKET_LEN];
        while let Some((size, path)) = slot.connection.poll_close(&mut packet) {
            if let Some(&(address, _)) = slot.paths.get(&path)
                && self.outgoing.len() < MAX_OUTGOING
            {
                self.outgoing.push_back((packet[..size].to_vec(), address));
            }
        }
        Some(slot.connection)
    }

    pub fn probe(&mut self, now_us: u64, id: u32, address: A) -> bool {
        let Some(slot) = self.connections.get_mut(&id) else { return false };
        let path = slot.path_of(address, now_us);
        slot.connection.probe_path(now_us, path)
    }

    pub fn measure(&mut self, now_us: u64, id: u32, address: A) -> bool {
        let Some(slot) = self.connections.get_mut(&id) else { return false };
        let path = slot.path_of(address, now_us);
        slot.connection.measure_path(now_us, path)
    }

    pub fn set_prefer_relay(&mut self, id: u32, prefer: bool) -> bool {
        let Some(slot) = self.connections.get_mut(&id) else { return false };
        slot.set_prefer_relay(prefer);
        true
    }

    pub fn poll_probe_rtt(&mut self, id: u32) -> Option<(A, u64)> {
        let slot = self.connections.get_mut(&id)?;
        while let Some((path, rtt_us)) = slot.connection.poll_probe_rtt() {
            if let Some(&(address, _)) = slot.paths.get(&path) {
                return Some((address, rtt_us));
            }
        }
        None
    }

    pub fn on_local_address_change(&mut self, now_us: u64) {
        for slot in self.connections.values_mut() {
            slot.connection.on_local_address_change(now_us);
        }
    }

    pub fn next_wake(&self) -> Option<u64> {
        if !self.outgoing.is_empty() {
            return Some(0);
        }
        self.connections.values().filter_map(|slot| slot.connection.next_wake()).min()
    }

    pub fn needs_fine_timer(&self, granularity_us: u64) -> bool {
        self.connections.values().any(|slot| slot.connection.needs_fine_timer(granularity_us))
    }

    pub fn tick(&mut self, now_us: u64) {
        for slot in self.connections.values_mut() {
            if slot.connection.next_wake().is_some_and(|at| at <= now_us) {
                slot.connection.tick(now_us);
            }
        }
    }

    pub fn on_datagram(&mut self, now_us: u64, from: A, packet: &[u8]) {
        self.stats.datagrams_received += 1;
        self.stats.bytes_received += packet.len() as u64;
        if is_cookie_reply(packet) {
            match self.connections.values_mut().find(|slot| slot.connection.awaits_cookie(packet)) {
                Some(slot) => {
                    let path = slot.connection.path();
                    let _ = slot.connection.on_packet_via(now_us, path, packet);
                }
                None => self.stats.unknown_destination += 1,
            }
            return;
        }
        if is_initiation(packet) {
            if self.listener.as_ref().is_some_and(|listener| !listener.gate.mac1_ok(packet)) {
                self.stats.bad_mac1 += 1;
                return;
            }
            if packet.len() < INITIATION_OVERHEAD {
                self.stats.rejected_initiations += 1;
                return;
            }
            if let Some(slot) = self.connections.values_mut().find(|slot| slot.knows(from)) {
                let path = slot.path_of(from, now_us);
                if slot.connection.on_packet_via(now_us, path, packet) != Err(PacketError::Handshake) {
                    return;
                }
            }
            let Some(listener) = self.listener.as_ref() else {
                self.stats.rejected_initiations += 1;
                return;
            };
            let mut address = Vec::new();
            from.write_identity(&mut address);
            match self.admitter.check(&listener.gate, now_us, &address, packet, &mut self.random) {
                Verdict::Process => self.admit(now_us, from, packet),
                Verdict::Cookie(reply) => {
                    self.stats.cookie_replies += 1;
                    if self.outgoing.len() < MAX_OUTGOING {
                        self.outgoing.push_back((reply, from));
                    }
                }
                Verdict::Throttled => self.stats.throttled_initiations += 1,
            }
            return;
        }
        let Some(handle) = destination_id(packet).and_then(|id| self.destinations.get(&id)).copied() else {
            self.stats.unknown_destination += 1;
            return;
        };
        let Some(slot) = self.connections.get_mut(&handle) else { return };
        let path = slot.path_of(from, now_us);
        let same_route = slot.same_route(from);
        let _ = slot.connection.on_packet_via_route(now_us, path, same_route, packet);
        self.maintain_ids(handle);
    }

    fn admit(&mut self, now_us: u64, from: A, packet: &[u8]) {
        let unconfirmed = self.connections.values().filter(|slot| !slot.connection.is_established()).count();
        let id = self.allocate_id();
        let Some(listener) = self.listener.as_mut().filter(|_| unconfirmed < MAX_UNCONFIRMED) else {
            self.stats.rejected_initiations += 1;
            return;
        };
        let crypto = (listener.crypto)();
        let accepted = Incoming::read(&crypto, &listener.prologue, packet)
            .ok()
            .filter(|incoming| (listener.admit)(incoming, from))
            .and_then(|incoming| incoming.accept(crypto, Config { connection_id: id, ..listener.config.clone() }, &listener.payload, now_us).ok());
        match accepted {
            Some(connection) => {
                self.connections.insert(id, Slot::new(connection, from, now_us));
                self.destinations.insert(id, id);
                self.accepted.push_back(id);
            }
            None => self.stats.rejected_initiations += 1,
        }
    }

    pub fn poll_transmit(&mut self, now_us: u64, out: &mut [u8]) -> Option<(usize, A)> {
        if let Some((packet, address)) = self.outgoing.pop_front() {
            out[..packet.len()].copy_from_slice(&packet);
            self.stats.datagrams_sent += 1;
            self.stats.bytes_sent += packet.len() as u64;
            return Some((packet.len(), address));
        }
        for slot in self.connections.values_mut() {
            while let Some((size, path)) = slot.connection.poll_transmit_via(now_us, out) {
                let Some(&(address, _)) = slot.paths.get(&path) else { continue };
                self.stats.datagrams_sent += 1;
                self.stats.bytes_sent += size as u64;
                return Some((size, address));
            }
        }
        None
    }
}

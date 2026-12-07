use alloc::collections::BTreeMap;
use alloc::vec::Vec;

use crate::crypto::{Crypto, HASH_LEN, PUBLIC_KEY_LEN, TAG_LEN};

pub(crate) const MAC_LEN: usize = 16;
pub(crate) const COOKIE_LEN: usize = HASH_LEN;
const SALT_LEN: usize = 16;
pub(crate) const COOKIE_REPLY: u8 = 0x83;
pub(crate) const COOKIE_REPLY_LEN: usize = 1 + MAC_LEN + SALT_LEN + COOKIE_LEN + TAG_LEN;
const COOKIE_ROTATION_US: u64 = 120_000_000;
pub(crate) const COOKIE_USABLE_US: u64 = COOKIE_ROTATION_US - 5_000_000;
const BUSY_HOLD_US: u64 = 1_000_000;
const MAX_LIMITED_ADDRESSES: usize = 4096;
const UNIT: u64 = 1_000_000;

const MAC1_LABEL: &[u8] = b"mac1----";
const COOKIE_LABEL: &[u8] = b"cookie--";

#[derive(Clone, Copy, Debug)]
pub struct Admission {
    pub handshakes_per_second: u32,
    pub handshake_burst: u32,
    pub per_address_per_second: u32,
    pub per_address_burst: u32,
}

impl Default for Admission {
    fn default() -> Self {
        Self { handshakes_per_second: 64, handshake_burst: 64, per_address_per_second: 8, per_address_burst: 16 }
    }
}

pub(crate) fn mac1_key<C: Crypto>(crypto: &C, responder: &[u8; PUBLIC_KEY_LEN]) -> [u8; HASH_LEN] {
    crypto.hash(&[MAC1_LABEL, responder])
}

fn cookie_key<C: Crypto>(crypto: &C, responder: &[u8; PUBLIC_KEY_LEN]) -> [u8; HASH_LEN] {
    crypto.hash(&[COOKIE_LABEL, responder])
}

pub(crate) fn mac<C: Crypto>(crypto: &C, key: &[u8; HASH_LEN], message: &[u8]) -> [u8; MAC_LEN] {
    let full = crypto.hmac(key, &[message]);
    let mut out = [0; MAC_LEN];
    out.copy_from_slice(&full[..MAC_LEN]);
    out
}

pub(crate) fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |diff, (x, y)| diff | (x ^ y)) == 0
}

pub(crate) fn mac1_of(packet: &[u8]) -> Option<&[u8]> {
    let end = packet.len().checked_sub(MAC_LEN)?;
    packet.get(end.checked_sub(MAC_LEN)?..end)
}

pub(crate) fn check_mac1<C: Crypto>(crypto: &C, key: &[u8; HASH_LEN], packet: &[u8]) -> bool {
    let Some(end) = packet.len().checked_sub(2 * MAC_LEN) else { return false };
    same(&mac(crypto, key, &packet[..end]), &packet[end..end + MAC_LEN])
}

pub(crate) fn open_cookie<C: Crypto>(crypto: &C, responder: &[u8; PUBLIC_KEY_LEN], mac1: &[u8], packet: &[u8]) -> Option<[u8; COOKIE_LEN]> {
    if packet.len() != COOKIE_REPLY_LEN || packet[0] != COOKIE_REPLY || !same(&packet[1..1 + MAC_LEN], mac1) {
        return None;
    }
    let salt = &packet[1 + MAC_LEN..1 + MAC_LEN + SALT_LEN];
    let key = crypto.key(&crypto.hmac(&cookie_key(crypto, responder), &[salt]));
    let start = 1 + MAC_LEN + SALT_LEN;
    let mut cookie = [0; COOKIE_LEN];
    cookie.copy_from_slice(&packet[start..start + COOKIE_LEN]);
    let tag: [u8; TAG_LEN] = packet[start + COOKIE_LEN..].try_into().ok()?;
    crypto.open(&key, 0, mac1, &mut cookie, &tag).then_some(cookie)
}

pub(crate) struct Gate<C: Crypto> {
    crypto: C,
    mac1_key: [u8; HASH_LEN],
    cookie_key: [u8; HASH_LEN],
}

impl<C: Crypto> Gate<C> {
    pub(crate) fn new(crypto: C) -> Self {
        let public = crypto.static_public();
        let mac1_key = mac1_key(&crypto, &public);
        let cookie_key = cookie_key(&crypto, &public);
        Self { crypto, mac1_key, cookie_key }
    }

    pub(crate) fn mac1_ok(&self, packet: &[u8]) -> bool {
        check_mac1(&self.crypto, &self.mac1_key, packet)
    }

    fn cookie(&self, secret: &[u8; HASH_LEN], address: &[u8]) -> [u8; COOKIE_LEN] {
        self.crypto.hmac(secret, &[address])
    }

    fn mac2_ok(&self, packet: &[u8], cookie: &[u8; COOKIE_LEN]) -> bool {
        let Some(end) = packet.len().checked_sub(MAC_LEN) else { return false };
        same(&mac(&self.crypto, cookie, &packet[..end]), &packet[end..])
    }

    fn reply(&self, packet: &[u8], cookie: [u8; COOKIE_LEN], salt: [u8; SALT_LEN]) -> Vec<u8> {
        let mac1 = mac1_of(packet).unwrap_or(&[]);
        let key = self.crypto.key(&self.crypto.hmac(&self.cookie_key, &[&salt]));
        let mut sealed = cookie;
        let tag = self.crypto.seal(&key, 0, mac1, &mut sealed);
        let mut reply = Vec::with_capacity(COOKIE_REPLY_LEN);
        reply.push(COOKIE_REPLY);
        reply.extend_from_slice(mac1);
        reply.extend_from_slice(&salt);
        reply.extend_from_slice(&sealed);
        reply.extend_from_slice(&tag);
        reply
    }
}

#[derive(Clone, Copy)]
struct Bucket {
    tokens: u64,
    at: u64,
}

impl Bucket {
    fn full(burst: u32, now_us: u64) -> Self {
        Self { tokens: burst as u64 * UNIT, at: now_us }
    }

    fn take(&mut self, now_us: u64, per_second: u32, burst: u32) -> bool {
        let elapsed = now_us.saturating_sub(self.at);
        self.at = self.at.max(now_us);
        self.tokens = self.tokens.saturating_add(elapsed.saturating_mul(per_second as u64)).min(burst as u64 * UNIT);
        if self.tokens < UNIT {
            return false;
        }
        self.tokens -= UNIT;
        true
    }
}

struct Secrets {
    current: [u8; HASH_LEN],
    previous: [u8; HASH_LEN],
    rotated_at: u64,
}

fn random_bytes<const N: usize>(random: &mut dyn FnMut() -> u32) -> [u8; N] {
    let mut bytes = [0; N];
    for chunk in bytes.chunks_mut(4) {
        chunk.copy_from_slice(&random().to_le_bytes()[..chunk.len()]);
    }
    bytes
}

pub(crate) enum Verdict {
    Process,
    Cookie(Vec<u8>),
    Throttled,
}

pub(crate) struct Admitter {
    pub(crate) config: Admission,
    handshakes: Option<Bucket>,
    busy_until: u64,
    secrets: Option<Secrets>,
    limited: BTreeMap<Vec<u8>, Bucket>,
}

impl Admitter {
    pub(crate) fn new() -> Self {
        Self { config: Admission::default(), handshakes: None, busy_until: 0, secrets: None, limited: BTreeMap::new() }
    }

    pub(crate) fn check<C: Crypto>(&mut self, gate: &Gate<C>, now_us: u64, address: &[u8], packet: &[u8], random: &mut dyn FnMut() -> u32) -> Verdict {
        let config = self.config;
        if now_us >= self.busy_until {
            let handshakes = self.handshakes.get_or_insert_with(|| Bucket::full(config.handshake_burst, now_us));
            if handshakes.take(now_us, config.handshakes_per_second, config.handshake_burst) {
                return Verdict::Process;
            }
            self.busy_until = now_us + BUSY_HOLD_US;
        }
        let secrets = self.secrets(now_us, random);
        let current = gate.cookie(&secrets.current, address);
        let previous = gate.cookie(&secrets.previous, address);
        if gate.mac2_ok(packet, &current) || gate.mac2_ok(packet, &previous) {
            return if self.limit(now_us, address) { Verdict::Process } else { Verdict::Throttled };
        }
        Verdict::Cookie(gate.reply(packet, current, random_bytes(random)))
    }

    fn secrets(&mut self, now_us: u64, random: &mut dyn FnMut() -> u32) -> &Secrets {
        let stale = self.secrets.as_ref().map(|secrets| now_us.saturating_sub(secrets.rotated_at) / COOKIE_ROTATION_US);
        match stale {
            None | Some(2..) => self.secrets = Some(Secrets { current: random_bytes(random), previous: random_bytes(random), rotated_at: now_us }),
            Some(1) => {
                if let Some(secrets) = self.secrets.as_mut() {
                    secrets.previous = core::mem::replace(&mut secrets.current, random_bytes(random));
                    secrets.rotated_at = now_us;
                }
            }
            Some(_) => {}
        }
        self.secrets.as_ref().expect("secrets were just set")
    }

    fn limit(&mut self, now_us: u64, address: &[u8]) -> bool {
        let config = self.config;
        if !self.limited.contains_key(address) && self.limited.len() >= MAX_LIMITED_ADDRESSES {
            let idle_us = (config.per_address_burst as u64 * UNIT).div_ceil(config.per_address_per_second.max(1) as u64);
            self.limited.retain(|_, bucket| now_us.saturating_sub(bucket.at) < idle_us);
            if self.limited.len() >= MAX_LIMITED_ADDRESSES
                && let Some(oldest) = self.limited.iter().min_by_key(|(_, bucket)| bucket.at).map(|(address, _)| address.clone())
            {
                self.limited.remove(&oldest);
            }
        }
        self.limited
            .entry(address.to_vec())
            .or_insert_with(|| Bucket::full(config.per_address_burst, now_us))
            .take(now_us, config.per_address_per_second, config.per_address_burst)
    }
}

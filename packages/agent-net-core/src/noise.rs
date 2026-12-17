use alloc::vec::Vec;

use crate::crypto::{Crypto, HASH_LEN, PUBLIC_KEY_LEN, TAG_LEN};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HandshakeError {
    Malformed,
    Decrypt,
    InvalidKey,
    PayloadTooLarge,
}

#[derive(Clone)]
struct Secret([u8; HASH_LEN]);

impl Drop for Secret {
    fn drop(&mut self) {
        self.0 = [0; HASH_LEN];
        core::hint::black_box(&mut self.0);
    }
}

fn wipe(bytes: &mut [u8; HASH_LEN]) {
    *bytes = [0; HASH_LEN];
    core::hint::black_box(bytes);
}

fn hkdf<C: Crypto>(crypto: &C, chaining_key: &[u8; HASH_LEN], input: &[u8]) -> (Secret, Secret) {
    let mut temp = crypto.hmac(chaining_key, &[input]);
    let first = crypto.hmac(&temp, &[&[1]]);
    let second = crypto.hmac(&temp, &[&first, &[2]]);
    wipe(&mut temp);
    (Secret(first), Secret(second))
}

#[derive(Clone)]
struct SymmetricState {
    chaining_key: Secret,
    hash: [u8; HASH_LEN],
    key: Option<Secret>,
    nonce: u64,
}

impl SymmetricState {
    fn new<C: Crypto>(crypto: &C) -> Self {
        let mut name = Vec::with_capacity(48);
        name.extend_from_slice(b"Noise_IK_25519_");
        name.extend_from_slice(C::CIPHER.as_bytes());
        name.push(b'_');
        name.extend_from_slice(C::HASH.as_bytes());
        let mut hash = [0; HASH_LEN];
        if name.len() <= HASH_LEN {
            hash[..name.len()].copy_from_slice(&name);
        } else {
            hash = crypto.hash(&[&name]);
        }
        Self { chaining_key: Secret(hash), hash, key: None, nonce: 0 }
    }

    fn mix_hash<C: Crypto>(&mut self, crypto: &C, data: &[u8]) {
        self.hash = crypto.hash(&[&self.hash, data]);
    }

    fn mix_key<C: Crypto>(&mut self, crypto: &C, input: &[u8]) {
        let (chaining_key, key) = hkdf(crypto, &self.chaining_key.0, input);
        self.chaining_key = chaining_key;
        self.key = Some(key);
        self.nonce = 0;
    }

    fn encrypt_and_hash<C: Crypto>(&mut self, crypto: &C, plaintext: &[u8], out: &mut Vec<u8>) {
        let start = out.len();
        out.extend_from_slice(plaintext);
        if let Some(key) = &self.key {
            let key = crypto.key(&key.0);
            let tag = crypto.seal(&key, self.nonce, &self.hash, &mut out[start..]);
            out.extend_from_slice(&tag);
            self.nonce += 1;
        }
        let ciphertext = &out[start..];
        self.hash = crypto.hash(&[&self.hash, ciphertext]);
    }

    fn decrypt_and_hash<C: Crypto>(&mut self, crypto: &C, ciphertext: &[u8], out: &mut Vec<u8>) -> Result<(), HandshakeError> {
        let Some(key) = &self.key else {
            out.extend_from_slice(ciphertext);
            self.mix_hash(crypto, ciphertext);
            return Ok(());
        };
        let body = ciphertext.len().checked_sub(TAG_LEN).ok_or(HandshakeError::Malformed)?;
        let tag: [u8; TAG_LEN] = ciphertext[body..].try_into().map_err(|_| HandshakeError::Malformed)?;
        let start = out.len();
        out.extend_from_slice(&ciphertext[..body]);
        let key = crypto.key(&key.0);
        if !crypto.open(&key, self.nonce, &self.hash, &mut out[start..], &tag) {
            out.truncate(start);
            return Err(HandshakeError::Decrypt);
        }
        self.nonce += 1;
        self.mix_hash(crypto, ciphertext);
        Ok(())
    }

    fn split<C: Crypto>(&self, crypto: &C) -> (C::Key, C::Key) {
        let (first, second) = hkdf(crypto, &self.chaining_key.0, &[]);
        (crypto.key(&first.0), crypto.key(&second.0))
    }
}

fn checked_dh(result: Option<[u8; PUBLIC_KEY_LEN]>) -> Result<Secret, HandshakeError> {
    match result {
        Some(shared) if shared != [0; PUBLIC_KEY_LEN] => Ok(Secret(shared)),
        Some(mut shared) => {
            wipe(&mut shared);
            Err(HandshakeError::InvalidKey)
        }
        None => Err(HandshakeError::InvalidKey),
    }
}

fn take_key(message: &[u8], at: usize) -> Result<[u8; PUBLIC_KEY_LEN], HandshakeError> {
    message.get(at..at + PUBLIC_KEY_LEN).and_then(|bytes| bytes.try_into().ok()).ok_or(HandshakeError::Malformed)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    Start,
    SentFirst,
    Done,
}

pub const FIRST_MESSAGE_FIXED_LEN: usize = PUBLIC_KEY_LEN + PUBLIC_KEY_LEN + TAG_LEN + TAG_LEN;
pub const SECOND_MESSAGE_FIXED_LEN: usize = PUBLIC_KEY_LEN + TAG_LEN;

pub struct TransportKeys<C: Crypto> {
    pub send: C::Key,
    pub recv: C::Key,
    pub handshake_hash: [u8; HASH_LEN],
}

pub struct Handshake<C: Crypto> {
    symmetric: SymmetricState,
    initiator: bool,
    stage: Stage,
    ephemeral: Option<C::Ephemeral>,
    remote_ephemeral: [u8; PUBLIC_KEY_LEN],
    remote_static: [u8; PUBLIC_KEY_LEN],
}

impl<C: Crypto> Handshake<C> {
    pub fn initiator(crypto: &C, prologue: &[u8], remote_static: &[u8; PUBLIC_KEY_LEN]) -> Self {
        let mut symmetric = SymmetricState::new(crypto);
        symmetric.mix_hash(crypto, prologue);
        symmetric.mix_hash(crypto, remote_static);
        Self {
            symmetric,
            initiator: true,
            stage: Stage::Start,
            ephemeral: None,
            remote_ephemeral: [0; PUBLIC_KEY_LEN],
            remote_static: *remote_static,
        }
    }

    pub fn responder(crypto: &C, prologue: &[u8]) -> Self {
        let mut symmetric = SymmetricState::new(crypto);
        symmetric.mix_hash(crypto, prologue);
        symmetric.mix_hash(crypto, &crypto.static_public());
        Self {
            symmetric,
            initiator: false,
            stage: Stage::Start,
            ephemeral: None,
            remote_ephemeral: [0; PUBLIC_KEY_LEN],
            remote_static: [0; PUBLIC_KEY_LEN],
        }
    }

    pub fn remote_static(&self) -> &[u8; PUBLIC_KEY_LEN] {
        &self.remote_static
    }

    pub fn remote_ephemeral(&self) -> &[u8; PUBLIC_KEY_LEN] {
        &self.remote_ephemeral
    }

    pub fn write_first(&mut self, crypto: &C, payload: &[u8], out: &mut Vec<u8>) -> Result<(), HandshakeError> {
        if !self.initiator || self.stage != Stage::Start {
            return Err(HandshakeError::Malformed);
        }
        let mut state = self.symmetric.clone();
        let (ephemeral, public) = crypto.generate_ephemeral();
        let start = out.len();
        out.extend_from_slice(&public);
        state.mix_hash(crypto, &public);
        let result = (|| -> Result<(), HandshakeError> {
            let es = checked_dh(crypto.dh_ephemeral(&ephemeral, &self.remote_static))?;
            state.mix_key(crypto, &es.0);
            state.encrypt_and_hash(crypto, &crypto.static_public(), out);
            let ss = checked_dh(crypto.dh_static(&self.remote_static))?;
            state.mix_key(crypto, &ss.0);
            state.encrypt_and_hash(crypto, payload, out);
            Ok(())
        })();
        if let Err(error) = result {
            out.truncate(start);
            return Err(error);
        }
        self.symmetric = state;
        self.ephemeral = Some(ephemeral);
        self.stage = Stage::SentFirst;
        Ok(())
    }

    pub fn read_first(&mut self, crypto: &C, message: &[u8], payload: &mut Vec<u8>) -> Result<(), HandshakeError> {
        if self.initiator || self.stage != Stage::Start || message.len() < FIRST_MESSAGE_FIXED_LEN {
            return Err(HandshakeError::Malformed);
        }
        let mut state = self.symmetric.clone();
        let remote_ephemeral = take_key(message, 0)?;
        state.mix_hash(crypto, &remote_ephemeral);
        let es = checked_dh(crypto.dh_static(&remote_ephemeral))?;
        state.mix_key(crypto, &es.0);
        let mut remote_static = Vec::with_capacity(PUBLIC_KEY_LEN);
        state.decrypt_and_hash(crypto, &message[PUBLIC_KEY_LEN..PUBLIC_KEY_LEN * 2 + TAG_LEN], &mut remote_static)?;
        let remote_static: [u8; PUBLIC_KEY_LEN] = remote_static.try_into().map_err(|_| HandshakeError::Malformed)?;
        let ss = checked_dh(crypto.dh_static(&remote_static))?;
        state.mix_key(crypto, &ss.0);
        let start = payload.len();
        if let Err(error) = state.decrypt_and_hash(crypto, &message[PUBLIC_KEY_LEN * 2 + TAG_LEN..], payload) {
            payload.truncate(start);
            return Err(error);
        }
        self.symmetric = state;
        self.remote_ephemeral = remote_ephemeral;
        self.remote_static = remote_static;
        self.stage = Stage::SentFirst;
        Ok(())
    }

    pub fn write_second(&mut self, crypto: &C, payload: &[u8], out: &mut Vec<u8>) -> Result<(), HandshakeError> {
        if self.initiator || self.stage != Stage::SentFirst {
            return Err(HandshakeError::Malformed);
        }
        let mut state = self.symmetric.clone();
        let (ephemeral, public) = crypto.generate_ephemeral();
        let start = out.len();
        out.extend_from_slice(&public);
        state.mix_hash(crypto, &public);
        let result = (|| -> Result<(), HandshakeError> {
            let ee = checked_dh(crypto.dh_ephemeral(&ephemeral, &self.remote_ephemeral))?;
            state.mix_key(crypto, &ee.0);
            let se = checked_dh(crypto.dh_ephemeral(&ephemeral, &self.remote_static))?;
            state.mix_key(crypto, &se.0);
            Ok(())
        })();
        drop(ephemeral);
        if let Err(error) = result {
            out.truncate(start);
            return Err(error);
        }
        state.encrypt_and_hash(crypto, payload, out);
        self.symmetric = state;
        self.stage = Stage::Done;
        Ok(())
    }

    pub fn read_second(&mut self, crypto: &C, message: &[u8], payload: &mut Vec<u8>) -> Result<(), HandshakeError> {
        if !self.initiator || self.stage != Stage::SentFirst || message.len() < SECOND_MESSAGE_FIXED_LEN {
            return Err(HandshakeError::Malformed);
        }
        let ephemeral = self.ephemeral.as_ref().ok_or(HandshakeError::Malformed)?;
        let mut state = self.symmetric.clone();
        let remote_ephemeral = take_key(message, 0)?;
        state.mix_hash(crypto, &remote_ephemeral);
        let ee = checked_dh(crypto.dh_ephemeral(ephemeral, &remote_ephemeral))?;
        state.mix_key(crypto, &ee.0);
        let se = checked_dh(crypto.dh_static(&remote_ephemeral))?;
        state.mix_key(crypto, &se.0);
        let start = payload.len();
        if let Err(error) = state.decrypt_and_hash(crypto, &message[PUBLIC_KEY_LEN..], payload) {
            payload.truncate(start);
            return Err(error);
        }
        self.symmetric = state;
        self.remote_ephemeral = remote_ephemeral;
        self.ephemeral = None;
        self.stage = Stage::Done;
        Ok(())
    }

    pub fn finish(self, crypto: &C) -> Option<TransportKeys<C>> {
        if self.stage != Stage::Done {
            return None;
        }
        let (first, second) = self.symmetric.split(crypto);
        let (send, recv) = if self.initiator { (first, second) } else { (second, first) };
        Some(TransportKeys { send, recv, handshake_hash: self.symmetric.hash })
    }
}

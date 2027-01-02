use std::collections::{BTreeSet, VecDeque};
use std::net::SocketAddr;
use std::rc::Rc;

use agent_net_core::noise::Handshake;
use agent_net_core::{Admission, Config, Crypto, Endpoint, Incoming, PacketError, SecureConnection, TAG_LEN, destination_id, is_initiation};
use agent_net_sim::crypto::{AesGcm, ChaChaPoly, PROLOGUE, Probe, SecurePeer, Suite, TestCrypto};
use agent_net_sim::{Rng, Shifted, random_case, run};

fn hex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).expect("hex")).collect()
}

fn key(text: &str) -> [u8; 32] {
    hex(text).try_into().expect("32 bytes")
}

struct Vector {
    source: &'static str,
    prologue: &'static str,
    init_static: &'static str,
    init_ephemeral: &'static str,
    resp_static: &'static str,
    resp_ephemeral: &'static str,
    handshake_hash: Option<&'static str>,
    messages: &'static [(&'static str, &'static str)],
}

const AESGCM_VECTORS: &[Vector] = &[
    Vector {
        source: "cacophony Noise_IK_25519_AESGCM_SHA256",
        prologue: "4a6f686e2047616c74",
        init_static: "e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1",
        init_ephemeral: "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
        resp_static: "4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893",
        resp_ephemeral: "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
        handshake_hash: Some("669c8640d9e42a3cda2f232f78597ceefb01daa6e3df81181ccce6fc6b5026bf"),
        messages: &[
            (
                "4c756477696720766f6e204d69736573",
                "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79444e417bc55c7a8166c993356c1be41ef67818a292426f301556c7f26b21d25ddb097153891a9a956cff47b83e63ad8d701c1342c209cff1ca5ecd43402762ac249e3bd3a4c0a145fe07cb5dae28ea13a3",
            ),
            (
                "4d757272617920526f746862617264",
                "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f144808843af2ccf9972e22afc67aeafcd25162f7f98c363b7762e3e4cb7d272e39f27a5",
            ),
            ("462e20412e20486179656b", "66acfc92e3197de166809e6d4d5d003dcc819a84bc3522ca53c9d9"),
            ("4361726c204d656e676572", "71f89aa6533a6de70b0826864dd75f60806ee40170c16290189eb3"),
            ("4a65616e2d426170746973746520536179", "4795a3423550c8bf00386bd496a3e2c76c10669d2a75ab8f79b5094c5412a25705"),
            ("457567656e2042f6686d20766f6e2042617765726b", "aa0bb39097555c918e40be82abc2b909eb79d9eb87adb07e268fc37323a6cf904fd01fb391"),
        ],
    },
    Vector {
        source: "snow Noise_IK_25519_AESGCM_SHA256",
        prologue: "5468657265206973206e6f20726967687420616e642077726f6e672e2054686572652773206f6e6c792066756e20616e6420626f72696e672e",
        init_static: "98faebfdc44a30b111d755708980f247e06f6fd40909fec3d675508952a3f615",
        init_ephemeral: "01fed814d96619ca317a6011dab28db5f32cb9a29d9bdad0eaca9eb48d7b57c4",
        resp_static: "bf6aaf9bc0cd92c4c5f93ef0797f02b3bec9498cfb4a3b338f34b4d682112154",
        resp_ephemeral: "9af33ff27f261005a3e57f7a32a6abd17f57834b74b22bb7b7633abe80cd1f95",
        handshake_hash: None,
        messages: &[
            (
                "8cb1797838a7e55bee256343e843befa874c504eb42eabcc843d26707fb3f051",
                "c3b79ee926435e045ffe4b100c9b7fd2548df6dbe26cdaf9ba7672e094abd46944b359dc54c040932dc7a5797b0efb1624fefa0161ef1fce7c196d06ae9ad1925c1d1127ae542bf18e8f5a4e3c0b7ba242e47b9dd5779de7ed251fac157c5957d33db53bb9e8d6f31ec0b0dc8f79855a139129acacdcea89ee8e29943c8fcde9",
            ),
            (
                "43365623b9d678439fe922abb9b75c2ded28fbaaa0ef2c0155b650bb3eca706d",
                "24ad0a9c3e786b299f8d2bd2edb4af785d5ffa432cb278a66234cf8e8f0a902c09a740060f734f0be6b91f563e4384a8da2e34bcc077ab29a017407dfae20a8386bb50d3df38dbfd2b57d39e6f7f667f",
            ),
            ("b9eed3d18bae1234e8180140025344e29b72d32db52ca89b142a1ac47295c91e", "1bb7ca95b86a472beac1fe0a203b3b1f0f0238669e89ac18819674ea34f158bd613721e58ea4339772aaff3f060086db"),
            ("8a0724a71789f642fc06a2af90be6dded6bf2b5ab1a32e210ef19945cd0b9b68", "c57711be5a672510e6025bc0089a60d8abe47f6ae56bc7f794b8ec3d632f7a4378450ba76584ca1f23b9ae92cb72a1e0"),
        ],
    },
];

const CHACHA_VECTORS: &[Vector] = &[
    Vector {
        source: "cacophony Noise_IK_25519_ChaChaPoly_SHA256",
        prologue: "4a6f686e2047616c74",
        init_static: "e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1",
        init_ephemeral: "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
        resp_static: "4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893",
        resp_ephemeral: "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
        handshake_hash: Some("0b0f68fb0c27e03ce9b97565995ed4838cc0581b762ef72b062f6a546419fad7"),
        messages: &[
            (
                "4c756477696720766f6e204d69736573",
                "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c7944718da798efbcd91528520204f904b9bd6c7413dccdc214d951e15253e39987f18146e8cd0873654207148333479d4d16c289f0294b29960a72f48e0b7bba2e89083169825e59642148d492020664ccf7",
            ),
            (
                "4d757272617920526f746862617264",
                "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088435361e70b2ed446e6c9ec387d1d6b3b840f194e373979d241b203c4acafccf5",
            ),
            ("462e20412e20486179656b", "050e9f3c8fac16b68dbce8f8c4bfbf6617c897f9ada4aa29aa19c8"),
            ("4361726c204d656e676572", "344233a6cabb7141d80f3da2fedc311d9646bbb0f505afe403a667"),
            ("4a65616e2d426170746973746520536179", "62cdeeb172ad7ade7aa7d9e069da5790f12331bfa00177787a1d0810c67dc3b2b4"),
            ("457567656e2042f6686d20766f6e2042617765726b", "029bead1b40992327044d409d9a1f3ad8f36c3c452775d557e18bbeb2e8dfcead32d514024"),
        ],
    },
];

fn check_vector<S: Suite>(vector: &Vector) {
    let name = vector.source;
    let initiator = TestCrypto::<S>::from_secret(key(vector.init_static), 0);
    let responder = TestCrypto::<S>::from_secret(key(vector.resp_static), 0);
    initiator.script_ephemerals(&[key(vector.init_ephemeral)]);
    responder.script_ephemerals(&[key(vector.resp_ephemeral)]);
    let prologue = hex(vector.prologue);

    let mut sender = Handshake::initiator(&initiator, &prologue, &responder.public());
    let mut receiver = Handshake::responder(&responder, &prologue);
    let (payload, expected) = vector.messages[0];
    let mut message = Vec::new();
    sender.write_first(&initiator, &hex(payload), &mut message).expect("write first");
    assert_eq!(message, hex(expected), "{name}: 握手请求");
    let mut plain = Vec::new();
    receiver.read_first(&responder, &message, &mut plain).expect("read first");
    assert_eq!(plain, hex(payload), "{name}: 请求附带数据");
    assert_eq!(receiver.remote_static(), &initiator.public(), "{name}: 响应方看到的发起方身份");

    let (payload, expected) = vector.messages[1];
    let mut message = Vec::new();
    receiver.write_second(&responder, &hex(payload), &mut message).expect("write second");
    assert_eq!(message, hex(expected), "{name}: 握手回复");
    let mut plain = Vec::new();
    sender.read_second(&initiator, &message, &mut plain).expect("read second");
    assert_eq!(plain, hex(payload), "{name}: 回复附带数据");

    let initiator_keys = sender.finish(&initiator).expect("initiator keys");
    let responder_keys = receiver.finish(&responder).expect("responder keys");
    assert_eq!(initiator_keys.handshake_hash, responder_keys.handshake_hash, "{name}: 两端握手哈希");
    if let Some(hash) = vector.handshake_hash {
        assert_eq!(initiator_keys.handshake_hash.to_vec(), hex(hash), "{name}: 握手哈希");
    }
    for (index, &(payload, expected)) in vector.messages[2..].iter().enumerate() {
        let nonce = (index / 2) as u64;
        let (crypto, send, peer, recv) = if index % 2 == 0 {
            (&initiator, &initiator_keys.send, &responder, &responder_keys.recv)
        } else {
            (&responder, &responder_keys.send, &initiator, &initiator_keys.recv)
        };
        let mut body = hex(payload);
        let tag = crypto.seal(send, nonce, &[], &mut body);
        let mut sealed = body.clone();
        sealed.extend_from_slice(&tag);
        assert_eq!(sealed, hex(expected), "{name}: 传输消息 {}", index + 2);
        assert!(peer.open(recv, nonce, &[], &mut body, &tag), "{name}: 对端解不开传输消息 {}", index + 2);
        assert_eq!(body, hex(payload), "{name}: 传输消息 {} 解出来不对", index + 2);
    }
}

#[test]
fn handshake_matches_the_noise_test_vectors() {
    for vector in AESGCM_VECTORS {
        check_vector::<AesGcm>(vector);
    }
    for vector in CHACHA_VECTORS {
        check_vector::<ChaChaPoly>(vector);
    }
}

const HARD_SEEDS: [u64; 10] = [643, 910, 2181, 2383, 3052, 179_502, 449_978, 526_708, 558_214, 2_003_576];

fn seed_count() -> u64 {
    std::env::var("AGENT_NET_SEEDS").ok().and_then(|value| value.parse().ok()).unwrap_or(200)
}

fn seed_start() -> u64 {
    std::env::var("AGENT_NET_SEED_START").ok().and_then(|value| value.parse().ok()).unwrap_or(0)
}

#[test]
fn encrypted_seeds_deliver_intact_streams() {
    let seeds: Vec<u64> = match std::env::var("AGENT_NET_REPLAY") {
        Ok(value) => vec![value.parse().expect("replay seed")],
        Err(_) => {
            let start = seed_start();
            HARD_SEEDS.into_iter().chain(start..start + seed_count()).collect()
        }
    };
    let mut failures = Vec::new();
    for seed in seeds {
        let mut case = random_case(seed);
        case.config.max_packet_size = case.config.max_packet_size.max(160);
        let outcome = if seed % 3 == 0 {
            let (a, b) = SecurePeer::<ChaChaPoly>::pair(case.config.clone(), seed);
            run(a, b, case.a_link.clone(), case.b_link.clone(), &case.workload, seed)
        } else {
            let (a, b) = SecurePeer::<AesGcm>::pair(case.config.clone(), seed);
            run(a, b, case.a_link.clone(), case.b_link.clone(), &case.workload, seed)
        };
        if !outcome.finished || outcome.violation.is_some() || outcome.spurious_wakes > 0 {
            failures.push(format!(
                "seed {seed}: finished={} violation={:?} spurious_wakes={} at {}us\n  config={:?}\n  a={:?}\n  b={:?}\n  workload={:?}\n  states={:?}",
                outcome.finished, outcome.violation, outcome.spurious_wakes, outcome.finish_us, case.config, case.a_link, case.b_link, case.workload, outcome.final_states
            ));
            if failures.len() == 5 {
                break;
            }
        }
    }
    assert!(failures.is_empty(), "{} failing seeds:\n{}", failures.len(), failures.join("\n"));
}

#[test]
fn shifting_the_clock_changes_nothing() {
    for seed in HARD_SEEDS.into_iter().chain(0..seed_count().min(300)) {
        let mut case = random_case(seed);
        case.config.max_packet_size = case.config.max_packet_size.max(160);
        let pair = |at: u64| {
            let (a, b) = SecurePeer::<AesGcm>::pair_at(case.config.clone(), seed, true, at);
            (Shifted { peer: a, offset_us: at }, Shifted { peer: b, offset_us: at })
        };
        let (a, b) = pair(0);
        let base = run(a, b, case.a_link.clone(), case.b_link.clone(), &case.workload, seed);
        let (a, b) = pair(123_456_789_012_345);
        let shifted = run(a, b, case.a_link.clone(), case.b_link.clone(), &case.workload, seed);
        assert_eq!(base.trace, shifted.trace, "seed {seed}: finish {} vs {}us", base.finish_us, shifted.finish_us);
    }
}

const ONE_WAY_US: u64 = 10_000;

type Intercept<'a> = dyn FnMut(bool, &[u8]) -> Option<Vec<u8>> + 'a;

struct Pair {
    now: u64,
    config: Config,
    initiator: SecureConnection<TestCrypto>,
    responder: Option<SecureConnection<TestCrypto>>,
    listener: Option<TestCrypto>,
    in_flight: VecDeque<(u64, bool, Vec<u8>)>,
    wire: Vec<(bool, Vec<u8>)>,
    outbox: [Vec<u8>; 2],
    received: [Vec<u8>; 2],
    errors: Vec<PacketError>,
    probes: [Rc<Probe>; 2],
    reorder_every: usize,
    held: [Option<Vec<u8>>; 2],
    arrivals: [usize; 2],
}

impl Pair {
    fn new(seed: u64, config: Config, payload: &[u8]) -> Self {
        let initiator_crypto = TestCrypto::<AesGcm>::from_seed(seed * 2 + 1);
        let listener = TestCrypto::<AesGcm>::from_seed(seed * 2 + 2);
        let probes = [initiator_crypto.probe(), listener.probe()];
        let initiator = SecureConnection::connect(initiator_crypto, config.clone(), PROLOGUE, &listener.public(), payload, 0).expect("connect");
        Self {
            now: 0,
            config,
            initiator,
            responder: None,
            listener: Some(listener),
            in_flight: VecDeque::new(),
            wire: Vec::new(),
            outbox: [Vec::new(), Vec::new()],
            received: [Vec::new(), Vec::new()],
            errors: Vec::new(),
            probes,
            reorder_every: 0,
            held: [None, None],
            arrivals: [0, 0],
        }
    }

    fn deliver(&mut self, to_responder: bool, packet: &[u8]) -> Result<(), PacketError> {
        if !to_responder {
            return self.initiator.on_packet(self.now, packet);
        }
        if let Some(responder) = &mut self.responder {
            return responder.on_packet(self.now, packet);
        }
        let listener = self.listener.take().expect("listener");
        match Incoming::read(&listener, PROLOGUE, packet) {
            Ok(incoming) => {
                self.responder = Some(incoming.accept(listener, self.config.clone(), b"responder hello", self.now).expect("accept"));
                Ok(())
            }
            Err(error) => {
                self.listener = Some(listener);
                Err(error)
            }
        }
    }

    fn step(&mut self, intercept: &mut Intercept) {
        let mut buffer = vec![0; self.config.max_packet_size];
        for side in 0..2 {
            let connection = if side == 0 { Some(&mut self.initiator) } else { self.responder.as_mut() };
            let Some(connection) = connection else { continue };
            let pending = std::mem::take(&mut self.outbox[side]);
            let written = connection.send(self.now, &pending);
            self.outbox[side] = pending[written..].to_vec();
            while let Some(size) = connection.poll_transmit(self.now, &mut buffer) {
                self.wire.push((side == 0, buffer[..size].to_vec()));
                self.in_flight.push_back((self.now + ONE_WAY_US, side == 0, buffer[..size].to_vec()));
            }
            let mut chunk = [0u8; 4096];
            loop {
                let size = connection.recv(self.now, &mut chunk);
                if size == 0 {
                    break;
                }
                self.received[side].extend_from_slice(&chunk[..size]);
            }
        }
        let mut next = self.in_flight.front().map(|item| item.0);
        for wake in [self.initiator.next_wake(), self.responder.as_ref().and_then(SecureConnection::next_wake)].into_iter().flatten() {
            next = Some(next.map_or(wake, |value| value.min(wake)));
        }
        self.now = next.unwrap_or(self.now + 1_000_000).max(self.now + 1);
        while self.in_flight.front().is_some_and(|item| item.0 <= self.now) {
            let (_, to_responder, packet) = self.in_flight.pop_front().expect("in flight");
            let Some(packet) = intercept(to_responder, &packet) else { continue };
            let lane = to_responder as usize;
            self.arrivals[lane] += 1;
            if self.reorder_every > 0 && packet[0] & 0xE0 == 0xA0 && self.held[lane].is_none() && self.arrivals[lane].is_multiple_of(self.reorder_every) {
                self.held[lane] = Some(packet);
                continue;
            }
            let late = self.held[lane].take();
            for packet in std::iter::once(packet).chain(late) {
                if let Err(error) = self.deliver(to_responder, &packet) {
                    self.errors.push(error);
                }
            }
        }
        if self.initiator.next_wake().is_some_and(|at| at <= self.now) {
            self.initiator.tick(self.now);
        }
        if let Some(responder) = &mut self.responder
            && responder.next_wake().is_some_and(|at| at <= self.now)
        {
            responder.tick(self.now);
        }
    }

    fn run_until(&mut self, limit_us: u64, intercept: &mut Intercept, done: &dyn Fn(&Self) -> bool) -> bool {
        while self.now <= limit_us {
            if done(self) {
                return true;
            }
            self.step(intercept);
        }
        done(self)
    }

    fn transfer(&mut self, to_responder: &[u8], to_initiator: &[u8]) {
        self.outbox[0].extend_from_slice(to_responder);
        self.outbox[1].extend_from_slice(to_initiator);
        let (want_responder, want_initiator) = (self.received[1].len() + to_responder.len(), self.received[0].len() + to_initiator.len());
        let finished = self.run_until(self.now + 60_000_000, &mut |_, packet| Some(packet.to_vec()), &|pair| {
            pair.received[1].len() >= want_responder && pair.received[0].len() >= want_initiator
        });
        assert!(finished, "transfer stuck: errors={:?}", self.errors);
    }

    fn responder(&mut self) -> &mut SecureConnection<TestCrypto> {
        self.responder.as_mut().expect("responder")
    }
}

fn pass(_: bool, packet: &[u8]) -> Option<Vec<u8>> {
    Some(packet.to_vec())
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|window| window == needle)
}

fn marked(size: usize, mark: &[u8]) -> Vec<u8> {
    mark.iter().copied().cycle().take(size).collect()
}

#[test]
fn nothing_readable_on_the_wire() {
    let mark = b"<agent-net plaintext marker>";
    let mut pair = Pair::new(1, Config::default(), b"initiator hello: secret handshake payload");
    let (up, down) = (marked(300_000, mark), marked(120_000, mark));
    pair.transfer(&up, &down);
    assert_eq!(pair.received[1], up);
    assert_eq!(pair.received[0], down);
    assert!(pair.initiator.is_established() && pair.responder().is_established());
    assert_eq!(pair.responder().remote_payload(), Some(&b"initiator hello: secret handshake payload"[..]));
    assert_eq!(pair.initiator.remote_payload(), Some(&b"responder hello"[..]));

    let identities = [pair.initiator.remote_static().to_vec(), pair.responder().remote_static().to_vec()];
    let secrets: [&[u8]; 4] = [&mark[..16], &mark[12..], b"secret handshake", b"responder hello"];
    for (from_initiator, packet) in &pair.wire {
        for secret in secrets {
            assert!(!contains(packet, secret), "plaintext {:?} on the wire (from initiator: {from_initiator})", String::from_utf8_lossy(secret));
        }
        for identity in &identities {
            assert!(!contains(packet, identity), "a static public key is visible on the wire");
        }
    }
    assert!(pair.wire.len() > 200, "only {} packets captured", pair.wire.len());
}

#[test]
fn tampered_packets_are_rejected_without_side_effects() {
    let mut pair = Pair::new(2, Config::default(), &[]);
    let data = marked(60_000, b"tamper target ");
    pair.outbox[0].extend_from_slice(&data);
    pair.outbox[1].extend_from_slice(&data);
    let (mut seen, mut checked, mut forgeries) = (0usize, 0usize, 0usize);
    while (pair.received[1].len() < data.len() || pair.received[0].len() < data.len()) && pair.now < 10_000_000 {
        let mut held = Vec::new();
        pair.step(&mut |to_responder, packet| {
            if is_initiation(packet) || pair_is_response(to_responder, packet) {
                return Some(packet.to_vec());
            }
            seen += 1;
            if seen % 4 == 0 {
                held.push((to_responder, packet.to_vec()));
                return None;
            }
            Some(packet.to_vec())
        });
        for (to_responder, packet) in held {
            let target = if to_responder { pair.responder() } else { &mut pair.initiator };
            let before = (target.stats().packets_received, target.stats().wire_bytes_received);
            let mut variants = Vec::new();
            for bit in 0..packet.len() * 8 {
                let mut forged = packet.clone();
                forged[bit / 8] ^= 1 << (bit % 8);
                variants.push(forged);
            }
            variants.push(packet[..packet.len() - 1].to_vec());
            variants.push(packet[..packet.len() - TAG_LEN].to_vec());
            variants.push([&packet[..], &[0]].concat());
            for forged in &variants {
                let now = pair.now;
                let target = if to_responder { pair.responder() } else { &mut pair.initiator };
                let result = target.on_packet(now, forged);
                assert!(result.is_err(), "a forged {}-byte packet was accepted", forged.len());
                forgeries += 1;
            }
            let target = if to_responder { pair.responder() } else { &mut pair.initiator };
            assert_eq!(before, (target.stats().packets_received, target.stats().wire_bytes_received), "a forged packet reached the reliable layer");
            assert_eq!(pair.deliver(to_responder, &packet), Ok(()), "the genuine packet was rejected after forgeries");
            checked += 1;
        }
    }
    assert_eq!(pair.received[1], data);
    assert_eq!(pair.received[0], data);
    assert!(checked > 20, "only {checked} packets checked");
    assert!(forgeries > 10_000);
    assert!(pair.responder().security_stats().unauthenticated_packets > 0);
}

fn pair_is_response(to_responder: bool, packet: &[u8]) -> bool {
    !to_responder && packet[0] == 0x82
}

#[test]
fn tampered_handshakes_are_rejected_and_recover() {
    let mut pair = Pair::new(3, Config::default(), &[]);
    let (mut initiation_tampered, mut response_tampered) = (false, false);
    let mut intercept = |to_responder: bool, packet: &[u8]| {
        let mut packet = packet.to_vec();
        if to_responder && is_initiation(&packet) && !initiation_tampered {
            packet[40] ^= 0x20;
            initiation_tampered = true;
        } else if !to_responder && !response_tampered {
            packet[50] ^= 0x20;
            response_tampered = true;
        }
        Some(packet)
    };
    let established = pair.run_until(5_000_000, &mut intercept, &|pair| pair.initiator.is_established() && pair.responder.as_ref().is_some_and(SecureConnection::is_established));
    assert!(established, "errors={:?}", pair.errors);
    assert_eq!(pair.errors.first(), Some(&PacketError::Unauthenticated), "the tampered initiation");
    assert_eq!(pair.initiator.security_stats().unauthenticated_packets, 1, "the tampered response");
    assert!(pair.initiator.security_stats().handshake_retransmissions >= 2);
    pair.transfer(b"after recovery", b"both ways");
    assert_eq!(pair.received[1], b"after recovery");
}

#[test]
fn replayed_packets_are_rejected() {
    let mut pair = Pair::new(4, Config::default(), &[]);
    let data = marked(100_000, b"once ");
    pair.transfer(&data, &data);
    let settled = pair.run_until(pair.now + 1_000_000, &mut pass, &|pair| pair.in_flight.is_empty() && pair.now > 0);
    assert!(settled);
    let recorded = pair.wire.clone();
    for (index, (from_initiator, packet)) in recorded.iter().enumerate() {
        let to_responder = *from_initiator;
        let result = pair.deliver(to_responder, packet);
        assert_eq!(result, Err(PacketError::Replayed), "replayed packet {index} of {} ({} bytes, first byte {:#04x}, to responder {to_responder})", recorded.len(), packet.len(), packet[0]);
    }
    for _ in 0..50 {
        pair.step(&mut pass);
    }
    assert_eq!(pair.received[1], data, "replays delivered data twice");
    assert_eq!(pair.received[0], data);
    let replays = pair.initiator.security_stats().replayed_packets + pair.responder().security_stats().replayed_packets;
    assert_eq!(replays, recorded.len() as u64);

    pair.transfer(b"fresh data", b"fresh reply");
    assert_eq!(&pair.received[1][data.len()..], b"fresh data");
    assert_eq!(&pair.received[0][data.len()..], b"fresh reply");
}

#[test]
fn replayed_initiations_do_not_amplify() {
    let mut pair = Pair::new(5, Config::default(), &[]);
    pair.transfer(b"genuine", b"");
    let initiation = pair.wire.iter().find(|(_, packet)| is_initiation(packet)).map(|(_, packet)| packet.clone()).expect("initiation");

    let listener = TestCrypto::<AesGcm>::from_seed(5 * 2 + 2);
    let incoming = Incoming::read(&listener, PROLOGUE, &initiation).expect("a recorded initiation still authenticates");
    let config = Config::default();
    let mut victim = incoming.accept(listener, config.clone(), &[], 0).expect("accept");
    victim.send(0, &marked(500_000, b"eager data "));
    let mut buffer = vec![0; config.max_packet_size];
    let (mut received, mut sent, mut now) = (initiation.len(), 0, 0);
    while let Some(size) = victim.poll_transmit(now, &mut buffer) {
        sent += size;
    }
    for _ in 0..20 {
        now += 100_000;
        assert_eq!(victim.on_packet(now, &initiation), Ok(()));
        received += initiation.len();
        victim.tick(now);
        while let Some(size) = victim.poll_transmit(now, &mut buffer) {
            sent += size;
        }
    }
    assert!(sent <= received, "sent {sent} bytes for {received} received");
    assert!(sent > 0, "the response must still be resent for a lost-response retransmission");
    assert!(!victim.is_established());
    let mut deadline = 0;
    while let Some(at) = victim.next_wake() {
        assert!(at <= config.dead_after_us + 1, "wakes at {at}us without progress");
        now = now.max(at);
        victim.tick(now);
        while let Some(size) = victim.poll_transmit(now, &mut buffer) {
            sent += size;
        }
        deadline += 1;
        assert!(deadline < 100, "busy waking while unconfirmed");
    }
    assert!(victim.is_dead(), "an unconfirmed connection must give up");
    assert!(sent <= received);
}

#[test]
fn responses_never_outgrow_requests() {
    let listener = TestCrypto::<AesGcm>::from_seed(52);
    let small = Config { max_packet_size: 300, ..Config::default() };
    let mut initiator = SecureConnection::connect(TestCrypto::<AesGcm>::from_seed(51), small, PROLOGUE, &listener.public(), &[], 0).expect("connect");
    let mut buffer = vec![0; 1400];
    let size = initiator.poll_transmit(0, &mut buffer).expect("initiation");
    assert_eq!(size, 300, "the initiation is padded to the full packet size");
    let incoming = Incoming::read(&listener, PROLOGUE, &buffer[..size]).expect("read");
    let mut responder = incoming.accept(listener, Config::default(), &[], 0).expect("accept");
    responder.send(0, &marked(100_000, b"waiting "));
    let response = responder.poll_transmit(0, &mut buffer).expect("response");
    assert!(response <= size, "a {response}-byte response to a {size}-byte request");
    assert_eq!(responder.poll_transmit(0, &mut buffer), None);

    let mut forged = vec![0xA0, 0, 0];
    forged.extend_from_slice(&[0x55; 60]);
    assert_eq!(responder.on_packet(1_000, &forged), Err(PacketError::Unauthenticated));
    assert!(!responder.is_established());
    assert_eq!(responder.poll_transmit(1_000, &mut buffer), None, "a forged packet unlocked sending");
}

#[test]
fn peers_with_different_send_sizes_interoperate() {
    use agent_net_sim::{LinkProfile, Workload};
    let old = Config::default();
    let new = Config { send_packet_size: 1317, ..Config::default() };
    let link = LinkProfile { bits_per_second: 20_000_000, delay_us: 60_000, loss: 0.02, queue_us: 50_000, ..LinkProfile::default() };
    let workload = Workload { a_to_b_bytes: 2 << 20, b_to_a_bytes: 2 << 20, ..Workload::default() };
    for (initiator, responder, new_side) in [(new.clone(), old.clone(), 0), (old, new, 1)] {
        for seed in 1..=4 {
            let (a, b) = SecurePeer::<AesGcm>::pair_configs(initiator.clone(), responder.clone(), seed, true, 0);
            let outcome = run(a, b, link.clone(), link.clone(), &workload, seed);
            assert!(outcome.finished && outcome.violation.is_none(), "new side {new_side}, seed {seed}: {:?} {:?}", outcome.violation, outcome.final_states);
            assert!(outcome.largest_packet[new_side] <= 1317, "new side sent {} bytes", outcome.largest_packet[new_side]);
            assert_eq!(outcome.largest_packet[1 - new_side], 1400, "old side should still send full-size packets");
            let recovered = outcome.final_stats[new_side].as_ref().map_or(0, |stats| stats.recovered_segments);
            assert!(recovered > 0, "new side {new_side}, seed {seed}: no full-size segment was recovered from parity");
        }
    }
}

#[test]
fn stolen_static_keys_do_not_decrypt_recorded_traffic() {
    let mut pair = Pair::new(6, Config::default(), &[]);
    let probes = pair.probes.clone();
    pair.transfer(&marked(50_000, b"recorded "), &marked(20_000, b"recorded reply "));
    for probe in &probes {
        assert_eq!(probe.ephemerals_created.get(), 1);
        assert_eq!(probe.live_ephemerals.get(), 0, "an ephemeral secret outlived the handshake");
    }

    let initiation = pair.wire.iter().find(|(_, packet)| is_initiation(packet)).map(|(_, packet)| packet.clone()).expect("initiation");
    let response = pair.wire.iter().find(|(from_initiator, _)| !from_initiator).map(|(_, packet)| packet.clone()).expect("response");
    let recorded: Vec<(bool, Vec<u8>)> = pair.wire.iter().filter(|(_, packet)| packet[0] & 0xE0 == 0xA0).cloned().collect();
    assert!(recorded.len() > 50);

    let stolen_responder = TestCrypto::<AesGcm>::from_secret(TestCrypto::<AesGcm>::from_seed(6 * 2 + 2).secret_bytes(), 99);
    let incoming = Incoming::read(&stolen_responder, PROLOGUE, &initiation).expect("IK's first message is readable with the responder's key");
    let mut attacker = incoming.accept(stolen_responder, Config::default(), &[], 0).expect("accept");
    for (from_initiator, packet) in recorded.iter().filter(|(from_initiator, _)| *from_initiator) {
        assert_eq!(attacker.on_packet(0, packet), Err(PacketError::Unauthenticated), "decrypted a recorded packet (from initiator {from_initiator})");
    }
    let stolen_initiator = TestCrypto::<AesGcm>::from_secret(TestCrypto::<AesGcm>::from_seed(6 * 2 + 1).secret_bytes(), 99);
    let remote = TestCrypto::<AesGcm>::from_seed(6 * 2 + 2).public();
    let mut attacker = SecureConnection::connect(stolen_initiator, Config::default(), PROLOGUE, &remote, &[], 0).expect("connect");
    assert_eq!(attacker.on_packet(0, &response), Err(PacketError::Unauthenticated));
    for (_, packet) in recorded.iter().filter(|(from_initiator, _)| !from_initiator) {
        assert!(attacker.on_packet(0, packet).is_err());
    }
}

#[test]
fn keys_rotate_across_the_packet_number_boundary() {
    let config = Config { initial_packet_number: (1 << 20) - 41, ..Config::default() };
    let mut pair = Pair::new(7, config, &[]);
    pair.reorder_every = 7;
    let (up, down) = (marked(6_000_000, b"rotate "), marked(400_000, b"rotate back "));
    pair.transfer(&up, &down);
    assert_eq!(pair.received[1], up);
    assert_eq!(pair.received[0], down);
    assert_eq!(pair.initiator.security_stats().rekeys, 2);
    assert_eq!(pair.responder().security_stats().rekeys, 2);
    assert!(pair.errors.is_empty(), "genuine packets rejected: {:?}", pair.errors);
    assert!(pair.initiator.stats().packets_sent > 4096, "only {} packets", pair.initiator.stats().packets_sent);
}

#[test]
fn responder_can_talk_first() {
    let mut pair = Pair::new(8, Config::default(), &[]);
    pair.outbox[1].extend_from_slice(b"server greeting");
    let start = pair.now;
    let done = pair.run_until(5_000_000, &mut pass, &|pair| pair.received[0] == b"server greeting");
    assert!(done, "responder data never arrived: {:?}", pair.errors);
    assert!(pair.now - start <= 4 * ONE_WAY_US + 2_000, "took {}us", pair.now - start);
    assert!(pair.responder().is_established());
}

#[test]
fn handshake_gives_up_when_nobody_answers() {
    let mut pair = Pair::new(9, Config::default(), &[]);
    let limit = pair.config.dead_after_us + 1_000_000;
    let dead = pair.run_until(limit, &mut |_, _| None, &|pair| pair.initiator.is_dead());
    assert!(dead, "still trying after {}us", pair.now);
    let sent = pair.initiator.security_stats().handshake_packets_sent;
    assert!((5..=25).contains(&sent), "{sent} handshake packets in 30 s");
}

#[test]
fn wrong_key_or_prologue_is_rejected() {
    let config = Config::default();
    let initiator = TestCrypto::<AesGcm>::from_seed(21);
    let responder = TestCrypto::<AesGcm>::from_seed(22);
    let stranger = TestCrypto::<AesGcm>::from_seed(23);
    let mut buffer = vec![0; config.max_packet_size];

    let mut to_stranger = SecureConnection::connect(TestCrypto::<AesGcm>::from_seed(21), config.clone(), PROLOGUE, &stranger.public(), &[], 0).expect("connect");
    let size = to_stranger.poll_transmit(0, &mut buffer).expect("initiation");
    assert_eq!(Incoming::read(&responder, PROLOGUE, &buffer[..size]).err(), Some(PacketError::Unauthenticated));

    let mut other_protocol = SecureConnection::connect(initiator, config, b"another-app/1", &responder.public(), &[], 0).expect("connect");
    let size = other_protocol.poll_transmit(0, &mut buffer).expect("initiation");
    assert_eq!(Incoming::read(&responder, PROLOGUE, &buffer[..size]).err(), Some(PacketError::Unauthenticated));
}

#[test]
fn simultaneous_open_settles_on_one_handshake() {
    let config = Config::default();
    let (left_crypto, right_crypto) = (TestCrypto::<AesGcm>::from_seed(31), TestCrypto::<AesGcm>::from_seed(32));
    let (left_public, right_public) = (left_crypto.public(), right_crypto.public());
    let mut left = SecureConnection::connect(left_crypto, config.clone(), PROLOGUE, &right_public, &[], 0).expect("connect");
    let mut right = SecureConnection::connect(right_crypto, config.clone(), PROLOGUE, &left_public, &[], 0).expect("connect");
    left.send(0, b"from left");
    right.send(0, b"from right");

    let mut buffer = vec![0; config.max_packet_size];
    let mut in_flight: VecDeque<(u64, bool, Vec<u8>)> = VecDeque::new();
    let mut stale = Vec::new();
    let (mut got_left, mut got_right) = (Vec::new(), Vec::new());
    let mut now = 0;
    while now < 2_000_000 && (got_left != b"from right" || got_right != b"from left") {
        for (to_right, connection) in [(true, &mut left), (false, &mut right)] {
            while let Some(size) = connection.poll_transmit(now, &mut buffer) {
                if is_initiation(&buffer[..size]) {
                    stale.push((to_right, buffer[..size].to_vec()));
                }
                in_flight.push_back((now + ONE_WAY_US, to_right, buffer[..size].to_vec()));
            }
        }
        let mut chunk = [0u8; 64];
        let size = left.recv(now, &mut chunk);
        got_left.extend_from_slice(&chunk[..size]);
        let size = right.recv(now, &mut chunk);
        got_right.extend_from_slice(&chunk[..size]);
        now = in_flight.front().map_or(now + 1_000, |item| item.0).min(left.next_wake().unwrap_or(u64::MAX)).min(right.next_wake().unwrap_or(u64::MAX)).max(now + 1);
        while in_flight.front().is_some_and(|item| item.0 <= now) {
            let (_, to_right, packet) = in_flight.pop_front().expect("in flight");
            let target = if to_right { &mut right } else { &mut left };
            assert!(matches!(target.on_packet(now, &packet), Ok(()) | Err(PacketError::Replayed)), "rejected during simultaneous open");
        }
        for connection in [&mut left, &mut right] {
            if connection.next_wake().is_some_and(|at| at <= now) {
                connection.tick(now);
            }
        }
    }
    assert_eq!(got_left, b"from right");
    assert_eq!(got_right, b"from left");
    assert!(left.is_established() && right.is_established());
    assert_eq!(left.security_stats().role_switches + right.security_stats().role_switches, 1);
    assert_eq!(left.handshake_hash(), right.handshake_hash());
    for (to_right, packet) in stale {
        let target = if to_right { &mut right } else { &mut left };
        assert_eq!(target.on_packet(now, &packet), Err(PacketError::Replayed), "a stale simultaneous-open initiation looked like a new connection");
    }
}


#[test]
fn low_order_public_keys_are_rejected() {
    let config = Config::default();
    let low_order = [[0u8; 32], {
        let mut one = [0u8; 32];
        one[0] = 1;
        one
    }];
    for key in low_order {
        let result = SecureConnection::connect(TestCrypto::<AesGcm>::from_seed(41), config.clone(), PROLOGUE, &key, &[], 0);
        assert_eq!(result.err(), Some(agent_net_core::HandshakeError::InvalidKey));
    }
    let responder = TestCrypto::<AesGcm>::from_seed(42);
    let mut initiator = SecureConnection::connect(TestCrypto::<AesGcm>::from_seed(41), config.clone(), PROLOGUE, &responder.public(), &[], 0).expect("connect");
    let mut buffer = vec![0; config.max_packet_size];
    let size = initiator.poll_transmit(0, &mut buffer).expect("initiation");
    for key in low_order {
        let mut forged = buffer[..size].to_vec();
        forged[1..33].copy_from_slice(&key);
        remac(&responder.public(), &mut forged);
        let probe = responder.probe();
        let before = probe.dh_operations.get();
        assert_eq!(Incoming::read(&responder, PROLOGUE, &forged).err(), Some(PacketError::Unauthenticated));
        assert!(probe.dh_operations.get() > before, "the low-order key must be caught at the DH, past the mac1 check");
    }
}

type Node = Endpoint<TestCrypto<AesGcm>>;

const LISTENER_SEED: u64 = 70;

fn remac(responder: &[u8; 32], packet: &mut [u8]) {
    let crypto = TestCrypto::<AesGcm>::from_seed(0);
    let key = crypto.hash(&[b"mac1----", responder]);
    let end = packet.len() - 32;
    let mac = crypto.hmac(&key, &[&packet[..end]]);
    packet[end..end + 16].copy_from_slice(&mac[..16]);
}

fn listener_public() -> [u8; 32] {
    TestCrypto::<AesGcm>::from_seed(LISTENER_SEED).public()
}

fn listener(probe: &Rc<Probe>) -> Node {
    listener_with_config(probe, Config::default())
}

fn listener_with_config(probe: &Rc<Probe>, config: Config) -> Node {
    let mut rng = Rng::new(71);
    let mut node = Node::new(move || rng.next_u64() as u32);
    let secret = TestCrypto::<AesGcm>::from_seed(LISTENER_SEED).secret_bytes();
    let probe = probe.clone();
    let mut created = 0;
    node.listen(
        PROLOGUE,
        config,
        &[],
        move || {
            created += 1;
            TestCrypto::from_secret(secret, created).with_probe(probe.clone())
        },
        |_, _| true,
    );
    node
}

fn dialer(seed: u64) -> Node {
    let mut rng = Rng::new(seed);
    Node::new(move || rng.next_u64() as u32)
}

fn spoofed(index: u64) -> SocketAddr {
    SocketAddr::from(([10, (index >> 16) as u8, (index >> 8) as u8, index as u8], 40_000 + (index % 20_000) as u16))
}

fn initiation_to(responder: &[u8; 32], seed: u64) -> Vec<u8> {
    let config = Config::default();
    let mut initiator = SecureConnection::connect(TestCrypto::<AesGcm>::from_seed(seed), config.clone(), PROLOGUE, responder, &[], 0).expect("connect");
    let mut buffer = vec![0; config.max_packet_size];
    let size = initiator.poll_transmit(0, &mut buffer).expect("initiation");
    buffer.truncate(size);
    buffer
}

fn drain(node: &mut Node, now: u64) -> Vec<(Vec<u8>, SocketAddr)> {
    let mut buffer = vec![0; 2048];
    let mut out = Vec::new();
    while let Some((size, to)) = node.poll_transmit(now, &mut buffer) {
        out.push((buffer[..size].to_vec(), to));
    }
    out
}

#[test]
fn initiations_without_our_key_cost_no_dh_and_get_no_reply() {
    let probe = Rc::new(Probe::default());
    let mut node = listener(&probe);
    let stranger = initiation_to(&TestCrypto::<AesGcm>::from_seed(72).public(), 73);
    let mut rng = Rng::new(74);
    for index in 0..5_000 {
        let mut garbage = vec![0x81; stranger.len()];
        for byte in &mut garbage[1..] {
            *byte = rng.next_u64() as u8;
        }
        node.on_datagram(index, spoofed(index), &garbage);
        node.on_datagram(index, spoofed(index), &stranger);
    }
    assert_eq!(probe.dh_operations.get(), 0);
    assert!(drain(&mut node, 5_000).is_empty(), "replied to a stranger");
    assert_eq!(node.stats().bad_mac1, 10_000);
    assert_eq!(node.ids().count(), 0);
}

#[test]
fn a_flood_is_capped_and_a_real_client_still_connects() {
    const FLOOD_US: u64 = 2_500_000;
    const STEP_US: u64 = 50;
    const CLIENT_AT: u64 = 300_000;
    let admission = Admission::default();
    let probe = Rc::new(Probe::default());
    let mut server = listener(&probe);
    let public = listener_public();
    let recorded: Vec<Vec<u8>> = (0..64).map(|seed| initiation_to(&public, 1_000 + seed)).collect();
    let server_addr = SocketAddr::from(([198, 51, 100, 1], 443));
    let client_addr = SocketAddr::from(([192, 0, 2, 1], 5_000));
    let noisy_addr = SocketAddr::from(([192, 0, 2, 2], 6_000));
    let (mut client, mut noisy) = (dialer(75), dialer(76));
    let config = Config::default();

    let (mut flood_in, mut flood_out, mut noisy_started) = (0, 0, 0);
    let (mut client_id, mut client_connected_at) = (None, None);
    let mut now = 0;
    while now < FLOOD_US {
        let index = now / STEP_US;
        let packet = &recorded[(index % 64) as usize];
        server.on_datagram(now, spoofed(index), packet);
        flood_in += packet.len();
        if now == CLIENT_AT {
            client_id = Some(client.connect(now, TestCrypto::from_seed(77), config.clone(), PROLOGUE, &public, b"", server_addr).expect("connect"));
        }
        if now >= CLIENT_AT && now % 1_000 == 0 && noisy_started < 2_000 {
            noisy.connect(now, TestCrypto::from_seed(5_000 + noisy_started), config.clone(), PROLOGUE, &public, b"", server_addr).expect("connect");
            noisy_started += 1;
        }
        for (packet, to) in drain(&mut server, now) {
            match to {
                to if to == client_addr => client.on_datagram(now, server_addr, &packet),
                to if to == noisy_addr => noisy.on_datagram(now, server_addr, &packet),
                _ => flood_out += packet.len(),
            }
        }
        for (packet, _) in drain(&mut client, now) {
            server.on_datagram(now, client_addr, &packet);
        }
        for (packet, _) in drain(&mut noisy, now) {
            server.on_datagram(now, noisy_addr, &packet);
        }
        for node in [&mut server, &mut client, &mut noisy] {
            node.tick(now);
        }
        let established = client_id.and_then(|id| client.connection(id)).is_some_and(SecureConnection::is_established);
        if established && client_connected_at.is_none() {
            client_connected_at = Some(now);
        }
        now += STEP_US;
    }

    let seconds = FLOOD_US as f64 / 1e6;
    let stats = server.stats();
    let client_stats = client.connection(client_id.expect("client")).expect("client connection").security_stats();
    let noisy_established = noisy.ids().filter(|&id| noisy.connection(id).is_some_and(SecureConnection::is_established)).count() as f64;
    let report = format!(
        "{stats:?}; server DH {}; client cookies {}, connected {:?}us after connect; noisy {noisy_established} of {noisy_started} established; flood in {flood_in} out {flood_out}",
        probe.dh_operations.get(),
        client_stats.cookies_received,
        client_connected_at.map(|at| at - CLIENT_AT)
    );
    eprintln!("{report}");
    let unproven_cap = admission.handshake_burst as f64 + admission.handshakes_per_second as f64 * seconds;
    let address_cap = admission.per_address_burst as f64 + admission.per_address_per_second as f64 * seconds;
    let dh_cap = 4.0 * (unproven_cap + address_cap + 1.0);
    assert!((probe.dh_operations.get() as f64) <= dh_cap, "{} DH > {dh_cap}: {report}", probe.dh_operations.get());
    assert!(noisy_established * 10.0 < noisy_started as f64, "one address got {noisy_established} of {noisy_started} handshakes through: {report}");
    assert!(noisy_established >= admission.per_address_burst as f64, "the proven address was starved: {report}");
    assert!(client_connected_at.is_some_and(|at| at - CLIENT_AT <= 1_000), "client connected at {client_connected_at:?}: {report}");
    assert!(client_stats.cookies_received >= 1, "the server was not busy when the client came: {report}");
    assert!(flood_out * 10 < flood_in, "{report}");
    assert!(stats.throttled_initiations > 0, "{report}");
}

#[test]
fn closing_tells_the_peer_at_once() {
    let mut pair = Pair::new(60, Config::default(), &[]);
    pair.transfer(b"before close", b"reply");
    let settled = pair.run_until(pair.now + 1_000_000, &mut pass, &|pair| pair.in_flight.is_empty() && pair.now > 0);
    assert!(settled);
    pair.initiator.close();
    let mut buffer = vec![0; pair.config.max_packet_size];
    let mut sent = Vec::new();
    while let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
        sent.push(buffer[..size].to_vec());
    }
    assert_eq!(sent.len(), 2, "two close packets");
    assert!(pair.initiator.is_dead() && pair.initiator.next_wake().is_none());
    assert!(!pair.initiator.closed_by_peer());

    let mut forged = sent[0].clone();
    *forged.last_mut().expect("tag") ^= 1;
    assert_eq!(pair.deliver(true, &forged), Err(PacketError::Unauthenticated));
    assert!(!pair.responder().is_dead(), "a forged close stopped the connection");

    assert_eq!(pair.deliver(true, &sent[1]), Ok(()));
    let responder = pair.responder();
    assert!(responder.is_dead() && responder.closed_by_peer());
    assert_eq!(responder.next_wake(), None);
    assert_eq!(pair.deliver(true, &sent[0]), Err(PacketError::Dead));

    let mut early = Pair::new(61, Config::default(), &[]);
    early.initiator.close();
    assert_eq!(early.initiator.poll_transmit(0, &mut buffer), None, "nothing to tell before the handshake");
    assert!(early.initiator.is_dead());
}

#[test]
fn endpoint_close_tells_the_peer() {
    let probe = Rc::new(Probe::default());
    let (mut server, mut client) = (listener(&probe), dialer(62));
    let server_addr = SocketAddr::from(([198, 51, 100, 1], 443));
    let client_addr = SocketAddr::from(([192, 0, 2, 1], 5_000));
    let id = client.connect(0, TestCrypto::from_seed(63), Config::default(), PROLOGUE, &listener_public(), b"", server_addr).expect("connect");
    let established = |client: &Node, server: &Node| {
        client.connection(id).is_some_and(SecureConnection::is_established) && server.ids().any(|id| server.connection(id).is_some_and(SecureConnection::is_established))
    };
    let mut now = 0;
    while !established(&client, &server) && now < 1_000_000 {
        for (packet, _) in drain(&mut client, now) {
            server.on_datagram(now, client_addr, &packet);
        }
        for (packet, _) in drain(&mut server, now) {
            client.on_datagram(now, server_addr, &packet);
        }
        now += 1_000;
    }
    assert!(established(&client, &server));
    let server_id = server.ids().next().expect("server connection");
    assert!(server.close(server_id).is_some());
    let packets = drain(&mut server, now);
    assert_eq!(packets.len(), 2, "two close packets");
    assert!(packets.iter().all(|(_, to)| *to == client_addr));
    client.on_datagram(now, server_addr, &packets[0].0);
    let connection = client.connection(id).expect("client connection");
    assert!(connection.is_dead() && connection.closed_by_peer());
}

struct RoutingPair {
    nodes: [Node; 2],
    handles: [u32; 2],
    addresses: [SocketAddr; 2],
    now: u64,
    wire: Vec<(usize, SocketAddr, SocketAddr, Vec<u8>)>,
}

impl RoutingPair {
    fn new(max_packet_size: usize, settle: bool) -> Self {
        let config = Config { max_packet_size, ..Config::default() };
        let server = listener_with_config(&Rc::new(Probe::default()), config.clone());
        let mut client = dialer(1_007);
        let addresses = [SocketAddr::from(([192, 0, 2, 1], 5_000)), SocketAddr::from(([198, 51, 100, 1], 443))];
        let handle = client.connect(0, TestCrypto::from_seed(1_008), config, PROLOGUE, &listener_public(), &[], addresses[1]).expect("connect");
        let mut pair = Self { nodes: [client, server], handles: [handle, 0], addresses, now: 0, wire: Vec::new() };
        if settle {
            pair.pump(500_000, &mut |_, _| true);
            pair.handles[1] = pair.nodes[1].ids().next().expect("accepted");
            pair.assert_live();
        }
        pair
    }

    fn connection(&self, side: usize) -> &SecureConnection<TestCrypto> {
        self.nodes[side].connection(self.handles[side]).expect("stable handle")
    }

    fn pump(&mut self, duration: u64, pass: &mut impl FnMut(usize, &[u8]) -> bool) {
        let until = self.now + duration;
        while self.now < until {
            self.now += 1_000;
            for side in 0..2 {
                self.nodes[side].tick(self.now);
                for (packet, to) in drain(&mut self.nodes[side], self.now) {
                    let from = self.addresses[side];
                    self.wire.push((side, from, to, packet.clone()));
                    if to == self.addresses[1 - side] && pass(side, &packet) {
                        self.nodes[1 - side].on_datagram(self.now, from, &packet);
                    }
                }
            }
        }
    }

    fn assert_live(&self) {
        for side in 0..2 {
            assert!(self.connection(side).is_established(), "side {side}");
            assert_eq!(self.connection(side).local_connection_ids().count(), 8, "side {side}");
        }
    }

    fn exchange(&mut self, data: &[u8]) {
        for side in 0..2 {
            assert_eq!(self.nodes[side].connection_mut(self.handles[side]).expect("connection").send(self.now, data), data.len());
        }
        self.pump(200_000, &mut |_, _| true);
        for side in 0..2 {
            let mut received = vec![0; data.len() + 1];
            let size = self.nodes[side].connection_mut(self.handles[side]).expect("connection").recv(self.now, &mut received);
            assert_eq!(&received[..size], data, "side {side}");
        }
    }
}

fn wire_ids(wire: &[(usize, SocketAddr, SocketAddr, Vec<u8>)], side: usize) -> BTreeSet<u32> {
    wire.iter().filter(|(sender, _, _, packet)| *sender == side && packet[0] & 0xE0 == 0xA0).filter_map(|(_, _, _, packet)| destination_id(packet)).collect()
}

#[test]
fn connection_ids_rotate_and_retired_routes_disappear() {
    for mtu in [135, 1_200] {
        for same_host in [false, true] {
            for noticed in [false, true] {
                let mut pair = RoutingPair::new(mtu, true);
                pair.exchange(b"before moving");
                let old = [wire_ids(&pair.wire, 0), wire_ids(&pair.wire, 1)];
                let delayed = pair.wire.iter().rev().find(|(side, _, _, packet)| *side == 0 && packet[0] & 0xE0 == 0xA0).expect("old transport packet").3.clone();
                pair.wire.clear();
                pair.addresses[0] = if same_host { SocketAddr::from(([192, 0, 2, 1], 6_000)) } else { SocketAddr::from(([203, 0, 113, 1], 6_000)) };
                if noticed {
                    pair.nodes[0].on_local_address_change(pair.now);
                } else {
                    pair.nodes[0].connection_mut(pair.handles[0]).expect("connection").ping();
                }
                pair.pump(500_000, &mut |_, _| true);
                let to_new = pair.wire.iter().filter(|(side, _, to, _)| *side == 1 && *to == pair.addresses[0]).cloned().collect::<Vec<_>>();
                assert!(wire_ids(&to_new, 1).is_disjoint(&old[1]), "first validation packet reused an id: mtu {mtu}, noticed {noticed}");
                if noticed {
                    assert!(wire_ids(&pair.wire, 0).is_disjoint(&old[0]), "local change reused an id");
                }
                pair.wire.clear();
                pair.exchange(b"intact after moving");
                pair.assert_live();
                for (side, ids) in old.iter().enumerate() {
                    assert!(wire_ids(&pair.wire, side).is_disjoint(ids), "side {side} kept the old id after validation");
                    assert!(pair.connection(side).security_stats().connection_ids_retired > 0);
                }
                let unknown = pair.nodes[1].stats().unknown_destination;
                pair.nodes[1].on_datagram(pair.now, pair.addresses[0], &delayed);
                assert_eq!(pair.nodes[1].stats().unknown_destination, unknown + 1, "retired id was still routed");

                pair.nodes[0].connection_mut(pair.handles[0]).expect("connection").ping();
                let (original, _) = drain(&mut pair.nodes[0], pair.now).pop().expect("ping");
                let another = pair.connection(1).local_connection_ids().find(|id| Some(*id) != destination_id(&original)).expect("spare");
                let mut tampered = original.clone();
                tampered[3..7].copy_from_slice(&another.to_be_bytes());
                let unauthenticated = pair.connection(1).security_stats().unauthenticated_packets;
                let path = pair.nodes[1].peer_addr(pair.handles[1]);
                pair.nodes[1].on_datagram(pair.now, pair.addresses[0], &tampered);
                assert_eq!(pair.connection(1).security_stats().unauthenticated_packets, unauthenticated + 1);
                assert_eq!(pair.nodes[1].peer_addr(pair.handles[1]), path);
                pair.nodes[1].on_datagram(pair.now, pair.addresses[0], &original);
                pair.exchange(b"still intact after tampering");

                let live_ids = pair.connection(1).local_connection_ids().collect::<Vec<_>>();
                assert!(pair.nodes[1].close(pair.handles[1]).is_some());
                let unknown = pair.nodes[1].stats().unknown_destination;
                for id in &live_ids {
                    tampered[3..7].copy_from_slice(&id.to_be_bytes());
                    pair.nodes[1].on_datagram(pair.now, pair.addresses[0], &tampered);
                }
                assert_eq!(pair.nodes[1].stats().unknown_destination, unknown + live_ids.len() as u64, "close left aliases behind");
                pair.pump(5_000, &mut |_, _| true);
                assert!(pair.connection(0).closed_by_peer(), "close must use the current destination id");
            }
        }
    }
}

#[test]
fn connection_id_loss_reordering_and_exhaustion_do_not_stop_data() {
    let mut pair = RoutingPair::new(135, false);
    let mut delayed = Vec::new();
    pair.pump(800_000, &mut |side, packet| {
        if packet.len() == 98 || packet.len() == 32 {
            delayed.push((side, packet.to_vec()));
            false
        } else {
            true
        }
    });
    pair.handles[1] = pair.nodes[1].ids().next().expect("accepted");
    pair.assert_live();
    assert!(pair.connection(0).security_stats().connection_id_retransmissions >= 2, "lost offers were not retried");
    pair.nodes[0].on_local_address_change(pair.now);
    assert!(pair.connection(0).security_stats().connection_id_exhaustions > 0, "missing spares were not counted");
    let data = b"data proceeds while the offer is missing";
    for side in 0..2 {
        pair.nodes[side].connection_mut(pair.handles[side]).expect("connection").send(pair.now, data);
    }
    pair.pump(200_000, &mut |_, packet| packet.len() != 98 && packet.len() != 32);
    for side in 0..2 {
        let mut buffer = [0; 100];
        let size = pair.nodes[side].connection_mut(pair.handles[side]).expect("connection").recv(pair.now, &mut buffer);
        assert_eq!(&buffer[..size], data);
    }
    let retransmissions = pair.connection(0).security_stats().connection_id_retransmissions;
    pair.pump(600_000, &mut |side, packet| {
        if packet.len() == 32 {
            delayed.push((side, packet.to_vec()));
            false
        } else {
            true
        }
    });
    assert!(pair.connection(0).security_stats().connection_id_retransmissions > retransmissions, "lost acknowledgement stopped retries");
    pair.pump(300_000, &mut |_, _| true);
    pair.assert_live();

    let before = wire_ids(&pair.wire, 0);
    pair.wire.clear();
    for index in 0..8 {
        pair.addresses[0] = SocketAddr::from(([203, 0, 113, index + 1], 6_000));
        pair.nodes[0].on_local_address_change(pair.now);
    }
    pair.exchange(b"data proceeds after exhausting the pool");
    pair.pump(500_000, &mut |_, _| true);
    pair.assert_live();
    assert!(pair.connection(0).security_stats().connection_id_exhaustions >= 2);
    assert!(pair.connection(1).security_stats().connection_ids_retired >= 7, "retired ids were not replaced");
    let ids_before = pair.connection(1).local_connection_ids().collect::<Vec<_>>();
    for (side, packet) in delayed.into_iter().rev() {
        pair.nodes[1 - side].on_datagram(pair.now, pair.addresses[side], &packet);
    }
    assert_eq!(pair.connection(1).local_connection_ids().collect::<Vec<_>>(), ids_before);
    pair.wire.clear();
    pair.addresses[0] = SocketAddr::from(([203, 0, 113, 20], 7_000));
    pair.nodes[0].on_local_address_change(pair.now);
    pair.exchange(b"fresh pool works after delayed old controls");
    assert!(wire_ids(&pair.wire, 0).is_disjoint(&before), "stale snapshot restored an old destination");
    pair.assert_live();
}

#[test]
fn connection_id_aliases_remain_unique_among_many_connections() {
    let mut pair = RoutingPair::new(1_200, true);
    let mut serial = 0u32;
    pair.nodes[0] = Node::new(move || { serial += 1; serial / 2 });
    let mut handles = Vec::new();
    for index in 0..64 {
        handles.push(pair.nodes[0].connect(pair.now, TestCrypto::from_seed(2_000 + index), Config::default(), PROLOGUE, &listener_public(), &[], pair.addresses[1]).expect("connect"));
    }
    pair.pump(500_000, &mut |_, _| true);
    let mut all = BTreeSet::new();
    for &handle in &handles {
        let connection = pair.nodes[0].connection_mut(handle).expect("handle");
        assert!(connection.is_established());
        assert_eq!(connection.local_connection_ids().count(), 8);
        for id in connection.local_connection_ids() {
            assert!(all.insert(id), "two connections share id {id}");
        }
        connection.send(pair.now, &handle.to_be_bytes());
    }
    assert_eq!(all.len(), handles.len() * 8);
    pair.pump(100_000, &mut |_, _| true);
    let mut received = BTreeSet::new();
    for handle in pair.nodes[1].ids().collect::<Vec<_>>() {
        let mut bytes = [0; 8];
        let size = pair.nodes[1].connection_mut(handle).expect("server connection").recv(pair.now, &mut bytes);
        if size != 0 {
            assert_eq!(size, 4);
            received.insert(u32::from_be_bytes(bytes[..4].try_into().expect("four bytes")));
        }
    }
    assert_eq!(received, handles.into_iter().collect());
}

#[test]
fn connection_id_snapshots_do_not_roll_back_when_reordered() {
    let mut pair = Pair::new(1_009, Config::default(), &[]);
    pair.transfer(b"ready", b"ready");
    let mut buffer = vec![0; pair.config.max_packet_size];
    assert!(pair.initiator.add_connection_id(10_001));
    let first = pair.initiator.poll_transmit(pair.now, &mut buffer).expect("first snapshot");
    let first = buffer[..first].to_vec();
    assert!(pair.initiator.add_connection_id(10_002));
    let second = pair.initiator.poll_transmit(pair.now, &mut buffer).expect("newer snapshot");
    let second = buffer[..second].to_vec();
    assert_eq!(pair.deliver(true, &second), Ok(()));
    assert_eq!(pair.deliver(true, &first), Ok(()), "fresh old-generation packet is handled, not a replay");
    let responder = pair.responder.as_mut().expect("responder");
    for expected in [10_001, 10_002] {
        responder.on_local_address_change(pair.now);
        let size = responder.poll_transmit(pair.now, &mut buffer).expect("rotated packet");
        assert_eq!(destination_id(&buffer[..size]), Some(expected), "old snapshot discarded the newer spare");
    }
    assert_eq!(responder.security_stats().connection_id_exhaustions, 0);
}

#[test]
fn connection_id_shared_fallback_keeps_the_active_id() {
    let mut pair = Pair::new(1_010, Config::default(), &[]);
    pair.transfer(b"ready", b"ready");
    let mut buffer = vec![0; pair.config.max_packet_size];
    let now = pair.now;
    let responder = pair.responder.as_mut().expect("responder");
    assert!(responder.probe_path(now, 7));
    let (_, path) = responder.poll_transmit_via(now, &mut buffer).expect("validation");
    assert_eq!(path, 7);
    pair.now += 15 * pair.config.initial_rto_us + 1;
    responder.tick(pair.now);
    assert_eq!(responder.validating().count(), 0);
    responder.send(pair.now, b"active route survives");
    while let Some((size, path)) = pair.responder.as_mut().expect("responder").poll_transmit_via(pair.now, &mut buffer) {
        assert_eq!(path, 0);
        assert_eq!(pair.deliver(false, &buffer[..size]), Ok(()), "a live id was erroneously retired");
    }
    let mut received = [0; 100];
    let size = pair.initiator.recv(pair.now, &mut received);
    assert_eq!(&received[..size], b"active route survives");
}

#[test]
fn connection_ids_change_when_both_peers_move_in_quick_succession() {
    let mut pair = RoutingPair::new(1_200, true);
    pair.addresses[1] = SocketAddr::from(([198, 51, 100, 2], 444));
    pair.nodes[1].on_local_address_change(pair.now);
    pair.pump(200_000, &mut |_, _| true);
    assert_eq!(pair.connection(0).security_stats().migrations, 1);
    pair.wire.clear();
    pair.exchange(b"after the first move");
    let old = wire_ids(&pair.wire, 0);
    pair.addresses[0] = SocketAddr::from(([203, 0, 113, 2], 6_000));
    pair.nodes[0].connection_mut(pair.handles[0]).expect("connection").ping();
    pair.pump(200_000, &mut |_, _| true);
    pair.wire.clear();
    pair.exchange(b"after both peers moved");
    assert!(wire_ids(&pair.wire, 0).is_disjoint(&old), "recent path switch suppressed the unannounced local change");
    pair.assert_live();
}

#[test]
fn connection_ids_change_again_when_the_first_validation_was_lost() {
    let mut pair = RoutingPair::new(1_200, true);
    pair.addresses[0] = SocketAddr::from(([203, 0, 113, 3], 6_000));
    pair.nodes[0].on_local_address_change(pair.now);
    pair.wire.clear();
    pair.pump(20_000, &mut |side, _| side == 0);
    let old = wire_ids(&pair.wire, 0);
    pair.addresses[0] = SocketAddr::from(([203, 0, 113, 4], 6_001));
    pair.nodes[0].connection_mut(pair.handles[0]).expect("connection").ping();
    pair.pump(200_000, &mut |_, _| true);
    pair.wire.clear();
    pair.exchange(b"second local move survived");
    assert!(wire_ids(&pair.wire, 0).is_disjoint(&old), "the stale system notification suppressed a later unannounced move");
    pair.assert_live();
}

#[test]
fn standby_measure_response_survives_faster_active_path() {
    let mut pair = RoutingPair::new(1_200, true);
    let standby = [SocketAddr::from(([203, 0, 113, 10], 3478)), SocketAddr::from(([203, 0, 113, 11], 3478))];
    let direct_delay_us = 1_000;
    let standby_delay_us = 20_000;

    let busy_payload = vec![0x5Au8; 16_384];
    for side in 0..2 {
        assert_eq!(pair.nodes[side].connection_mut(pair.handles[side]).expect("connection").send(pair.now, &busy_payload), busy_payload.len());
    }
    let retired_before = pair.connection(0).security_stats().connection_ids_retired;
    assert!(pair.nodes[0].measure(pair.now, pair.handles[0], standby[1]));

    let mut in_flight: Vec<(u64, usize, SocketAddr, Vec<u8>)> = Vec::new();
    let mut measured: Option<(SocketAddr, u64)> = None;
    let mut received = [Vec::new(), Vec::new()];
    let step = |pair: &mut RoutingPair,
                in_flight: &mut Vec<(u64, usize, SocketAddr, Vec<u8>)>,
                measured: &mut Option<(SocketAddr, u64)>,
                received: &mut [Vec<u8>; 2],
                duration_us: u64| {
        let until = pair.now + duration_us;
        while pair.now < until {
            pair.now += 1_000;
            let mut due = Vec::new();
            in_flight.retain(|item| {
                if item.0 <= pair.now {
                    due.push(item.clone());
                    false
                } else {
                    true
                }
            });
            for (_, to_side, from, packet) in due {
                pair.nodes[to_side].on_datagram(pair.now, from, &packet);
            }
            for side in 0..2 {
                pair.nodes[side].tick(pair.now);
                for (packet, to) in drain(&mut pair.nodes[side], pair.now) {
                    let (from, delay) = if to == pair.addresses[1 - side] {
                        (pair.addresses[side], direct_delay_us)
                    } else if to == standby[1 - side] {
                        (standby[side], standby_delay_us)
                    } else {
                        continue;
                    };
                    in_flight.push((pair.now + delay, 1 - side, from, packet));
                }
                let mut buf = [0u8; 4096];
                loop {
                    let n = pair.nodes[side].connection_mut(pair.handles[side]).expect("connection").recv(pair.now, &mut buf);
                    if n == 0 {
                        break;
                    }
                    received[side].extend_from_slice(&buf[..n]);
                }
            }
            if measured.is_none() {
                *measured = pair.nodes[0].poll_probe_rtt(pair.handles[0]);
            }
        }
    };

    step(&mut pair, &mut in_flight, &mut measured, &mut received, 1_000_000);
    let (addr, rtt_us) = measured.expect("standby measure response must not be dropped by premature id retirement");
    assert_eq!(addr, standby[1]);
    assert!((35_000..=55_000).contains(&rtt_us), "unexpected standby rtt_us={rtt_us}");
    assert_eq!(pair.nodes[0].stats().unknown_destination, 0, "response destination id was retired while still in flight");
    assert_eq!(pair.nodes[0].peer_addr(pair.handles[0]), Some(pair.addresses[1]));
    assert_eq!(pair.nodes[1].peer_addr(pair.handles[1]), Some(pair.addresses[0]));
    assert_eq!(received[0], busy_payload);
    assert_eq!(received[1], busy_payload);

    step(&mut pair, &mut in_flight, &mut measured, &mut received, 3_500_000);
    assert!(
        pair.connection(0).security_stats().connection_ids_retired > retired_before,
        "temporary standby response connection id should retire after the hold window"
    );
    pair.assert_live();
    for side in 0..2 {
        assert!(!pair.nodes[side].next_wake().is_some_and(|at| at <= pair.now), "spurious wake on side {side}");
    }
}

#[test]
fn fallback_upgrades_in_progress_standby_measure_and_switches_after_two_silent_rtos() {
    let mut pair = Pair::new(901, Config::default(), b"client hello");
    pair.run_until(
        2_000_000,
        &mut |_, packet| Some(packet.to_vec()),
        &|p| p.initiator.is_established() && p.responder.as_ref().is_some_and(SecureConnection::is_established),
    );
    assert!(pair.initiator.is_established());
    let responder = pair.responder.as_mut().expect("responder");
    assert!(responder.is_established());

    let direct_path = 0u64;
    let relay_path = 1u64;
    let new_direct_path = 2u64;
    pair.initiator.set_path_cost(direct_path, 0);
    pair.initiator.set_path_cost(relay_path, 1);
    pair.initiator.set_path_cost(new_direct_path, 0);
    responder.set_path_cost(direct_path, 0);
    responder.set_path_cost(relay_path, 1);
    responder.set_path_cost(new_direct_path, 0);

    assert!(pair.initiator.probe_path(pair.now, relay_path));
    let mut buffer = vec![0u8; pair.config.max_packet_size];
    let step_via = |pair: &mut Pair, buffer: &mut [u8], drop_path: Option<u64>, duration_us: u64| {
        let until = pair.now + duration_us;
        while pair.now < until {
            pair.now += 5_000;
            pair.initiator.tick(pair.now);
            if let Some(resp) = pair.responder.as_mut() {
                resp.tick(pair.now);
            }
            while let Some((size, path)) = pair.initiator.poll_transmit_via(pair.now, buffer) {
                if drop_path != Some(path) {
                    let _ = pair.responder.as_mut().expect("responder").on_packet_via(pair.now, path, &buffer[..size]);
                }
            }
            while let Some((size, path)) = pair.responder.as_mut().expect("responder").poll_transmit_via(pair.now, buffer) {
                if drop_path != Some(path) {
                    let _ = pair.initiator.on_packet_via(pair.now, path, &buffer[..size]);
                }
            }
        }
    };

    step_via(&mut pair, &mut buffer, None, 200_000);
    assert_eq!(pair.initiator.path(), direct_path);

    assert!(pair.initiator.measure_path(pair.now, relay_path));
    pair.initiator.send(pair.now, b"blackhole over direct while relay measure active");
    step_via(&mut pair, &mut buffer, Some(direct_path), 100_000);
    assert_eq!(pair.initiator.path(), direct_path);

    step_via(&mut pair, &mut buffer, Some(direct_path), 2_500_000);
    assert_eq!(pair.initiator.path(), relay_path, "fallback must upgrade passive measure_path relay candidate");
    assert!(pair.initiator.security_stats().fallback_probes >= 1);

    let mut received = [0u8; 128];
    let n = pair.responder.as_mut().expect("responder").recv(pair.now, &mut received);
    assert_eq!(&received[..n], b"blackhole over direct while relay measure active");

    assert!(pair.initiator.probe_path(pair.now, new_direct_path));
    step_via(&mut pair, &mut buffer, None, 100_000);
    assert_eq!(pair.initiator.path(), new_direct_path);

    let fallbacks_before = pair.initiator.security_stats().fallback_probes;
    pair.initiator.send(pair.now, b"immediately silent direct path");
    let mut switched_with_two_rtos = false;
    let start = pair.now;
    while pair.now < start + 2_000_000 {
        pair.now += 5_000;
        pair.initiator.tick(pair.now);
        pair.responder.as_mut().expect("responder").tick(pair.now);
        while let Some((size, path)) = pair.initiator.poll_transmit_via(pair.now, &mut buffer) {
            if path != new_direct_path {
                let _ = pair.responder.as_mut().expect("responder").on_packet_via(pair.now, path, &buffer[..size]);
            }
        }
        while let Some((size, path)) = pair.responder.as_mut().expect("responder").poll_transmit_via(pair.now, &mut buffer) {
            if path != new_direct_path {
                let _ = pair.initiator.on_packet_via(pair.now, path, &buffer[..size]);
            }
        }
        if pair.initiator.security_stats().fallback_probes > fallbacks_before {
            switched_with_two_rtos = true;
            break;
        }
    }
    assert!(switched_with_two_rtos, "silent post-switch direct path must trigger fallback within 2 RTOs");
    step_via(&mut pair, &mut buffer, Some(new_direct_path), 200_000);
    assert_eq!(pair.initiator.path(), relay_path);
    let n2 = pair.responder.as_mut().expect("responder").recv(pair.now, &mut received);
    assert_eq!(&received[..n2], b"immediately silent direct path");
}

#[test]
fn overlay_mtu_cap_defers_while_oversized_inflight_and_path_reset_preserves_data() {
    let mut pair = Pair::new(902, Config { max_packet_size: 1400, send_packet_size: 1326, ..Config::default() }, b"client hello");
    pair.run_until(
        2_000_000,
        &mut |_, packet| Some(packet.to_vec()),
        &|p| p.initiator.is_established() && p.responder.as_ref().is_some_and(SecureConnection::is_established),
    );
    assert!(pair.initiator.is_established());
    assert!(pair.responder.as_ref().expect("responder").is_established());
    let mut buffer = [0u8; 2048];
    assert_eq!(pair.initiator.active_send_packet_size(), 1326);

    let first_payload: Vec<u8> = (0..4 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
    let mut queued = pair.initiator.send(pair.now, &first_payload);
    assert!(queued > 0 && queued < first_payload.len());

    let mut held_packets = Vec::new();
    for _ in 0..4 {
        if let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
            held_packets.push(buffer[..size].to_vec());
        }
    }
    assert!(held_packets.iter().any(|p| p.len() > 1100));

    assert!(!pair.initiator.try_set_send_packet_size(1100));
    assert_eq!(pair.initiator.active_send_packet_size(), 1326);

    pair.now += 3_000_000;
    assert!(pair.initiator.send_progress(pair.now).stalled_us >= 2_500_000);
    pair.initiator.on_overlay_path_change(pair.now);
    assert_eq!(pair.initiator.stats().srtt_us, 0);
    assert_eq!(pair.initiator.send_progress(pair.now).stalled_us, 0);

    let mut received = Vec::new();
    let mut recv_buf = [0u8; 4096];
    for packet in &held_packets {
        let _ = pair.responder.as_mut().expect("responder").on_packet(pair.now, packet);
    }
    let mut drained = false;
    let mut oversized_after_switch = 0usize;
    for _ in 0..2_000 {
        pair.now += 5_000;
        pair.initiator.tick(pair.now);
        pair.responder.as_mut().expect("responder").tick(pair.now);
        while let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
            if size > 1100 {
                oversized_after_switch += 1;
            }
            let _ = pair.responder.as_mut().expect("responder").on_packet(pair.now, &buffer[..size]);
        }
        while let Some(size) = pair.responder.as_mut().expect("responder").poll_transmit(pair.now, &mut buffer) {
            let _ = pair.initiator.on_packet(pair.now, &buffer[..size]);
        }
        if queued < first_payload.len() {
            queued += pair.initiator.send(pair.now, &first_payload[queued..]);
        }
        loop {
            let n = pair.responder.as_mut().expect("responder").recv(pair.now, &mut recv_buf);
            if n == 0 { break; }
            received.extend_from_slice(&recv_buf[..n]);
        }
        if pair.initiator.try_set_send_packet_size(1100) && queued == first_payload.len()
            && received.len() == first_payload.len() && !pair.initiator.connection().has_unacked_data()
        {
            drained = true;
            break;
        }
    }
    assert!(drained);
    assert!(oversized_after_switch <= held_packets.len() * 4,
        "only bounded retransmits of already queued relay packets may exceed the RTC cap, got {oversized_after_switch}");
    assert_eq!(received, first_payload);
    assert_eq!(pair.initiator.active_send_packet_size(), 1100);

    let second_payload: Vec<u8> = (0..24_000).map(|i| ((i * 7 + 3) % 251) as u8).collect();
    assert_eq!(pair.initiator.send(pair.now, &second_payload), second_payload.len());
    let mut second_received = Vec::new();
    let mut max_packet = 0usize;
    for _ in 0..400 {
        pair.now += 5_000;
        pair.initiator.tick(pair.now);
        pair.responder.as_mut().expect("responder").tick(pair.now);
        while let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
            max_packet = max_packet.max(size);
            let _ = pair.responder.as_mut().expect("responder").on_packet(pair.now, &buffer[..size]);
        }
        while let Some(size) = pair.responder.as_mut().expect("responder").poll_transmit(pair.now, &mut buffer) {
            let _ = pair.initiator.on_packet(pair.now, &buffer[..size]);
        }
        loop {
            let n = pair.responder.as_mut().expect("responder").recv(pair.now, &mut recv_buf);
            if n == 0 { break; }
            second_received.extend_from_slice(&recv_buf[..n]);
        }
        if second_received.len() == second_payload.len() {
            break;
        }
    }
    assert_eq!(second_received, second_payload);
    assert!(max_packet > 0 && max_packet <= 1100, "max packet during overlay cap was {max_packet}");
    assert!(pair.initiator.try_set_send_packet_size(1326));
    assert_eq!(pair.initiator.active_send_packet_size(), 1326);
}

#[test]
fn deferred_overlay_mtu_shrink_caps_new_multi_stream_packets() {
    let mut pair = Pair::new(905, Config { max_packet_size: 1400, send_packet_size: 1326, ..Config::default() }, b"client hello");
    pair.run_until(
        2_000_000,
        &mut |_, packet| Some(packet.to_vec()),
        &|p| p.initiator.is_established() && p.responder.as_ref().is_some_and(SecureConnection::is_established),
    );
    let mut buffer = [0u8; 2048];
    assert_eq!(pair.initiator.active_send_packet_size(), 1326);

    let legacy_payload = vec![9u8; 4096];
    assert_eq!(pair.initiator.send(pair.now, &legacy_payload), legacy_payload.len());
    let old_packet_size = pair.initiator.poll_transmit(pair.now, &mut buffer).expect("pre-cap packet");
    assert!(old_packet_size > 1100);
    assert!(!pair.initiator.try_set_send_packet_size(1100));

    let first = pair.initiator.open_stream(agent_net_core::Priority::Normal).expect("first fresh stream");
    let second = pair.initiator.open_stream(agent_net_core::Priority::Normal).expect("second fresh stream");
    let fresh_data = vec![4u8; 600];
    assert_eq!(pair.initiator.send_stream(pair.now, first, &fresh_data), fresh_data.len());
    assert_eq!(pair.initiator.send_stream(pair.now, second, &fresh_data), fresh_data.len());

    let mut packets = 0;
    while let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
        packets += 1;
        assert!(size <= 1100, "fresh packet exceeded deferred RTC cap: {size}");
    }
    assert!(packets > 0, "fresh streams should still make progress during deferred shrink");

    pair.now += 3_000_000;
    pair.initiator.tick(pair.now);
    let legacy_retransmit_size = pair.initiator.poll_transmit(pair.now, &mut buffer).expect("legacy segment retransmission");
    assert!(legacy_retransmit_size > 1100, "the legacy segment must remain recoverable over the relay");
}

#[test]
fn deferred_mtu_shrink_does_not_let_unencodable_parity_block_legacy_retransmission() {
    let mut pair = Pair::new(906, Config { max_packet_size: 1400, send_packet_size: 1326, recovery_policy: agent_net_core::RecoveryPolicy::Fast, ..Config::default() }, b"client hello");
    pair.run_until(
        2_000_000,
        &mut |_, packet| Some(packet.to_vec()),
        &|p| p.initiator.is_established() && p.responder.as_ref().is_some_and(SecureConnection::is_established),
    );
    let mut buffer = [0u8; 2048];
    let legacy_payload = vec![9u8; 4096];
    assert_eq!(pair.initiator.send(pair.now, &legacy_payload), legacy_payload.len());
    let old_packet_size = pair.initiator.poll_transmit(pair.now, &mut buffer).expect("pre-cap packet");
    assert!(old_packet_size > 1100);
    assert!(!pair.initiator.try_set_send_packet_size(1100));

    let fresh_stream = pair.initiator.open_stream(agent_net_core::Priority::Normal).expect("fresh stream");
    let fresh_data = vec![4u8; 2_048];
    assert_eq!(pair.initiator.send_stream(pair.now, fresh_stream, &fresh_data), fresh_data.len());
    let fresh_packet_size = pair.initiator.poll_transmit(pair.now, &mut buffer).expect("capped new packet");
    assert!(fresh_packet_size <= 1100);
    while let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
        assert!(size <= 1100);
    }
    for _ in 0..100 {
        assert!(pair.initiator.poll_transmit(pair.now, &mut buffer).is_none());
        assert!(!pair.initiator.next_wake().is_some_and(|at| at <= pair.now), "unencodable parity must not create a due wake loop");
    }

    let mut retransmit_size = None;
    for _ in 0..2_000 {
        pair.now += 10_000;
        pair.initiator.tick(pair.now);
        if let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer)
            && size > 1100
        {
            retransmit_size = Some(size);
            break;
        }
        if pair.initiator.is_dead() { break; }
    }
    assert!(retransmit_size.is_some(), "legacy segment must remain recoverable despite pending unencodable parity: stats={:?} dead={}", pair.initiator.stats(), pair.initiator.is_dead());
}

#[test]
fn fast_recovery_recomputes_parity_readiness_during_packet_assembly() {
    let mut pair = Pair::new(907, Config { recovery_policy: agent_net_core::RecoveryPolicy::Fast, ..Config::default() }, b"client hello");
    pair.run_until(
        2_000_000,
        &mut |_, packet| Some(packet.to_vec()),
        &|p| p.initiator.is_established() && p.responder.as_ref().is_some_and(SecureConnection::is_established),
    );
    let streams = (0..16)
        .map(|index| {
            let stream = pair.initiator.open_stream(agent_net_core::Priority::Normal).expect("stream");
            let byte = index as u8;
            assert_eq!(pair.initiator.send_stream(pair.now, stream, &[byte]), 1);
            (stream, byte)
        })
        .collect::<Vec<_>>();
    let mut dropped_first_data_packet = false;
    let _ = pair.run_until(
        pair.now + 100_000,
        &mut |to_responder, packet| {
            if to_responder && !dropped_first_data_packet {
                dropped_first_data_packet = true;
                None
            } else {
                Some(packet.to_vec())
            }
        },
        &|_| false,
    );
    assert!(dropped_first_data_packet);
    let responder = pair.responder.as_mut().expect("responder");
    let mut byte = [0u8; 1];
    for (stream, expected) in streams {
        assert_eq!(responder.recv_stream(pair.now, stream, &mut byte), 1);
        assert_eq!(byte[0], expected);
    }
    assert!(pair.initiator.stats().parity_packets > 0);
    assert_eq!(pair.initiator.stats().retransmitted_segments, 0);
}

#[test]
fn fast_recovery_parity_is_last_in_a_packet_with_mixed_segment_sizes() {
    let mut pair = Pair::new(908, Config { recovery_policy: agent_net_core::RecoveryPolicy::Fast, ..Config::default() }, b"client hello");
    pair.run_until(
        2_000_000,
        &mut |_, packet| Some(packet.to_vec()),
        &|p| p.initiator.is_established() && p.responder.as_ref().is_some_and(SecureConnection::is_established),
    );
    let mut streams = Vec::new();
    for index in 0..4 {
        let stream = pair.initiator.open_stream(agent_net_core::Priority::Normal).expect("small stream");
        let bytes = vec![index as u8; 1];
        assert_eq!(pair.initiator.send_stream(pair.now, stream, &bytes), bytes.len());
        streams.push((stream, bytes));
    }
    for index in 0..4 {
        let stream = pair.initiator.open_stream(agent_net_core::Priority::Normal).expect("large stream");
        let bytes = vec![0x80 + index as u8; 500];
        assert_eq!(pair.initiator.send_stream(pair.now, stream, &bytes), bytes.len());
        streams.push((stream, bytes));
    }
    let mut sent_to_responder = 0;
    let _ = pair.run_until(
        pair.now + 500_000,
        &mut |to_responder, packet| {
            if to_responder {
                sent_to_responder += 1;
                if matches!(sent_to_responder, 1 | 2 | 4) { return None; }
            }
            Some(packet.to_vec())
        },
        &|_| false,
    );
    assert!(pair.initiator.stats().parity_packets > 0);
    let responder = pair.responder.as_mut().expect("responder");
    for (stream, expected) in streams {
        let mut actual = vec![0; expected.len()];
        assert_eq!(responder.recv_stream(pair.now, stream, &mut actual), expected.len());
        assert_eq!(actual, expected, "recovered bytes for stream {stream}");
    }
}

#[test]
fn flow_control_blocked_stream_does_not_report_transport_stall() {
    let mut pair = Pair::new(903, Config::default(), b"client hello");
    pair.run_until(
        2_000_000,
        &mut |_, packet| Some(packet.to_vec()),
        &|p| p.initiator.is_established() && p.responder.as_ref().is_some_and(SecureConnection::is_established),
    );
    assert!(pair.initiator.is_established());
    assert!(pair.responder.as_ref().expect("responder").is_established());

    let payload = vec![7u8; 1024 * 1024];
    assert!(pair.initiator.send(pair.now, &payload) > 0);
    let mut buffer = [0u8; 2048];
    for _ in 0..600 {
        pair.now += 10_000;
        pair.initiator.tick(pair.now);
        pair.responder.as_mut().expect("responder").tick(pair.now);
        while let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
            let _ = pair.responder.as_mut().expect("responder").on_packet(pair.now, &buffer[..size]);
        }
        while let Some(size) = pair.responder.as_mut().expect("responder").poll_transmit(pair.now, &mut buffer) {
            let _ = pair.initiator.on_packet(pair.now, &buffer[..size]);
        }
    }
    let progress = pair.initiator.send_progress(pair.now + 3_000_000);
    assert!(progress.queued.iter().sum::<usize>() > 0);
    assert_eq!(progress.stalled_us, 0);
}

#[test]
fn cancelling_a_deferred_mtu_shrink_restores_segment_size() {
    let mut pair = Pair::new(904, Config { max_packet_size: 1400, send_packet_size: 1326, ..Config::default() }, b"client hello");
    pair.run_until(
        2_000_000,
        &mut |_, packet| Some(packet.to_vec()),
        &|p| p.initiator.is_established() && p.responder.as_ref().is_some_and(SecureConnection::is_established),
    );
    let payload: Vec<u8> = (0..48_000).map(|i| (i % 251) as u8).collect();
    assert_eq!(pair.initiator.send(pair.now, &payload), payload.len());
    let mut buffer = [0u8; 2048];
    let mut held = Vec::new();
    for _ in 0..4 {
        if let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
            held.push(buffer[..size].to_vec());
        }
    }
    assert!(held.iter().any(|packet| packet.len() > 1100));
    assert!(!pair.initiator.try_set_send_packet_size(1100));
    assert!(pair.initiator.try_set_send_packet_size(1326));

    let mut received = Vec::new();
    let mut recv_buf = [0u8; 4096];
    for packet in held {
        let _ = pair.responder.as_mut().expect("responder").on_packet(pair.now, &packet);
    }
    for _ in 0..400 {
        pair.now += 5_000;
        pair.initiator.tick(pair.now);
        pair.responder.as_mut().expect("responder").tick(pair.now);
        while let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
            let _ = pair.responder.as_mut().expect("responder").on_packet(pair.now, &buffer[..size]);
        }
        while let Some(size) = pair.responder.as_mut().expect("responder").poll_transmit(pair.now, &mut buffer) {
            let _ = pair.initiator.on_packet(pair.now, &buffer[..size]);
        }
        loop {
            let n = pair.responder.as_mut().expect("responder").recv(pair.now, &mut recv_buf);
            if n == 0 { break; }
            received.extend_from_slice(&recv_buf[..n]);
        }
        if received.len() == payload.len() { break; }
    }
    assert_eq!(received, payload);

    let next: Vec<u8> = (0..24_000).map(|i| ((i * 7 + 3) % 251) as u8).collect();
    assert_eq!(pair.initiator.send(pair.now, &next), next.len());
    let mut next_received = Vec::new();
    let mut max_packet = 0usize;
    for _ in 0..400 {
        pair.now += 5_000;
        pair.initiator.tick(pair.now);
        pair.responder.as_mut().expect("responder").tick(pair.now);
        while let Some(size) = pair.initiator.poll_transmit(pair.now, &mut buffer) {
            max_packet = max_packet.max(size);
            let _ = pair.responder.as_mut().expect("responder").on_packet(pair.now, &buffer[..size]);
        }
        while let Some(size) = pair.responder.as_mut().expect("responder").poll_transmit(pair.now, &mut buffer) {
            let _ = pair.initiator.on_packet(pair.now, &buffer[..size]);
        }
        loop {
            let n = pair.responder.as_mut().expect("responder").recv(pair.now, &mut recv_buf);
            if n == 0 { break; }
            next_received.extend_from_slice(&recv_buf[..n]);
        }
        if next_received.len() == next.len() { break; }
    }
    assert_eq!(next_received, next);
    assert!(max_packet > 1100, "cancelled shrink must restore relay packet sizing, got {max_packet}B");
}

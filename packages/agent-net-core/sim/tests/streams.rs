use agent_net_core::{Config, Connection, DEFAULT_STREAM, PRIORITY_LEVELS, PacketError, Priority, RecoveryPolicy, StreamEvent};
use agent_net_sim::{Link, LinkProfile, Rng, random_case};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, VecDeque};

const TICK_US: u64 = 1_000;

struct Pair {
    a: Connection,
    b: Connection,
    to_b: Link,
    to_a: Link,
    packets: BinaryHeap<Reverse<(u64, u64, bool, Vec<u8>)>>,
    order: u64,
    now: u64,
    buffer: Vec<u8>,
    wire_bytes: u64,
    largest_burst: usize,
}

impl Pair {
    fn new(config: &Config, to_b: LinkProfile, to_a: LinkProfile, seed: u64) -> Self {
        Self::with_configs(config, config, to_b, to_a, seed)
    }

    fn with_configs(a: &Config, b: &Config, to_b: LinkProfile, to_a: LinkProfile, seed: u64) -> Self {
        Self {
            a: Connection::new(a.clone(), 0),
            b: Connection::new(b.clone(), 0),
            to_b: Link::new(to_b, seed ^ 0xA5A5),
            to_a: Link::new(to_a, seed ^ 0x5A5A),
            packets: BinaryHeap::new(),
            order: 0,
            now: 0,
            buffer: vec![0; a.max_packet_size.max(b.max_packet_size)],
            wire_bytes: 0,
            largest_burst: 0,
        }
    }

    fn pump(&mut self) {
        for from_a in [true, false] {
            let (sender, link) = if from_a { (&mut self.a, &mut self.to_b) } else { (&mut self.b, &mut self.to_a) };
            let mut burst = 0;
            while let Some(size) = sender.poll_transmit(self.now, &mut self.buffer) {
                burst += 1;
                self.wire_bytes += size as u64;
                let (times, count) = link.transmit(self.now, size);
                for &at in &times[..count] {
                    self.order += 1;
                    self.packets.push(Reverse((at, self.order, from_a, self.buffer[..size].to_vec())));
                }
            }
            sender.check_invariants();
            if from_a {
                self.largest_burst = self.largest_burst.max(burst);
            }
        }
    }

    fn advance(&mut self) {
        self.pump();
        let arrival = self.packets.peek().map(|Reverse(packet)| packet.0);
        let next = [arrival, self.a.next_wake(), self.b.next_wake(), Some(self.now + TICK_US)].into_iter().flatten().min();
        self.now = next.unwrap_or(self.now).max(self.now + 1);
        while self.packets.peek().is_some_and(|Reverse(packet)| packet.0 <= self.now) {
            let Some(Reverse((_, _, to_b, packet))) = self.packets.pop() else { break };
            let receiver = if to_b { &mut self.b } else { &mut self.a };
            let result = receiver.on_packet(self.now, &packet);
            assert!(result.is_ok() || receiver.is_dead(), "valid packet rejected: {result:?}");
        }
        for connection in [&mut self.a, &mut self.b] {
            if connection.next_wake().is_some_and(|at| at <= self.now) {
                connection.tick(self.now);
            }
        }
    }
}

fn path(bits_per_second: u64, delay_us: u64) -> LinkProfile {
    LinkProfile { bits_per_second, delay_us, queue_us: 100_000, ..LinkProfile::default() }
}

fn wide_config() -> Config {
    Config { max_packet_size: 1400, send_window: 1024, recv_window: 1024, send_buffer_bytes: 1 << 20, ..Config::default() }
}

fn drain(connection: &mut Connection, now: u64, stream: u32) -> usize {
    let mut chunk = [0u8; 4096];
    let mut total = 0;
    loop {
        let size = connection.recv_stream(now, stream, &mut chunk);
        if size == 0 {
            return total;
        }
        total += size;
    }
}

fn pattern(origin: u8, stream: u32, offset: usize) -> u8 {
    (offset as u64).wrapping_mul(31).wrapping_add(offset as u64 / 257).wrapping_add(stream as u64 * 7).wrapping_add(origin as u64 * 101) as u8
}

struct Transfer {
    id: u32,
    total: usize,
    written: usize,
    read: usize,
    finish_called: bool,
    opened: bool,
    finished: bool,
    paused_until: u64,
}

struct Plan {
    origin: u8,
    transfers: Vec<Transfer>,
}

impl Plan {
    fn new(connection: &mut Connection, origin: u8, rng: &mut Rng) -> Self {
        let size = |rng: &mut Rng| rng.pick(&[0usize, 1, 200, 5_000, 60_000]);
        let transfer = |id, total| Transfer { id, total, written: 0, read: 0, finish_called: false, opened: id == DEFAULT_STREAM, finished: false, paused_until: 0 };
        let mut transfers = vec![transfer(DEFAULT_STREAM, size(rng))];
        for _ in 0..rng.below(6) {
            if let Some(id) = connection.open_stream(rng.pick(&[Priority::Interactive, Priority::Normal, Priority::Background])) {
                transfers.push(transfer(id, size(rng)));
            }
        }
        Self { origin, transfers }
    }

    fn write(&mut self, connection: &mut Connection, now: u64, rng: &mut Rng) {
        let mut chunk = [0u8; 4096];
        for transfer in &mut self.transfers {
            if transfer.id != DEFAULT_STREAM && rng.chance(0.01) {
                connection.set_priority(transfer.id, rng.pick(&[Priority::Interactive, Priority::Normal, Priority::Background]));
            }
            while transfer.written < transfer.total {
                let size = (transfer.total - transfer.written).min(chunk.len());
                for (index, byte) in chunk[..size].iter_mut().enumerate() {
                    *byte = pattern(self.origin, transfer.id, transfer.written + index);
                }
                let accepted = connection.send_stream(now, transfer.id, &chunk[..size]);
                transfer.written += accepted;
                if accepted < size {
                    break;
                }
            }
            if transfer.written == transfer.total && transfer.id != DEFAULT_STREAM && !transfer.finish_called {
                assert!(connection.finish_stream(transfer.id));
                transfer.finish_called = true;
            }
        }
    }

    fn read(&mut self, connection: &mut Connection, now: u64, rng: &mut Rng) -> Result<(), String> {
        let origin = self.origin;
        let mut chunk = [0u8; 4096];
        for transfer in &mut self.transfers {
            if now < transfer.paused_until {
                continue;
            }
            if rng.chance(0.002) {
                transfer.paused_until = now + rng.below(500_000);
                continue;
            }
            loop {
                let size = connection.recv_stream(now, transfer.id, &mut chunk);
                if size == 0 {
                    break;
                }
                if transfer.read + size > transfer.total {
                    return Err(format!("流 {} 读到的比发的多", transfer.id));
                }
                for (index, &byte) in chunk[..size].iter().enumerate() {
                    if byte != pattern(origin, transfer.id, transfer.read + index) {
                        return Err(format!("流 {} 第 {} 字节不对", transfer.id, transfer.read + index));
                    }
                }
                transfer.read += size;
            }
        }
        while let Some(event) = connection.poll_event() {
            let id = match event {
                StreamEvent::Opened(id) | StreamEvent::Finished(id) => id,
            };
            let transfer = self.transfers.iter_mut().find(|transfer| transfer.id == id).ok_or(format!("没开过的流 {id}"))?;
            match event {
                StreamEvent::Opened(_) if transfer.opened => return Err(format!("流 {id} 打开了两次")),
                StreamEvent::Opened(_) => transfer.opened = true,
                StreamEvent::Finished(_) if !transfer.opened || transfer.finished || transfer.read != transfer.total => {
                    return Err(format!("流 {id} 结束得不对：读了 {}/{}", transfer.read, transfer.total));
                }
                StreamEvent::Finished(_) => transfer.finished = true,
            }
        }
        Ok(())
    }

    fn done(&self) -> bool {
        self.transfers.iter().all(|transfer| transfer.read == transfer.total && (transfer.id == DEFAULT_STREAM || transfer.finished))
    }
}

fn exchange(seed: u64) -> Result<(), String> {
    let case = random_case(seed);
    let mut rng = Rng::new(seed ^ 0x57EA);
    let mut pair = Pair::new(&case.config, case.a_link.clone(), case.b_link.clone(), seed);
    let mut from_a = Plan::new(&mut pair.a, 1, &mut rng);
    let mut from_b = Plan::new(&mut pair.b, 2, &mut rng);
    while pair.now < 600_000_000 {
        if pair.a.is_dead() || pair.b.is_dead() {
            return Err("连接断了".into());
        }
        from_a.write(&mut pair.a, pair.now, &mut rng);
        from_b.write(&mut pair.b, pair.now, &mut rng);
        from_a.read(&mut pair.b, pair.now, &mut rng)?;
        from_b.read(&mut pair.a, pair.now, &mut rng)?;
        if from_a.done() && from_b.done() {
            return Ok(());
        }
        pair.advance();
    }
    Err("传不完".into())
}

#[test]
fn every_seed_delivers_every_stream_intact() {
    let seeds: Vec<u64> = match std::env::var("AGENT_NET_REPLAY") {
        Ok(value) => vec![value.parse().expect("replay seed")],
        Err(_) => {
            let start = std::env::var("AGENT_NET_SEED_START").ok().and_then(|value| value.parse().ok()).unwrap_or(0);
            let count: u64 = std::env::var("AGENT_NET_SEEDS").ok().and_then(|value| value.parse().ok()).unwrap_or(200);
            (start..start + count).collect()
        }
    };
    let failures: Vec<String> = seeds.into_iter().filter_map(|seed| exchange(seed).err().map(|error| format!("seed {seed}: {error}"))).take(5).collect();
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn a_lost_packet_only_holds_up_its_own_stream() {
    let config = Config::for_policy(RecoveryPolicy::Lean);
    let mut sender = Connection::new(config.clone(), 0);
    let mut receiver = Connection::new(config.clone(), 0);
    let mut buffer = vec![0u8; config.max_packet_size];
    let (stuck, moving) = (sender.open_stream(Priority::Normal).unwrap(), sender.open_stream(Priority::Normal).unwrap());

    sender.send_stream(0, stuck, &[1; 100]);
    let lost = sender.poll_transmit(0, &mut buffer).unwrap();
    let lost = buffer[..lost].to_vec();
    sender.send_stream(0, moving, &[2; 100]);
    let size = sender.poll_transmit(0, &mut buffer).unwrap();
    receiver.on_packet(1_000, &buffer[..size]).unwrap();

    assert_eq!(drain(&mut receiver, 1_000, moving), 100);
    assert_eq!(drain(&mut receiver, 1_000, stuck), 0);
    receiver.on_packet(2_000, &lost).unwrap();
    assert_eq!(drain(&mut receiver, 2_000, stuck), 100);
}

#[test]
fn an_unread_stream_only_stalls_itself() {
    for default_is_stuck in [true, false] {
        let config = Config { recv_window: 32, ..wide_config() };
        let mut pair = Pair::new(&config, path(40_000_000, 10_000), path(40_000_000, 10_000), 1);
        let moving = pair.a.open_stream(Priority::Normal).unwrap();
        let stuck = if default_is_stuck { DEFAULT_STREAM } else { pair.a.open_stream(Priority::Normal).unwrap() };
        let (total, mut stuck_written, mut moving_written) = (400_000usize, 0, 0);
        let (mut stuck_read, mut moving_read) = (0, 0);
        let chunk = [5u8; 4096];
        while pair.now < 20_000_000 && (stuck_read < total || moving_read < total) {
            if moving_written < total {
                moving_written += pair.a.send_stream(pair.now, moving, &chunk[..chunk.len().min(total - moving_written)]);
            }
            if stuck_written < total {
                stuck_written += pair.a.send_stream(pair.now, stuck, &chunk[..chunk.len().min(total - stuck_written)]);
            }
            moving_read += drain(&mut pair.b, pair.now, moving);
            if moving_read == total {
                stuck_read += drain(&mut pair.b, pair.now, stuck);
            } else {
                let bound = config.recv_window as usize * config.max_packet_size;
                assert!(pair.b.buffered_bytes() <= bound * 2, "没读的流超出了额度：{}", pair.b.buffered_bytes());
            }
            pair.advance();
        }
        assert_eq!((moving_read, stuck_read), (total, total), "default_is_stuck={default_is_stuck} at {}us", pair.now);
    }
}

fn messages_beside_a_file(link: &LinkProfile, seed: u64) -> (Vec<u64>, u64) {
    messages_beside_files(&wide_config(), link, seed, &[Priority::Background])
}

fn messages_beside_files(config: &Config, link: &LinkProfile, seed: u64, bulk: &[Priority]) -> (Vec<u64>, u64) {
    const DURATION_US: u64 = 6_000_000;
    let mut pair = Pair::new(config, link.clone(), link.clone(), seed);
    let chat = pair.a.open_stream(Priority::Interactive).unwrap();
    let files: Vec<u32> = bulk.iter().map(|&priority| pair.a.open_stream(priority).unwrap()).collect();
    let (message, chunk) = ([7u8; 200], [9u8; 4096]);
    let mut sent_at = Vec::new();
    let mut delays = Vec::new();
    let (mut chat_read, mut file_read) = (0, 0);
    while pair.now < DURATION_US {
        if pair.now >= sent_at.len() as u64 * 20_000 {
            assert_eq!(pair.a.send_stream(pair.now, chat, &message), message.len(), "消息写不进发送缓冲，at {}us", pair.now);
            sent_at.push(pair.now);
        }
        for &file in &files {
            while pair.a.send_stream(pair.now, file, &chunk) == chunk.len() {}
        }
        chat_read += drain(&mut pair.b, pair.now, chat);
        for &file in &files {
            file_read += drain(&mut pair.b, pair.now, file);
        }
        while (delays.len() + 1) * message.len() <= chat_read {
            delays.push(pair.now - sent_at[delays.len()]);
        }
        pair.advance();
    }
    delays.sort_unstable();
    (delays, file_read as u64 * 8 * 1_000_000 / DURATION_US)
}

#[test]
fn interactive_messages_stay_fast_beside_a_full_file() {
    let lossy = |bits_per_second, delay_us, jitter_us, loss, queue_us| LinkProfile { bits_per_second, delay_us, jitter_us, loss, queue_us, ..LinkProfile::default() };
    let rows = [
        ("校园", lossy(40_000_000, 15_000, 3_000, 0.008, 40_000), 19_500, 26_000, 29_000, 36_000_000),
        ("手机", lossy(10_000_000, 50_000, 30_000, 0.03, 150_000), 82_000, 165_000, 235_000, 8_000_000),
        ("漂移", LinkProfile { wander_us: 30_000, wander_period_us: 4_000_000, ..lossy(20_000_000, 30_000, 4_000, 0.02, 80_000) }, 70_000, 140_000, 150_000, 15_000_000),
        ("摆动", LinkProfile { wander_us: 40_000, wander_period_us: 1_000_000, ..lossy(20_000_000, 50_000, 4_000, 0.002, 80_000) }, 120_000, 170_000, 215_000, 10_000_000),
        ("限速", LinkProfile { bits_per_second: 1_000_000_000, delay_us: 70_000, jitter_us: 5_000, queue_us: 20_000, bucket_bytes_per_second: 708_000, bucket_depth_bytes: 600_000, ..LinkProfile::default() }, 75_000, 80_000, 90_000, 4_800_000),
    ];
    for (name, link, p50_limit, p95_limit, p99_limit, rate_floor) in rows {
        let (mut delays, mut rate) = (Vec::new(), 0);
        for seed in 1..=3 {
            let (run, run_rate) = messages_beside_a_file(&link, seed);
            delays.extend(run);
            rate += run_rate / 3;
        }
        delays.sort_unstable();
        let at = |percent: usize| delays[delays.len() * percent / 100];
        let (p50, p95, p99) = (at(50), at(95), at(99));
        assert!(p50 <= p50_limit && p95 <= p95_limit && p99 <= p99_limit, "{name}: p50 {p50} p95 {p95} p99 {p99}");
        assert!(rate >= rate_floor, "{name}: 文件只有 {rate} bit/s");
    }
}

#[test]
fn interactive_messages_stay_fast_beside_two_full_streams() {
    let config = upgraded(Config::for_policy(RecoveryPolicy::Auto));
    let lossy = |bits_per_second, delay_us, jitter_us, loss, queue_us| LinkProfile { bits_per_second, delay_us, jitter_us, loss, queue_us, ..LinkProfile::default() };
    let rows = [
        ("手机", lossy(10_000_000, 50_000, 30_000, 0.03, 150_000)),
        ("跨境", lossy(4_000_000, 35_000, 5_000, 0.05, 200_000)),
        ("慢线", lossy(1_000_000, 60_000, 4_000, 0.01, 300_000)),
    ];
    for (name, link) in rows {
        let (mut one, mut two, mut one_rate, mut two_rate) = (Vec::new(), Vec::new(), 0, 0);
        for seed in 1..=3 {
            let (delays, rate) = messages_beside_files(&config, &link, seed, &[Priority::Background]);
            one.extend(delays);
            one_rate += rate / 3;
            let (delays, rate) = messages_beside_files(&config, &link, seed, &[Priority::Normal, Priority::Background]);
            two.extend(delays);
            two_rate += rate / 3;
        }
        one.sort_unstable();
        two.sort_unstable();
        let at = |delays: &Vec<u64>, percent: usize| delays[delays.len() * percent / 100];
        let (one_p, two_p) = ([50, 95, 99].map(|percent| at(&one, percent)), [50, 95, 99].map(|percent| at(&two, percent)));
        let close = one_p.iter().zip(two_p).all(|(&one, two)| two <= one + one / 5 + 10_000);
        assert!(close && two_rate >= one_rate - one_rate / 20,
            "{name}：一条文件 p50/p95/p99 {one_p:?} {one_rate} bit/s，两条大流 {two_p:?} {two_rate} bit/s");
    }
}

#[test]
fn every_priority_makes_progress_when_all_are_busy() {
    let config = wide_config();
    let mut pair = Pair::new(&config, path(20_000_000, 10_000), path(20_000_000, 10_000), 1);
    let streams = [Priority::Interactive, Priority::Normal, Priority::Background].map(|priority| pair.a.open_stream(priority).unwrap());
    let chunk = [3u8; 4096];
    let mut read = [0usize; 3];
    while pair.now < 3_000_000 {
        for &stream in &streams {
            while pair.a.send_stream(pair.now, stream, &chunk) == chunk.len() {}
        }
        for (index, &stream) in streams.iter().enumerate() {
            read[index] += drain(&mut pair.b, pair.now, stream);
        }
        pair.advance();
    }
    let total: usize = read.iter().sum();
    assert!(read[1] > 0 && read[2] > 0 && read[0] * 5 >= total * 4, "交互 / 普通 / 后台：{read:?}");
}

#[test]
fn files_keep_their_speed_beside_messages_on_ordered_jitter() {
    let ordered = |bits_per_second, delay_us, jitter_us, loss, queue_us| LinkProfile { bits_per_second, delay_us, jitter_us, jitter_fifo: true, loss, queue_us, ..LinkProfile::default() };
    let rows = [
        ("VPN", ordered(120_000_000, 8_500, 10_000, 0.0, 50_000), 25_000, 45_000_000),
        ("每秒 1 MB 抖动 30 毫秒", ordered(8_000_000, 40_000, 30_000, 0.0, 262_000), 900_000, 7_000_000),
        ("4G", ordered(20_000_000, 35_000, 20_000, 0.015, 200_000), 150_000, 15_000_000),
    ];
    for (name, link, p99_limit, rate_floor) in rows {
        let (mut delays, mut rate) = (Vec::new(), 0);
        for seed in 1..=4 {
            let (run, run_rate) = messages_beside_a_file(&link, seed);
            delays.extend(run);
            rate += run_rate / 4;
        }
        delays.sort_unstable();
        let p99 = delays[delays.len() * 99 / 100];
        assert!(p99 <= p99_limit, "{name}: p99 {p99}");
        assert!(rate >= rate_floor, "{name}: 文件只有 {rate} bit/s");
    }
}

fn blocks_beside_messages(link: &LinkProfile, seed: u64, in_flight: usize, blocks: usize) -> (u64, Vec<u64>) {
    const BLOCK: usize = 256 * 1024;
    const START_US: u64 = 1_000_000;
    let config = Config { max_packet_size: 1400, send_packet_size: 1310, send_window: 8192, recv_window: 8192, send_buffer_bytes: 24 << 20, ..Config::for_policy(RecoveryPolicy::Auto) };
    let mut pair = Pair::new(&config, link.clone(), link.clone(), seed);
    let file = pair.a.open_stream(Priority::Normal).unwrap();
    let chat = pair.a.open_stream(Priority::Interactive).unwrap();
    let (message, chunk) = ([1u8; 200], vec![7u8; 64 * 1024]);
    let mut requests: VecDeque<u64> = VecDeque::new();
    let (mut requested, mut owed, mut written, mut read, mut chat_read) = (0, 0, 0, 0, 0);
    let (mut sent_at, mut delays): (Vec<u64>, Vec<u64>) = (Vec::new(), Vec::new());
    while read < blocks * BLOCK {
        assert!(pair.now < 120_000_000, "文件只收到 {read} 字节");
        while pair.now >= START_US && requested < blocks && requested - read / BLOCK < in_flight {
            requests.push_back(pair.now + link.delay_us);
            requested += 1;
        }
        while requests.front().is_some_and(|&at| at <= pair.now) {
            requests.pop_front();
            owed += BLOCK;
        }
        while written < owed {
            let accepted = pair.a.send_stream(pair.now, file, &chunk[..chunk.len().min(owed - written)]);
            written += accepted;
            if accepted == 0 { break; }
        }
        if pair.now >= sent_at.len() as u64 * 400_000 {
            assert_eq!(pair.a.send_stream(pair.now, chat, &message), message.len());
            sent_at.push(pair.now);
        }
        read += drain(&mut pair.b, pair.now, file);
        chat_read += drain(&mut pair.b, pair.now, chat);
        while (delays.len() + 1) * message.len() <= chat_read {
            delays.push(pair.now - sent_at[delays.len()]);
        }
        pair.advance();
    }
    ((read as u64) * 1_000_000 / (pair.now - START_US), delays)
}

#[test]
fn file_blocks_reach_line_speed_on_long_paths_that_stall() {
    let long = LinkProfile { bits_per_second: 32_000_000, delay_us: 108_000, queue_us: 200_000, stall_every_us: 1_000_000, stall_us: 130_000, ..LinkProfile::default() };
    let rows = [("停顿", long.clone(), 1_300_000), ("停顿并丢包 3%", LinkProfile { loss: 0.03, ..long }, 850_000)];
    for (name, link, rate_floor) in rows {
        let (mut slowest, mut delays) = (u64::MAX, Vec::new());
        for seed in 1..=6 {
            let (rate, run) = blocks_beside_messages(&link, seed, 6, 48);
            slowest = slowest.min(rate);
            delays.extend(run);
        }
        delays.sort_unstable();
        let p90 = delays[delays.len() * 90 / 100];
        assert!(slowest >= rate_floor, "{name}: 最慢一次只有 {slowest} 字节/秒");
        assert!(p90 <= 250_000, "{name}: 小消息 p90 {p90}");
    }
}

#[test]
fn credit_keeps_up_with_fast_paths() {
    let config = wide_config();
    let link = LinkProfile { loss: 0.003, ..path(300_000_000, 12_500) };
    let rate = |opened: bool| {
        let mut pair = Pair::new(&config, link.clone(), link.clone(), 1);
        let stream = if opened { pair.a.open_stream(Priority::Background).unwrap() } else { DEFAULT_STREAM };
        let chunk = [8u8; 4096];
        let mut read = 0;
        while pair.now < 3_000_000 {
            while pair.a.send_stream(pair.now, stream, &chunk) == chunk.len() {}
            read += drain(&mut pair.b, pair.now, stream);
            pair.advance();
        }
        read
    };
    let (default_stream, opened) = (rate(false), rate(true));
    assert!(opened * 10 >= default_stream * 9, "默认流 {default_stream}，新开的流 {opened}");
}

fn legacy_config() -> Config {
    Config::default()
}

fn upgraded_config() -> Config {
    upgraded(Config::default())
}

fn upgraded(base: Config) -> Config {
    Config { send_window: 8192, recv_window: 8192, send_buffer_bytes: 24 << 20, send_packet_size: 1317, ..base }
}

fn one_way(a: &Config, b: &Config, link: &LinkProfile, streams: usize, total: usize, seed: u64) -> (u64, u64) {
    let mut pair = Pair::with_configs(a, b, link.clone(), link.clone(), seed);
    let ids: Vec<u32> = (0..streams).map(|_| pair.a.open_stream(Priority::Normal).unwrap()).collect();
    let chunk = [8u8; 65_536];
    let (mut written, mut read) = (vec![0; streams], 0);
    while read < total * streams && pair.now < 60_000_000 {
        for (index, &id) in ids.iter().enumerate() {
            while written[index] < total {
                let accepted = pair.a.send_stream(pair.now, id, &chunk[..chunk.len().min(total - written[index])]);
                if accepted == 0 {
                    break;
                }
                written[index] += accepted;
            }
            read += drain(&mut pair.b, pair.now, id);
        }
        while pair.b.poll_event().is_some() {}
        pair.advance();
    }
    assert_eq!(read, total * streams, "seed {seed}: stalled at {}us", pair.now);
    (pair.now, pair.a.stats().retransmitted_segments)
}

#[test]
fn upgraded_senders_stay_inside_a_legacy_window() {
    let total = 8 << 20;
    let lossy = LinkProfile { loss: 0.01, queue_us: 50_000, ..path(100_000_000, 10_000) };
    for seed in 1..=2 {
        let (legacy_us, legacy_resent) = one_way(&legacy_config(), &legacy_config(), &lossy, 1, total, seed);
        let (mixed_us, mixed_resent) = one_way(&upgraded_config(), &legacy_config(), &lossy, 1, total, seed);
        assert!(mixed_resent <= legacy_resent * 4 + 32, "seed {seed}: 旧版两端重传 {legacy_resent} 个，新版发给旧版 {mixed_resent} 个");
        assert!(mixed_us * 10 <= legacy_us * 12, "seed {seed}: 旧版两端 {legacy_us}us，新版发给旧版 {mixed_us}us");
    }
    let lean = Config::for_policy(RecoveryPolicy::Lean);
    for seed in 1..=2 {
        let (_, legacy_resent) = one_way(&lean, &lean, &lossy, 2, total / 2, seed);
        let (_, mixed_resent) = one_way(&upgraded(lean.clone()), &lean, &lossy, 2, total / 2, seed);
        assert!(mixed_resent <= legacy_resent * 2 + 32, "seed {seed}: 旧版两端重传 {legacy_resent} 个，新版发给旧版 {mixed_resent} 个");
    }
    let (legacy, upgraded) = (legacy_config(), upgraded_config());
    let mut pair = Pair::with_configs(&upgraded, &legacy, path(40_000_000, 10_000), path(40_000_000, 10_000), 1);
    let (moving, stuck) = (pair.a.open_stream(Priority::Normal).unwrap(), pair.a.open_stream(Priority::Normal).unwrap());
    let (total, mut stuck_written, mut moving_written, mut moving_read) = (2_000_000usize, 0, 0, 0);
    let chunk = [5u8; 4096];
    while pair.now < 20_000_000 && moving_read < total {
        moving_written += pair.a.send_stream(pair.now, moving, &chunk[..chunk.len().min(total - moving_written)]);
        stuck_written += pair.a.send_stream(pair.now, stuck, &chunk[..chunk.len().min(total - stuck_written)]);
        moving_read += drain(&mut pair.b, pair.now, moving);
        let bound = legacy.recv_window as usize * legacy.max_packet_size;
        assert!(pair.b.buffered_bytes() <= bound * 2, "没读的流超出了旧版给的额度：{}", pair.b.buffered_bytes());
        pair.advance();
    }
    assert_eq!(moving_read, total, "读着的流被没读的流卡住，at {}us", pair.now);
}

#[test]
fn legacy_senders_get_credit_from_upgraded_receivers_at_once() {
    let lan = LinkProfile { queue_us: 5_000, ..path(1_000_000_000, 1_000) };
    let total = 8 << 20;
    let (legacy_us, _) = one_way(&legacy_config(), &legacy_config(), &lan, 1, total, 1);
    let (mixed_us, _) = one_way(&legacy_config(), &upgraded_config(), &lan, 1, total, 1);
    assert!(mixed_us * 10 <= legacy_us * 11, "旧版两端 {legacy_us}us，旧版发给新版 {mixed_us}us");
}

#[test]
fn upgraded_peers_use_their_large_windows() {
    let far = path(50_000_000, 40_000);
    let total = 8 << 20;
    let (legacy_us, _) = one_way(&legacy_config(), &legacy_config(), &far, 1, total, 1);
    let (upgraded_us, _) = one_way(&upgraded_config(), &upgraded_config(), &far, 1, total, 1);
    assert!(upgraded_us * 2 <= legacy_us, "旧版两端 {legacy_us}us，新版两端 {upgraded_us}us");

    let config = upgraded_config();
    let mut pair = Pair::new(&config, path(100_000_000, 10_000), path(100_000_000, 10_000), 1);
    let stream = pair.a.open_stream(Priority::Normal).unwrap();
    let chunk = [3u8; 65_536];
    while pair.now < 200_000 {
        while pair.a.send_stream(pair.now, stream, &chunk) == chunk.len() {}
        pair.advance();
    }
    let segment = config.send_limit();
    assert!(pair.b.buffered_bytes() > 512 * segment, "应用还没读时只收到了 {} 字节", pair.b.buffered_bytes());
}

#[test]
fn a_lone_interactive_stream_runs_at_full_speed() {
    let config = wide_config();
    let total = 4_000_000;
    let finish_time = |priority| {
        let mut pair = Pair::new(&config, path(100_000_000, 25_000), path(100_000_000, 25_000), 1);
        let stream = pair.a.open_stream(priority).unwrap();
        let (mut written, mut read) = (0, 0);
        let chunk = [8u8; 4096];
        while read < total {
            if written < total {
                written += pair.a.send_stream(pair.now, stream, &chunk[..chunk.len().min(total - written)]);
            }
            read += drain(&mut pair.b, pair.now, stream);
            pair.advance();
        }
        pair.now
    };
    let (normal, interactive) = (finish_time(Priority::Normal), finish_time(Priority::Interactive));
    assert!(interactive <= normal, "普通流 {normal}us，交互流 {interactive}us");
}

#[test]
fn priorities_share_the_link() {
    for (first, second, lowest_ratio, highest_ratio) in [(Priority::Normal, Priority::Normal, 0.8, 1.25), (Priority::Interactive, Priority::Background, 10.0, 20.0)] {
        let config = wide_config();
        let mut pair = Pair::new(&config, path(20_000_000, 10_000), path(20_000_000, 10_000), 1);
        let (one, two) = (pair.a.open_stream(Priority::Normal).unwrap(), pair.a.open_stream(Priority::Normal).unwrap());
        assert!(pair.a.set_priority(one, first) && pair.a.set_priority(two, second));
        let chunk = [3u8; 4096];
        let (mut one_read, mut two_read) = (0, 0);
        while pair.now < 3_000_000 {
            for stream in [one, two] {
                while pair.a.send_stream(pair.now, stream, &chunk) == chunk.len() {}
            }
            one_read += drain(&mut pair.b, pair.now, one);
            two_read += drain(&mut pair.b, pair.now, two);
            pair.advance();
        }
        let ratio = one_read as f64 / two_read.max(1) as f64;
        assert!(two_read > 0 && (lowest_ratio..=highest_ratio).contains(&ratio), "{first:?}/{second:?}: {one_read} : {two_read}");
    }
}

#[test]
fn small_interactive_messages_skip_the_pacing_queue() {
    let config = wide_config();
    let mut pair = Pair::new(&config, path(2_000_000, 25_000), path(2_000_000, 25_000), 1);
    let (chat, file) = (pair.a.open_stream(Priority::Interactive).unwrap(), pair.a.open_stream(Priority::Background).unwrap());
    let chunk = [3u8; 4096];
    let (mut skipped, mut sent, mut next_message) = (0, 0, 500_000);
    let mut buffer = vec![0u8; config.max_packet_size];
    while pair.now < 3_000_000 {
        while pair.a.send_stream(pair.now, file, &chunk) == chunk.len() {}
        drain(&mut pair.b, pair.now, chat);
        drain(&mut pair.b, pair.now, file);
        pair.pump();
        if pair.now >= next_message && pair.a.poll_transmit(pair.now, &mut buffer).is_none() {
            assert_eq!(pair.a.send_stream(pair.now, chat, &[7; 200]), 200);
            skipped += pair.a.poll_transmit(pair.now, &mut buffer).is_some() as u32;
            sent += 1;
            next_message = pair.now + 20_000;
            pair.pump();
        }
        pair.advance();
    }
    assert!(skipped * 5 >= sent * 4, "{sent} 条消息里只有 {skipped} 条直接发出");
}

#[test]
fn a_flood_of_tiny_messages_cannot_overrun_the_path() {
    let config = wide_config();
    let mut pair = Pair::new(&config, path(2_000_000, 25_000), path(2_000_000, 25_000), 1);
    let chat = pair.a.open_stream(Priority::Interactive).unwrap();
    while pair.now < 3_000_000 {
        pair.a.send_stream(pair.now, chat, &[7; 300]);
        drain(&mut pair.b, pair.now, chat);
        pair.pump();
        pair.advance();
    }
    let stats = pair.a.stats();
    assert!(stats.fast_losses + stats.timeout_losses <= 120, "{stats:?}");
}

#[test]
fn a_full_window_keeps_room_for_interactive_messages() {
    let config = Config { send_window: 8, recv_window: 64, ..Config::default() };
    let mut sender = Connection::new(config.clone(), 0);
    let mut buffer = vec![0u8; config.max_packet_size];
    let (chat, file) = (sender.open_stream(Priority::Interactive).unwrap(), sender.open_stream(Priority::Background).unwrap());
    sender.send_stream(0, chat, &[7; 100]);
    sender.send_stream(0, file, &vec![3u8; config.max_packet_size * 32]);
    while sender.poll_transmit(0, &mut buffer).is_some() {}
    sender.send_stream(0, chat, &[7; 100]);
    assert!(sender.poll_transmit(0, &mut buffer).is_some());
}

#[test]
fn full_bulk_streams_leave_room_for_more_urgent_ones() {
    let config = Config::default();
    let per_stream = config.send_buffer_bytes;
    let big = vec![3u8; per_stream];
    let one_segment_only = |sender: &mut Connection, stream: u32| {
        let first = sender.send_stream(0, stream, &big);
        first > 0 && first <= config.max_packet_size && sender.send_stream(0, stream, &[1; 100]) == 0
    };
    let mut sender = Connection::new(config.clone(), 0);
    let (background, normal) = (sender.open_stream(Priority::Background).unwrap(), sender.open_stream(Priority::Normal).unwrap());
    let (late_background, chat) = (sender.open_stream(Priority::Background).unwrap(), sender.open_stream(Priority::Interactive).unwrap());
    assert_eq!(sender.send_stream(0, background, &big), per_stream);
    assert_eq!(sender.send_stream(0, normal, &big), per_stream);
    assert!(one_segment_only(&mut sender, late_background), "后台流借了高档的份额");
    assert_eq!(sender.send_stream(0, chat, &[7; 200]), 200, "交互流被大流挡在缓冲外");
    sender.check_invariants();
    let mut sender = Connection::new(config.clone(), 0);
    let (one, two) = (sender.open_stream(Priority::Background).unwrap(), sender.open_stream(Priority::Background).unwrap());
    let (normal, late_normal, chat) = (sender.open_stream(Priority::Normal).unwrap(), sender.open_stream(Priority::Normal).unwrap(),
        sender.open_stream(Priority::Interactive).unwrap());
    assert_eq!(sender.send_stream(0, one, &big) + sender.send_stream(0, two, &big), 2 * per_stream);
    let normal_room = sender.send_stream(0, normal, &big);
    assert!(normal_room > config.max_packet_size, "普通流被后台流挡在缓冲外");
    assert!(one_segment_only(&mut sender, late_normal), "同档的流多占了份额");
    assert_eq!(sender.send_stream(0, chat, &[7; 200]), 200, "交互流被大流挡在缓冲外");
    while sender.send_stream(0, chat, &[7; 4096]) > 0 {}
    sender.check_invariants();
    let bound = 3 * per_stream + 5 * config.max_packet_size;
    assert!(sender.buffered_bytes() <= bound, "多占的超出一条流的上限：{}", sender.buffered_bytes());
    let mut sender = Connection::new(config.clone(), 0);
    let streams: Vec<u32> = (0..3).map(|_| sender.open_stream(Priority::Normal).unwrap()).collect();
    assert_eq!(sender.send_stream(0, streams[0], &big) + sender.send_stream(0, streams[1], &big), 2 * per_stream);
    assert!(one_segment_only(&mut sender, streams[2]));
}

#[test]
fn interactive_messages_go_ahead_of_retransmissions() {
    for message_was_lost in [true, false] {
        let config = Config { reorder_threshold: 2, ..Config::for_policy(RecoveryPolicy::Lean) };
        let mut sender = Connection::new(config.clone(), 0);
        let mut receiver = Connection::new(config.clone(), 0);
        let mut buffer = vec![0u8; config.max_packet_size];
        let (chat, file) = (sender.open_stream(Priority::Interactive).unwrap(), sender.open_stream(Priority::Background).unwrap());
        sender.send_stream(0, file, &vec![3u8; config.max_packet_size * 6]);
        assert!(sender.poll_transmit(0, &mut buffer).is_some(), "大量数据的第一片丢了");
        if message_was_lost {
            sender.send_stream(0, chat, &[7; 100]);
            assert!(sender.poll_transmit(0, &mut buffer).is_some(), "交互消息也丢了");
        }
        let arrived: Vec<Vec<u8>> = std::iter::from_fn(|| sender.poll_transmit(0, &mut buffer).map(|size| buffer[..size].to_vec())).collect();
        assert!(arrived.len() >= 3);
        for packet in &arrived {
            receiver.on_packet(10_000, packet).unwrap();
        }
        let size = receiver.poll_transmit(10_000, &mut buffer).unwrap();
        sender.on_packet(20_000, &buffer[..size]).unwrap();
        if !message_was_lost {
            sender.send_stream(20_000, chat, &[7; 100]);
        }
        let size = sender.poll_transmit(20_000, &mut buffer).expect("下一个包");
        receiver.on_packet(30_000, &buffer[..size]).unwrap();
        assert_eq!(drain(&mut receiver, 30_000, chat), 100, "message_was_lost={message_was_lost}");
    }
}

#[test]
fn bulk_data_marked_interactive_is_still_paced() {
    let config = wide_config();
    let mut pair = Pair::new(&config, path(100_000_000, 50_000), path(100_000_000, 50_000), 1);
    let (marked, other) = (pair.a.open_stream(Priority::Interactive).unwrap(), pair.a.open_stream(Priority::Background).unwrap());
    let chunk = [3u8; 4096];
    while pair.now < 2_000_000 {
        for stream in [marked, other] {
            while pair.a.send_stream(pair.now, stream, &chunk) == chunk.len() {}
        }
        drain(&mut pair.b, pair.now, marked);
        drain(&mut pair.b, pair.now, other);
        pair.advance();
    }
    while pair.a.has_unacked_data() || pair.a.buffered_bytes() > 0 {
        drain(&mut pair.b, pair.now, marked);
        drain(&mut pair.b, pair.now, other);
        pair.advance();
    }
    let idle_until = pair.now + 100_000;
    while pair.now < idle_until {
        pair.advance();
    }
    pair.largest_burst = 0;
    while pair.a.send_stream(pair.now, marked, &chunk) == chunk.len() {}
    let until = pair.now + 500_000;
    while pair.now < until {
        drain(&mut pair.b, pair.now, marked);
        pair.advance();
    }
    assert!(pair.largest_burst <= 32, "同一时刻发了 {} 个包", pair.largest_burst);
}

#[test]
fn lost_credit_is_sent_again() {
    let config = Config { recv_window: 16, send_window: 32, ..wide_config() };
    let reverse = LinkProfile { loss: 0.7, ..path(40_000_000, 10_000) };
    let mut pair = Pair::new(&config, path(40_000_000, 10_000), reverse, 3);
    let stream = pair.a.open_stream(Priority::Normal).unwrap();
    let total = 200_000;
    let (mut written, mut read) = (0, 0);
    let chunk = [8u8; 4096];
    while read < total && pair.now < 120_000_000 && !pair.a.is_dead() {
        if written < total {
            written += pair.a.send_stream(pair.now, stream, &chunk[..chunk.len().min(total - written)]);
        }
        read += drain(&mut pair.b, pair.now, stream);
        pair.advance();
    }
    assert_eq!(read, total, "at {}us dead={}", pair.now, pair.a.is_dead());
}

#[test]
fn a_later_stream_gets_its_lost_credit_back() {
    let config = upgraded_config();
    let clean = path(100_000_000, 5_000);
    let mut pair = Pair::new(&config, clean.clone(), clean.clone(), 1);
    let early: Vec<u32> = (0..5).map(|_| pair.a.open_stream(Priority::Normal).unwrap()).collect();
    for &stream in &early {
        assert_eq!(pair.a.send_stream(pair.now, stream, &[1u8; 100]), 100);
    }
    while pair.now < 200_000 {
        for &stream in &early {
            drain(&mut pair.b, pair.now, stream);
        }
        pair.advance();
    }
    pair.to_a = Link::new(LinkProfile { loss: 1.0, ..clean.clone() }, 7);
    let (late, lossy_until) = (pair.a.open_stream(Priority::Normal).unwrap(), pair.now + 100_000);
    let total = 1 << 20;
    let (mut written, mut read, mut restored) = (0, 0, false);
    let chunk = [9u8; 4096];
    while read < total && pair.now < 30_000_000 && !pair.a.is_dead() {
        if !restored && pair.now >= lossy_until {
            pair.to_a = Link::new(clean.clone(), 7);
            restored = true;
        }
        if written < total {
            written += pair.a.send_stream(pair.now, late, &chunk[..chunk.len().min(total - written)]);
        }
        read += drain(&mut pair.b, pair.now, late);
        pair.advance();
    }
    assert_eq!(read, total, "后开的流停在 {read} 字节，at {}us", pair.now);
    assert!(pair.now < lossy_until + 1_000_000, "确认恢复 {}us 后才传完", pair.now - lossy_until);
}

fn packet_has_ping(packet: &[u8]) -> bool {
    let mut pos = 3;
    while pos < packet.len() {
        match packet[pos] {
            1 => {
                if pos + 7 > packet.len() {
                    return false;
                }
                let coded = u16::from_be_bytes([packet[pos + 5], packet[pos + 6]]);
                let len = (coded & 0x7FFF) as usize;
                pos += 7 + len;
            }
            2 => {
                if pos + 14 > packet.len() {
                    return false;
                }
                let count = packet[pos + 13] as usize;
                pos += 14 + count * 4;
            }
            3 => return true,
            4 => return false,
            5 => pos += 9,
            _ => return false,
        }
    }
    false
}

#[test]
fn a_later_stream_gets_its_lost_credit_back_while_a_file_transfers() {
    let config = upgraded_config();
    let clean = path(50_000_000, 20_000);
    let mut pair = Pair::new(&config, clean.clone(), clean.clone(), 1);
    let file = pair.a.open_stream(Priority::Background).unwrap();
    let chunk = [9u8; 4096];
    let mut file_read = 0usize;
    while pair.now < 500_000 {
        while pair.a.send_stream(pair.now, file, &chunk) == chunk.len() {}
        file_read += drain(&mut pair.b, pair.now, file);
        pair.advance();
    }
    assert!(file_read > 0);
    let late = pair.a.open_stream(Priority::Normal).unwrap();
    let total = 1 << 20;
    let (mut written, mut read) = (0usize, 0usize);
    let (mut cut_at, mut restored) = (None, false);
    let file_before_late = file_read;
    while read < total && pair.now < 10_000_000 && !pair.a.is_dead() {
        while pair.a.send_stream(pair.now, file, &chunk) == chunk.len() {}
        if written < total {
            written += pair.a.send_stream(pair.now, late, &chunk[..chunk.len().min(total - written)]);
        }
        file_read += drain(&mut pair.b, pair.now, file);
        let got = drain(&mut pair.b, pair.now, late);
        read += got;
        if cut_at.is_none() && got > 0 {
            cut_at = Some(pair.now);
            pair.to_a = Link::new(LinkProfile { loss: 1.0, ..clean.clone() }, 7);
        }
        if let Some(start) = cut_at
            && !restored
            && pair.now >= start + 50_000
        {
            pair.to_a = Link::new(clean.clone(), 7);
            restored = true;
        }
        pair.advance();
    }
    let lossy_until = cut_at.expect("后开的流应该先收到初始段") + 50_000;
    assert!(file_read > file_before_late + (1 << 20), "背景文件流应持续传输");
    assert_eq!(read, total, "同时传文件时后开的流停在 {read} 字节，at {}us", pair.now);
    assert!(pair.now < lossy_until + 2_000_000, "确认恢复 {}us 后才传完", pair.now - lossy_until);
}

#[test]
fn credit_probes_skip_unblocked_flows_and_back_off_while_blocked() {
    let config = upgraded_config();
    let clean = path(50_000_000, 20_000);

    let mut clean_pair = Pair::new(&config, clean.clone(), clean.clone(), 2);
    let file = clean_pair.a.open_stream(Priority::Background).unwrap();
    let message = clean_pair.a.open_stream(Priority::Normal).unwrap();
    let chunk = [7u8; 4096];
    let (mut msg_written, mut msg_read, mut clean_pings) = (0usize, 0usize, 0usize);
    let total = 1 << 20;
    while msg_read < total && clean_pair.now < 5_000_000 {
        while clean_pair.a.send_stream(clean_pair.now, file, &chunk) == chunk.len() {}
        if msg_written < total {
            msg_written += clean_pair.a.send_stream(clean_pair.now, message, &chunk[..chunk.len().min(total - msg_written)]);
        }
        drain(&mut clean_pair.b, clean_pair.now, file);
        msg_read += drain(&mut clean_pair.b, clean_pair.now, message);
        let mut buffer = vec![0u8; config.max_packet_size];
        while let Some(size) = clean_pair.a.poll_transmit(clean_pair.now, &mut buffer) {
            if packet_has_ping(&buffer[..size]) {
                clean_pings += 1;
            }
            let (times, count) = clean_pair.to_b.transmit(clean_pair.now, size);
            for &at in &times[..count] {
                clean_pair.order += 1;
                clean_pair.packets.push(Reverse((at, clean_pair.order, true, buffer[..size].to_vec())));
            }
        }
        clean_pair.advance();
    }
    assert_eq!(msg_read, total);
    assert_eq!(clean_pings, 0, "没有被额度挡住时不该发探测，实发 {clean_pings} 次");

    let blocked_config = Config { recv_window: 32, send_window: 64, ..wide_config() };
    let mut blocked_pair = Pair::new(&blocked_config, clean.clone(), clean.clone(), 3);
    let file = blocked_pair.a.open_stream(Priority::Background).unwrap();
    let stalled = blocked_pair.a.open_stream(Priority::Normal).unwrap();
    let mut stalled_written = 0usize;
    let mut blocked_pings = 0usize;
    let mut buffer = vec![0u8; blocked_config.max_packet_size];
    while blocked_pair.now < 2_500_000 {
        while blocked_pair.a.send_stream(blocked_pair.now, file, &chunk) == chunk.len() {}
        if stalled_written < 512 << 10 {
            stalled_written += blocked_pair.a.send_stream(blocked_pair.now, stalled, &chunk);
        }
        drain(&mut blocked_pair.b, blocked_pair.now, file);
        while let Some(size) = blocked_pair.a.poll_transmit(blocked_pair.now, &mut buffer) {
            if packet_has_ping(&buffer[..size]) {
                blocked_pings += 1;
            }
            let (times, count) = blocked_pair.to_b.transmit(blocked_pair.now, size);
            for &at in &times[..count] {
                blocked_pair.order += 1;
                blocked_pair.packets.push(Reverse((at, blocked_pair.order, true, buffer[..size].to_vec())));
            }
        }
        blocked_pair.advance();
    }
    assert!(blocked_pings >= 2 && blocked_pings <= 8, "持续被挡住时探测应按退避间隔发送，实发 {blocked_pings} 次");
}

#[test]
fn a_lone_stream_does_not_repeat_its_header() {
    let config = wide_config();
    let total = 1_000_000;
    let cost = |opened: bool| {
        let mut pair = Pair::new(&config, path(40_000_000, 10_000), path(40_000_000, 10_000), 1);
        let stream = if opened { pair.a.open_stream(Priority::Normal).unwrap() } else { DEFAULT_STREAM };
        let (mut written, mut read) = (0, 0);
        let chunk = [8u8; 4096];
        while read < total {
            if written < total {
                written += pair.a.send_stream(pair.now, stream, &chunk[..chunk.len().min(total - written)]);
            }
            read += drain(&mut pair.b, pair.now, stream);
            pair.advance();
        }
        pair.wire_bytes
    };
    let (default_stream, opened) = (cost(false), cost(true));
    assert!(opened <= default_stream + 1_000 && opened <= total as u64 * 1_016 / 1_000, "默认流 {default_stream}，新开的流 {opened}");
}

fn finish_all(pair: &mut Pair, streams: &[u32]) -> Vec<StreamEvent> {
    let mut events = Vec::new();
    for &stream in streams {
        assert!(pair.a.finish_stream(stream));
    }
    while (pair.a.has_unacked_data() || events.iter().filter(|event| matches!(event, StreamEvent::Finished(_))).count() < streams.len()) && pair.now < 60_000_000 {
        for &stream in streams {
            drain(&mut pair.b, pair.now, stream);
        }
        events.extend(std::iter::from_fn(|| pair.b.poll_event()));
        pair.advance();
    }
    events
}

#[test]
fn finished_streams_release_their_slots() {
    let config = Config { max_streams: 4, ..wide_config() };
    let mut pair = Pair::new(&config, path(40_000_000, 1_000), path(40_000_000, 1_000), 1);

    let (written, empty, spare) = (pair.a.open_stream(Priority::Normal).unwrap(), pair.a.open_stream(Priority::Normal).unwrap(), pair.a.open_stream(Priority::Normal).unwrap());
    assert_eq!(pair.a.open_stream(Priority::Normal), None, "名额用完了");
    assert!(!pair.a.finish_stream(DEFAULT_STREAM), "默认流不能结束");
    assert!(!pair.a.finish_stream(999), "不存在的流");

    assert_eq!(pair.a.send_stream(pair.now, written, &[1; 100]), 100);
    let events = finish_all(&mut pair, &[written, empty]);
    for stream in [written, empty] {
        let order: Vec<&StreamEvent> = events.iter().filter(|event| matches!(event, StreamEvent::Opened(id) | StreamEvent::Finished(id) if *id == stream)).collect();
        assert_eq!(order, [&StreamEvent::Opened(stream), &StreamEvent::Finished(stream)]);
    }
    assert_eq!(pair.a.send_stream(pair.now, written, &[1; 100]), 0, "结束的流不能再写");

    for round in 0..200 {
        let stream = pair.a.open_stream(Priority::Background).unwrap_or_else(|| panic!("第 {round} 轮开不了新流"));
        assert_eq!(pair.a.send_stream(pair.now, stream, &[2; 300]), 300);
        finish_all(&mut pair, &[stream]);
    }
    assert_eq!(pair.a.send_stream(pair.now, spare, &[3; 300]), 300, "没结束的流不受影响");
    assert_eq!(pair.a.buffered_bytes(), 300, "发送端不留用完的流");
    assert!(pair.b.buffered_bytes() <= (config.recv_window as usize) * config.max_packet_size);
}

#[test]
fn forged_stream_headers_stay_within_bounds() {
    let config = Config { recv_window: 16, send_window: 16, max_streams: 8, ..Config::default() };
    let bound = 8 * (config.recv_window as usize) * config.max_packet_size;
    let mut victim = Connection::new(config.clone(), 0);
    let mut buffer = vec![0u8; config.max_packet_size];
    let payload = [4u8; 1000];

    let mut rng = Rng::new(0x5EED);
    let mut opened = 0;
    for number in 0..50_000u32 {
        let stream = if number < 30_000 { number % 3 + 1 } else { rng.below(1 << 20) as u32 + 1 };
        let seq = if number < 3 { 0 } else { (1 << 20) + rng.below(1 << 24) as u32 };
        let packet = crafted_stream_packet(number, number, stream, seq, number >= 30_000 && rng.chance(0.1), &payload);
        let _ = victim.on_packet(number as u64, &packet);
        for stream in 0..4 {
            drain(&mut victim, number as u64, stream);
        }
        victim.check_invariants();
        assert!(victim.buffered_bytes() <= bound, "{} over {bound}", victim.buffered_bytes());
        opened += std::iter::from_fn(|| victim.poll_event()).filter(|event| matches!(event, StreamEvent::Opened(_))).count();
    }
    assert!(opened <= config.max_streams as usize, "开了 {opened} 条流");

    let mut victim = Connection::new(config.clone(), 0);
    for number in 0..50_000u32 {
        let packet = crafted_stream_packet(number, number, 1, number, false, &payload);
        let _ = victim.on_packet(number as u64, &packet);
        assert!(victim.buffered_bytes() <= bound, "{} over {bound}", victim.buffered_bytes());
    }

    let mut sender = Connection::new(config.clone(), 0);
    let streams: Vec<u32> = (0..4).map(|_| sender.open_stream(Priority::Normal).unwrap()).collect();
    let mut victim = Connection::new(config.clone(), 0);
    let mut valid: VecDeque<Vec<u8>> = VecDeque::new();
    let mut now = 0u64;
    for round in 0..20_000u64 {
        now += 100;
        if round % 8 == 0 {
            sender.send_stream(now, streams[rng.below(4) as usize], &[round as u8; 300]);
        }
        sender.tick(now);
        while let Some(size) = sender.poll_transmit(now, &mut buffer) {
            valid.push_back(buffer[..size].to_vec());
            if valid.len() > 64 {
                valid.pop_front();
            }
        }
        let Some(original) = valid.get(rng.below(valid.len().max(1) as u64) as usize) else { continue };
        let mut mutated = original.clone();
        for _ in 0..rng.below(6) {
            let index = rng.below(mutated.len() as u64) as usize;
            mutated[index] = rng.next_u64() as u8;
        }
        let _ = victim.on_packet(now, &mutated);
        victim.check_invariants();
        victim.tick(now);
        for &stream in &streams {
            drain(&mut victim, now, stream);
        }
        while victim.poll_event().is_some() {}
        while victim.poll_transmit(now, &mut buffer).is_some() {}
        assert!(victim.buffered_bytes() <= bound, "round {round}: {} over {bound}", victim.buffered_bytes());
    }
}

#[test]
fn headerless_segments_wait_for_their_header() {
    let config = Config::for_policy(RecoveryPolicy::Lean);
    let mut sender = Connection::new(config.clone(), 0);
    let mut receiver = Connection::new(config.clone(), 0);
    let mut buffer = vec![0u8; config.max_packet_size];
    let stream = sender.open_stream(Priority::Normal).unwrap();
    assert_eq!(sender.send_stream(0, stream, &vec![6u8; config.max_packet_size * 2]), config.max_packet_size * 2);
    let packets: Vec<Vec<u8>> = std::iter::from_fn(|| sender.poll_transmit(0, &mut buffer).map(|size| buffer[..size].to_vec())).collect();
    assert!(packets.len() >= 2);

    for packet in &packets[1..] {
        receiver.on_packet(1_000, packet).unwrap();
    }
    assert_eq!(receiver.poll_event(), None, "还不知道是哪条流");
    assert_eq!(drain(&mut receiver, 1_000, DEFAULT_STREAM), 0, "不能交给默认流");
    assert_eq!(drain(&mut receiver, 1_000, stream), 0);

    receiver.on_packet(2_000, &packets[0]).unwrap();
    assert_eq!(receiver.poll_event(), Some(StreamEvent::Opened(stream)));
    assert_eq!(drain(&mut receiver, 2_000, stream), config.max_packet_size * 2);

    assert_eq!(receiver.on_packet(3_000, &crafted_stream_packet(9, 100, 1, 0, false, &[])[..12]), Err(PacketError::Malformed), "流头被截断");
}

fn crafted_stream_packet(packet_number: u32, sn: u32, stream: u32, seq: u32, fin: bool, payload: &[u8]) -> Vec<u8> {
    let [_, high, middle, low] = packet_number.to_be_bytes();
    let mut packet = vec![0xA0 | (high & 0x0F), middle, low, 1];
    packet.extend_from_slice(&sn.to_be_bytes());
    packet.extend_from_slice(&((payload.len() + 9) as u16 | 0x8000).to_be_bytes());
    packet.extend_from_slice(&stream.to_be_bytes());
    packet.extend_from_slice(&seq.to_be_bytes());
    packet.push(fin as u8);
    packet.extend_from_slice(payload);
    packet
}

#[test]
fn every_level_sends_by_number_and_none_starves() {
    assert_eq!(Priority::level(PRIORITY_LEVELS as u8), None);
    assert_eq!([Priority::Interactive, Priority::Normal, Priority::Background].map(Priority::value), [1, 3, 6]);
    assert!(Priority::level(0).unwrap().is_urgent() && Priority::Interactive.is_urgent() && !Priority::level(2).unwrap().is_urgent());
    let mut pair = Pair::new(&wide_config(), path(2_000_000, 20_000), path(2_000_000, 20_000), 11);
    let streams: Vec<u32> = (0..PRIORITY_LEVELS as u8).map(|level| pair.a.open_stream(Priority::level(level).unwrap()).unwrap()).collect();
    let size = 48 * 1024;
    for &stream in &streams {
        assert_eq!(pair.a.send_stream(0, stream, &vec![stream as u8; size]), size);
        assert!(pair.a.finish_stream(stream));
    }
    let mut received = vec![0usize; streams.len()];
    let mut finished_at = vec![None; streams.len()];
    while finished_at.iter().any(Option::is_none) {
        assert!(pair.now < 30_000_000, "没在 30 秒内收完：{received:?}");
        pair.advance();
        for (index, &stream) in streams.iter().enumerate() {
            received[index] += drain(&mut pair.b, pair.now, stream);
        }
        while let Some(event) = pair.b.poll_event() {
            if let StreamEvent::Finished(stream) = event {
                finished_at[streams.iter().position(|&id| id == stream).unwrap()] = Some(pair.now);
            }
        }
    }
    assert!(received.iter().all(|&bytes| bytes == size), "{received:?}");
    let finished: Vec<u64> = finished_at.into_iter().flatten().collect();
    assert!(finished.windows(2).all(|pair| pair[0] <= pair[1]), "数小的先收完：{finished:?}");
    assert!(finished[0] < finished[PRIORITY_LEVELS - 1], "{finished:?}");
}

#[test]
fn abandoned_stream_drops_unsent_bytes_and_finishes() {
    let mut pair = Pair::new(&wide_config(), path(4_000_000, 20_000), path(4_000_000, 20_000), 7);
    let (big, other) = (pair.a.open_stream(Priority::Background).unwrap(), pair.a.open_stream(Priority::Normal).unwrap());
    let written = pair.a.send_stream(0, big, &vec![7u8; 900_000]);
    assert!(written > 500_000, "{written}");
    let (mut big_read, mut other_read) = (0, 0);
    while pair.now < 100_000 {
        pair.advance();
        big_read += drain(&mut pair.b, pair.now, big);
    }
    let dropped = pair.a.abandon_stream(big).expect("流还在、还没结束");
    assert!(dropped > 0 && dropped < written, "{dropped} / {written}");
    assert_eq!(pair.a.abandon_stream(DEFAULT_STREAM), None);
    assert_eq!(pair.a.send_stream(pair.now, big, &[1]), 0, "放弃以后不再收字节");
    assert_eq!(pair.a.send_stream(pair.now, other, &[3u8; 10_000]), 10_000);
    assert!(pair.a.finish_stream(other));
    let (mut big_finished, mut other_finished) = (false, false);
    while !(big_finished && other_finished) {
        assert!(pair.now < 20_000_000, "big {big_read} other {other_read}");
        pair.advance();
        big_read += drain(&mut pair.b, pair.now, big);
        other_read += drain(&mut pair.b, pair.now, other);
        while let Some(event) = pair.b.poll_event() {
            big_finished |= event == StreamEvent::Finished(big);
            other_finished |= event == StreamEvent::Finished(other);
        }
    }
    assert_eq!(big_read, written - dropped, "收到的正好是放弃前发出去的");
    assert_eq!(other_read, 10_000);
    while pair.a.stream_progress(pair.now, big).is_some() {
        assert!(pair.now < 30_000_000);
        pair.advance();
    }
    assert_eq!(pair.a.abandon_stream(big), None);
}

#[test]
fn progress_reports_stalls_and_acknowledged_bytes() {
    let mut pair = Pair::new(&wide_config(), path(4_000_000, 20_000), path(4_000_000, 20_000), 5);
    let stream = pair.a.open_stream(Priority::Normal).unwrap();
    let start = 50_000;
    while pair.now < start {
        pair.advance();
    }
    assert_eq!(pair.a.send_stream(pair.now, stream, &[9u8; 20_000]), 20_000);
    let written_at = pair.now;
    let queued = pair.a.send_progress(pair.now).queued;
    assert!(queued[Priority::Normal.value() as usize] >= 20_000 && queued.iter().sum::<usize>() == queued[Priority::Normal.value() as usize], "{queued:?}");
    while pair.now < written_at + 1_500_000 {
        pair.pump();
        pair.packets.clear();
        pair.advance();
    }
    let stalled = pair.a.stream_progress(pair.now, stream).unwrap();
    assert_eq!(stalled.acked_bytes, 0);
    assert!(stalled.stalled_us >= 1_400_000, "{stalled:?}");
    assert!(pair.a.send_progress(pair.now).stalled_us >= 1_400_000);
    let mut moved = None;
    while moved.is_none() {
        assert!(pair.now < written_at + 20_000_000);
        pair.advance();
        drain(&mut pair.b, pair.now, stream);
        moved = pair.a.stream_progress(pair.now, stream).filter(|progress| progress.acked_bytes > 0);
    }
    assert!(moved.unwrap().stalled_us < 500_000, "{moved:?}");
    assert!(pair.a.finish_stream(stream));
    while pair.a.stream_progress(pair.now, stream).is_some() {
        assert!(pair.now < written_at + 30_000_000);
        pair.advance();
        drain(&mut pair.b, pair.now, stream);
    }
    assert_eq!(pair.a.send_progress(pair.now).stalled_us, 0);
}

#[test]
fn progress_counts_only_unacknowledged_bytes_and_starts_at_a_late_end() {
    let mut pair = Pair::new(&wide_config(), path(4_000_000, 20_000), path(4_000_000, 20_000), 7);
    let first = pair.a.open_stream(Priority::Interactive).unwrap();
    let second = pair.a.open_stream(Priority::Normal).unwrap();
    while pair.now < 50_000 {
        pair.advance();
    }
    assert_eq!(pair.a.send_stream(pair.now, first, &[0x77u8; 3_000]), 3_000);
    assert_eq!(pair.a.send_stream(pair.now, second, &[0x77u8; 20_000]), 20_000);
    let head = [first.to_be_bytes(), 0u32.to_be_bytes()].concat();
    let gap_until = pair.now + 1_000_000;
    while pair.now < gap_until {
        pair.pump();
        let kept: Vec<_> = pair.packets.drain().filter(|Reverse((_, _, to_b, packet))| !(*to_b && packet.windows(8).any(|window| window == head))).collect();
        pair.packets.extend(kept);
        pair.advance();
    }
    let held = pair.a.stream_progress(pair.now, second).unwrap();
    assert!(held.acked_bytes >= 20_000 && held.buffered > 0, "{held:?}");
    assert_eq!(held.stalled_us, 0, "{held:?}");
    assert!(pair.a.stream_progress(pair.now, first).unwrap().stalled_us >= 900_000);
    while pair.a.stream_progress(pair.now, second).is_some_and(|progress| progress.buffered > 0) {
        assert!(pair.now < gap_until + 10_000_000);
        pair.advance();
        drain(&mut pair.b, pair.now, first);
        drain(&mut pair.b, pair.now, second);
    }
    let idle_until = pair.now + 5_000_000;
    while pair.now < idle_until {
        pair.advance();
    }
    let fresh = pair.a.open_stream(Priority::Normal).unwrap();
    assert!(pair.a.finish_stream(second) && pair.a.finish_stream(fresh));
    for stream in [second, fresh] {
        assert_eq!(pair.a.stream_progress(pair.now, stream).unwrap().stalled_us, 0);
    }
    assert_eq!(pair.a.send_progress(pair.now).stalled_us, 0);
    pair.pump();
    pair.now += 30_000;
    for stream in [second, fresh] {
        let progress = pair.a.stream_progress(pair.now, stream).unwrap();
        assert!(progress.stalled_us <= 30_000, "{stream}: {progress:?}");
    }
    assert!(pair.a.send_progress(pair.now).stalled_us <= 30_000);
}

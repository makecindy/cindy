use std::cmp::Reverse;
use std::collections::BinaryHeap;

use agent_net_core::{Config, Connection};
use agent_net_sim::{Link, LinkProfile};

const BULK: u64 = 1 << 20;
const TAP: u64 = 200;
const TAP_EVERY_US: u64 = 500_000;

struct Net {
    peers: [Connection; 2],
    links: [Link; 2],
    heap: BinaryHeap<Reverse<(u64, u64, usize, Vec<u8>)>>,
    order: u64,
    now: u64,
    pending: [u64; 2],
    written: [u64; 2],
    read: [u64; 2],
    next_tap: u64,
    peak: [usize; 2],
    tap_bytes: [u64; 2],
    timer_us: u64,
    fine_us: u64,
}

impl Net {
    fn new(profile: &LinkProfile, seed: u64) -> Self {
        Self::with_config(profile, seed, Config::default())
    }

    fn with_config(profile: &LinkProfile, seed: u64, config: Config) -> Self {
        Self {
            peers: [Connection::new(config.clone(), 0), Connection::new(config, 0)],
            links: [Link::new(profile.clone(), seed), Link::new(profile.clone(), seed ^ 0x5A5A)],
            heap: BinaryHeap::new(),
            order: 0,
            now: 0,
            pending: [0; 2],
            written: [0; 2],
            read: [0; 2],
            next_tap: 0,
            peak: [0; 2],
            tap_bytes: [0; 2],
            timer_us: 1,
            fine_us: 0,
        }
    }

    fn step(&mut self) {
        let now = self.now;
        if now >= self.next_tap {
            self.pending = self.pending.map(|pending| pending + TAP);
            self.tap_bytes = self.tap_bytes.map(|bytes| bytes + TAP);
            self.next_tap += TAP_EVERY_US;
        }
        let chunk = [7u8; 4096];
        for side in 0..2 {
            while self.pending[side] > 0 {
                let n = self.peers[side].send(now, &chunk[..4096.min(self.pending[side] as usize)]) as u64;
                if n == 0 {
                    break;
                }
                self.pending[side] -= n;
                self.written[side] += n;
            }
        }
        while self.heap.peek().is_some_and(|Reverse(item)| item.0 <= now) {
            let Reverse((_, _, to, packet)) = self.heap.pop().unwrap();
            let _ = self.peers[to].on_packet(now, &packet);
        }
        let read_before = self.read;
        let mut sink = [0u8; 65536];
        for side in 0..2 {
            loop {
                let n = self.peers[side].recv(now, &mut sink);
                if n == 0 {
                    break;
                }
                self.read[side] += n as u64;
            }
        }
        for side in 0..2 {
            self.peak[side] = self.peak[side].max(self.peers[side].buffered_bytes());
        }
        let mut out = [0u8; 2048];
        for side in 0..2 {
            if self.peers[side].next_wake().is_some_and(|wake| wake <= now) {
                self.peers[side].tick(now);
            }
            while let Some(n) = self.peers[side].poll_transmit(now, &mut out) {
                let (arrivals, count) = self.links[side].transmit(now, n);
                for &at in &arrivals[..count] {
                    self.order += 1;
                    self.heap.push(Reverse((at, self.order, 1 - side, out[..n].to_vec())));
                }
            }
        }
        let mut next = self.next_tap;
        if let Some(Reverse(item)) = self.heap.peek() {
            next = next.min(item.0);
        }
        if self.read != read_before {
            next = next.min(now + 1);
        }
        let mut fine = false;
        for peer in &self.peers {
            if let Some(wake) = peer.next_wake() {
                let precise = self.timer_us == 1 || peer.needs_fine_timer(self.timer_us);
                fine |= self.timer_us > 1 && precise && wake < now + self.timer_us;
                let quantum = if precise { 1 } else { self.timer_us };
                next = next.min(wake.max(now + 1).div_ceil(quantum) * quantum);
            }
        }
        self.now = next.max(now + 1);
        if fine {
            self.fine_us += self.now - now;
        }
    }

    fn burst(&mut self, side: usize) -> u64 {
        self.burst_of(side, BULK)
    }

    fn burst_of(&mut self, side: usize, bytes: u64) -> u64 {
        let start = self.now;
        let target = self.written[side] + self.pending[side] + bytes;
        self.pending[side] += bytes;
        while self.read[1 - side] < target && self.now < start + 120_000_000 {
            self.step();
        }
        self.now - start
    }

    fn chunked(&mut self, chunks: u64, concurrency: u64) -> u64 {
        const REQUEST: u64 = 64;
        const CHUNK: u64 = 512 * 1024;
        let start = self.now;
        let (base_a, base_b) = (self.read[0], self.read[1]);
        let taps_at_start = self.tap_bytes;
        let mut requested = concurrency.min(chunks);
        self.pending[0] += REQUEST * requested;
        let mut responded = 0;
        while self.now < start + 120_000_000 {
            self.step();
            let requests = (self.read[1] - base_b).saturating_sub(self.tap_bytes[0] - taps_at_start[0]) / REQUEST;
            while responded < requests.min(chunks) {
                self.pending[1] += CHUNK;
                responded += 1;
            }
            let done = (self.read[0] - base_a).saturating_sub(self.tap_bytes[1] - taps_at_start[1]) / CHUNK;
            if done >= chunks {
                break;
            }
            while requested < chunks && requested < done + concurrency {
                self.pending[0] += REQUEST;
                requested += 1;
            }
        }
        self.now - start
    }

    fn idle(&mut self, us: u64) {
        let until = self.now + us;
        while self.now < until {
            self.step();
        }
    }
}

#[test]
fn bursts_after_idle_keep_the_line_rate() {
    let line = LinkProfile { bits_per_second: 8_000_000, delay_us: 20_000, queue_us: 262_000, ..LinkProfile::default() };
    let mut net = Net::new(&line, 1);
    net.idle(1_000_000);
    for idle_us in [0, 2_000_000, 5_000_000] {
        net.idle(idle_us);
        let took = net.burst(0);
        assert!(took <= 1_250_000, "after {idle_us}us idle: {took}us for 1 MiB at 1 MB/s");
    }
}

#[test]
fn jitter_does_not_end_startup_before_the_line_is_full() {
    let line = LinkProfile { bits_per_second: 8_000_000, delay_us: 20_000, jitter_us: 30_000, jitter_fifo: true, queue_us: 262_000, ..LinkProfile::default() };
    let mut total = 0;
    for seed in 1..=4 {
        let mut net = Net::new(&line, seed);
        net.idle(1_000_000);
        net.burst(1);
        net.idle(2_000_000);
        total += net.burst(0);
    }
    assert!(total / 4 <= 1_300_000, "first burst after only small messages took {}us on average", total / 4);
}

#[test]
fn send_buffer_follows_the_path() {
    let config = Config { send_window: 8192, recv_window: 8192, send_buffer_bytes: 24 << 20, ..Config::default() };
    let slow = LinkProfile { bits_per_second: 2_000_000, delay_us: 50_000, queue_us: 524_000, ..LinkProfile::default() };
    let mut net = Net::with_config(&slow, 1, config.clone());
    net.idle(1_000_000);
    net.burst_of(0, 8 << 20);
    assert!(net.peak[0] <= 1_500_000, "slow path buffered {} bytes", net.peak[0]);

    let gigabit = LinkProfile { bits_per_second: 1_000_000_000, delay_us: 10_000, jitter_us: 500, queue_us: 20_000, ..LinkProfile::default() };
    let mut net = Net::with_config(&gigabit, 1, config);
    net.idle(1_000_000);
    net.burst_of(0, 20 << 20);
    net.idle(2_000_000);
    let took = net.burst_of(0, 20 << 20);
    assert!(took <= 197_000, "20 MiB at 1 Gbit/s took {took}us");
}

#[test]
fn a_burst_on_a_long_path_learns_the_line_from_its_first_packets() {
    let config = Config { send_window: 8192, recv_window: 8192, send_buffer_bytes: 24 << 20, ..Config::default() };
    let far = LinkProfile { bits_per_second: 50_000_000, delay_us: 100_000, queue_us: 100_000, ..LinkProfile::default() };
    let mut net = Net::with_config(&far, 1, config);
    net.idle(1_000_000);
    let first = net.burst(0);
    assert!(first <= 600_000, "first burst took {first}us");
    for idle_us in [2_000_000, 5_000_000] {
        net.idle(idle_us);
        let took = net.burst(0);
        assert!(took <= 350_000, "after {idle_us}us idle: {took}us");
    }
}

#[test]
fn ordered_jitter_does_not_end_startup_on_chunked_transfers() {
    let line = LinkProfile { bits_per_second: 8_000_000, delay_us: 40_000, jitter_us: 30_000, jitter_fifo: true, queue_us: 262_000, ..LinkProfile::default() };
    for seed in 1..=16 {
        let mut net = Net::new(&line, seed);
        net.idle(1_000_000);
        let took = net.chunked(8, 4);
        assert!(took <= 5_500_000, "seed {seed}: 4 MiB in 512 KiB chunks with ordered jitter took {took}us");
    }
}

#[test]
fn coarse_timers_slow_neither_fast_chunks_nor_keep_slow_lines_busy() {
    let config = Config { send_window: 8192, recv_window: 8192, send_buffer_bytes: 24 << 20, ..Config::default() };
    let vpn = LinkProfile { bits_per_second: 160_000_000, delay_us: 8_000, queue_us: 50_000, ..LinkProfile::default() };
    let chunks = |timer_us| {
        let mut net = Net::with_config(&vpn, 1, config.clone());
        net.timer_us = timer_us;
        net.idle(1_000_000);
        net.chunked(16, 4)
    };
    let (precise, coarse) = (chunks(1), chunks(16_000));
    assert!(coarse * 100 <= precise * 101, "8 MiB in 512 KiB chunks at 20 MB/s: {coarse}us with a 16 ms timer, {precise}us with a precise one");

    let line = LinkProfile { bits_per_second: 8_000_000, delay_us: 20_000, queue_us: 262_000, ..LinkProfile::default() };
    let mut net = Net::new(&line, 1);
    net.timer_us = 16_000;
    net.idle(1_000_000);
    let before = net.fine_us;
    let took = net.chunked(4, 4);
    assert!(took <= 2_400_000, "2 MiB in 512 KiB chunks at 1 MB/s with a 16 ms timer took {took}us");
    assert!((net.fine_us - before) * 50 <= took, "kept the timer precise for {}us of {took}us at 1 MB/s", net.fine_us - before);
}

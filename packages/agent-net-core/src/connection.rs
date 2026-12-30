use alloc::collections::{BTreeMap, BTreeSet, VecDeque};
use alloc::vec::Vec;

use crate::congestion::{Bbr, RECOVERY_TIMEOUTS, RateSample};
use crate::parity::{self, MAX_UNKNOWNS};
use crate::rtt::RttEstimator;
use crate::stream::{
    DEFAULT_STREAM, HEADED_LENGTH_BIT, PRIORITY_LEVELS, Priority, RecvStream, STREAM_HEADER_LEN, Scheduler, SendProgress, SendStream, StreamEvent,
    StreamHeader, StreamProgress,
};
use crate::wire::{self, Frame};

const MAX_SEGMENTS_PER_PACKET: usize = 16;
const MAX_TRACKED_RANGES: usize = 64;
const UNPACED_SEGMENTS: u32 = 4;
const MIN_CWND_SEGMENTS: u64 = 16;
const INITIAL_CWND_SEGMENTS: u64 = 64;
const LOSS_SMOOTHING: u32 = 256;
const BUNDLE_LOSS_PPM: u32 = 2_000;
const BUNDLE_HOLD_RTTS: u64 = 150;
const BUNDLE_HOLD_US: u64 = 30_000_000;
const LONG_OUTAGE_US: u64 = 2_000_000;
const AUTO_BUNDLE_WARMUP_PACKETS: u32 = 40;
const BUNDLE_WARMUP_PACKETS: u32 = 128;
const BUNDLE_COPIES: [(u32, usize); 3] = [(200_000, 4), (100_000, 3), (35_000, 2)];
const MAX_BUNDLED_SEGMENTS: usize = 4;
const DUPLICATE_LOSS_PPM: u32 = 20_000;
const DUPLICATE_WITH_PARITY_LOSS_PPM: u32 = 50_000;
const MAX_DUPLICATES_QUEUED: usize = 16;
const BUNDLE_SCAN_SEGMENTS: usize = 8;
const BUNDLE_OLDEST_TIMEOUTS: u32 = 2;
const REORDER_ACK_DELAY_US: u64 = 1_000;
const PARITY_MIN_LOSS_PPM: u32 = 1_000;
const PARITY_MAX_LOSS_PPM: u32 = 400_000;
const EARLY_PARITY_LOSS_PPM: u32 = 20_000;
const PARITY_FLOOR_HOLD_US: u64 = 5_000_000;
const HEAVY_PARITY_COVERAGE_FACTOR: u64 = 4;
const PARITY_LOST_RUN_PPM: u32 = 500_000;
const LOST_RUN_SMOOTHING: u32 = 16;
const LOST_RUN_DECAY_PACKETS: u32 = 1024;
const LATE_PACKET_DISTANCE: u64 = 16;
const PARITY_FLUSH_RTT_DIVISOR: u64 = 4;
const MAX_PENDING_PARITY: usize = MAX_UNKNOWNS;
const MAX_HISTORY_SEGMENTS: usize = parity::MAX_COVERED as usize + 16;
const PARITY_RECORDS: usize = 64;
const PARITY_HISTORY_US: u64 = 2_000_000;
const MAX_LATE_PACKETS: usize = 4;
const REORDER_DECAY_RTTS: u64 = 16;
const MAX_SPARE_BUFFERS: usize = 256;
const JITTER_PARITY_STEP_PPM: u32 = 50_000;
const LOSS_PARITY_FACTOR: u32 = 40;
const LOSS_PARITY_MAX_PPM: u32 = 250_000;
const JITTER_PARITY_MIN_RTT_US: u64 = 10_000;
const JITTER_CEILING_RELAX_PPM: u32 = 2_000;
const FAST_ARRIVAL_GAP_US: u64 = 50;
const FINE_TIMER_BURST_BYTES: u64 = 64 << 10;
const JITTERY_LATE_PPM: u32 = 100_000;
const JITTERY_LATE_US: u64 = 4000;
const RECENT_ARRIVALS: usize = 64;
const LIMITER_EXCESS_LOSS_PPM: u64 = 30_000;
const SPARSE_BACKLOG_SEGMENTS: u64 = 64;
const MAX_UNREAD_WINDOWS: usize = 4;
const MAX_SEND_BUFFERS: usize = 2;
const PRIORITY_BUFFER_RESERVE_DIVISOR: usize = 2;
const SEND_BUFFER_CWNDS: usize = 2;
const SEND_BUFFER_FLOOR: usize = 1 << 20;
const LEGACY_WINDOW: u32 = 128;
const GRANT_FRACTION: u64 = 8;
const GRANT_REPEATS: u8 = 3;
const STREAM_ACTIVE_US: u64 = 1_000_000;
const INTERACTIVE_WINDOW_RESERVE: u64 = 16;
const INTERACTIVE_ROUND_SEGMENTS: usize = 8;
const MAX_GRANTS_PER_PACKET: usize = 2;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RecoveryPolicy {
    #[default]
    Auto,
    Lean,
    Fast,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BandwidthShare {
    #[default]
    Full,
    Fair,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub recovery_policy: RecoveryPolicy,
    pub bandwidth_share: BandwidthShare,
    pub max_packet_size: usize,
    pub send_packet_size: usize,
    pub send_window: u32,
    pub recv_window: u32,
    pub max_streams: u32,
    pub send_buffer_bytes: usize,
    pub initial_rto_us: u64,
    pub min_rto_us: u64,
    pub max_rto_us: u64,
    pub reorder_threshold: u64,
    pub ack_delay_us: u64,
    pub ack_every: u32,
    pub dead_after_us: u64,
    pub probe_initial_us: u64,
    pub probe_max_us: u64,
    pub initial_sequence: u64,
    pub initial_packet_number: u64,
    pub connection_id: u32,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            recovery_policy: RecoveryPolicy::Auto,
            bandwidth_share: BandwidthShare::Full,
            max_packet_size: 1400,
            send_packet_size: 1400,
            send_window: 128,
            recv_window: 128,
            max_streams: 64,
            send_buffer_bytes: 1 << 20,
            initial_rto_us: 200_000,
            min_rto_us: 30_000,
            max_rto_us: 2_000_000,
            reorder_threshold: 3,
            ack_delay_us: 2_000,
            ack_every: 2,
            dead_after_us: 30_000_000,
            probe_initial_us: 250_000,
            probe_max_us: 5_000_000,
            initial_sequence: 0,
            initial_packet_number: 0,
            connection_id: 0,
        }
    }
}

impl Config {
    pub fn send_limit(&self) -> usize {
        self.send_packet_size.min(self.max_packet_size)
    }

    pub fn for_policy(recovery_policy: RecoveryPolicy) -> Self {
        Self {
            recovery_policy,
            ack_every: if recovery_policy == RecoveryPolicy::Fast { 1 } else { 2 },
            ..Self::default()
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PacketError {
    Malformed,
    InvalidAck,
    Dead,
    Unauthenticated,
    Replayed,
    Handshake,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Stats {
    pub packets_sent: u64,
    pub packets_received: u64,
    pub wire_bytes_sent: u64,
    pub wire_bytes_received: u64,
    pub acknowledged_bytes: u64,
    pub retransmitted_segments: u64,
    pub bundled_segments: u64,
    pub parity_packets: u64,
    pub recovered_segments: u64,
    pub timeout_losses: u64,
    pub fast_losses: u64,
    pub spurious_losses: u64,
    pub duplicate_packets: u64,
    pub rejected_packets: u64,
    pub srtt_us: u64,
    pub min_rtt_us: u64,
    pub bandwidth: u64,
    pub random_loss_ppm: u32,
    pub rate_cap: u64,
    pub rate_limits_found: u64,
    pub pacing_rate: u64,
}

struct Segment {
    data: Vec<u8>,
    stream: u32,
    headed: bool,
    urgent: bool,
    acked: bool,
    in_flight: bool,
    sent_before: bool,
}

struct Received {
    body: Vec<u8>,
    headed: bool,
    place: Option<(u32, u64)>,
    delivered: bool,
}

fn coded_length(length: usize, headed: bool) -> u16 {
    length as u16 | if headed { HEADED_LENGTH_BIT } else { 0 }
}

#[derive(Clone, Copy)]
struct SentPacket {
    number: u64,
    sent_at: u64,
    bytes: u32,
    segment_count: u8,
    segments: [u64; MAX_SEGMENTS_PER_PACKET],
    parity_group: u64,
    bundled_count: u8,
    bundled: [u64; MAX_BUNDLED_SEGMENTS],
    below_capacity: bool,
    calm_trusted: bool,
    calm_foreign: bool,
    probing: bool,
    cruising: bool,
    cycle: u32,
    app_idle: bool,
    tail: bool,
    delivered: u64,
    delivered_at: u64,
    first_sent_at: u64,
    app_limited: bool,
    train: bool,
}

impl SentPacket {
    fn compared_phase(&self) -> Option<bool> {
        if self.app_idle {
            None
        } else if self.below_capacity {
            Some(true)
        } else if self.cruising {
            Some(false)
        } else {
            None
        }
    }
}

struct PendingParity {
    first: u64,
    count: u8,
    symbol: u8,
    length: u16,
    data: Vec<u8>,
}

impl PendingParity {
    fn end(&self) -> u64 {
        self.first + self.count as u64
    }
}

#[derive(Clone, Copy)]
struct LostPacket {
    packet: SentPacket,
    declared_at: u64,
    distance: u64,
}

pub struct Connection {
    config: Config,
    send_packet_size: usize,
    overhead: usize,
    max_segment: usize,
    max_recv_segment: usize,
    rtt: RttEstimator,
    congestion: Bbr,
    stats: Stats,
    dead: bool,
    last_heard: u64,
    spare_buffers: Vec<Vec<u8>>,

    segments: VecDeque<Segment>,
    snd_una: u64,
    snd_sent: u64,
    send_buffered: usize,
    send_streams: BTreeMap<u32, SendStream>,
    scheduler: Scheduler,
    next_stream_id: u32,
    progress_at: u64,
    mixed_traffic: bool,
    last_interactive_at: Option<u64>,
    last_other_at: Option<u64>,
    urgent_round_at: u64,
    urgent_round_bytes: usize,
    tail_stream: (u32, u64),
    retransmit: BTreeSet<(bool, u64)>,
    duplicates: VecDeque<u64>,
    parity_pending: u32,
    parity_target: u32,
    parity_symbol: u8,
    parity_flush_at: u64,
    parity_group_number: u64,
    parity_sent_at: [Option<u64>; PARITY_RECORDS],
    sent: VecDeque<SentPacket>,
    lost: VecDeque<LostPacket>,
    packet_threshold: u64,
    reorder_delay_us: u64,
    reorder_decay_at: u64,
    next_packet: u64,
    largest_acked: Option<u64>,
    largest_acked_sent_at: u64,
    in_flight: u32,
    bytes_in_flight: u64,
    delivered: u64,
    delivered_at: u64,
    first_sent_at: u64,
    consecutive_timeouts: u32,
    last_timeout_at: u64,
    timeouts_held_until: u64,
    loss_ppm: u32,
    loss_samples: u32,
    late_ppm: u32,
    jitter_late_ppm: u32,
    jitter_parity_ppm: u32,
    jitter_parity_round: u64,
    jitter_parity_ceiling: u32,
    bundle_until: u64,
    parity_floor_until: u64,
    lost_run_ppm: u32,
    last_lost_packet: u64,
    peer_una: u64,
    peer_window: u32,
    peer_window_max: u32,
    peer_window_known: bool,
    grant_all: bool,
    probe_at: Option<u64>,
    probe_interval_us: u64,
    probe_due: bool,

    rcv_next: u64,
    reorder: BTreeMap<u64, Received>,
    reorder_bytes: usize,
    recv_streams: BTreeMap<u32, RecvStream>,
    unread_segments: usize,
    ready_bytes: usize,
    rcv_tail: (u32, u64),
    events: VecDeque<StreamEvent>,
    history: VecDeque<Received>,
    history_bytes: usize,
    pending_parity: VecDeque<PendingParity>,
    parity_dirty: bool,
    parity_seen_at: Option<u64>,
    received: VecDeque<(u64, u64, u32)>,
    acks_sent: u32,
    largest_received: Option<u64>,
    largest_received_at: u64,
    late_packets: [u64; MAX_LATE_PACKETS],
    late_packet_count: usize,
    ack_pending: bool,
    ack_deadline: u64,
    unacked_packets: u32,
    arrival_gap_us: u64,
    last_arrival_at: u64,
    last_data_at: u64,
    recent_arrivals: [(u64, u64); RECENT_ARRIVALS],
    recent_cursor: usize,
    late_arrival_us: u64,
    late_arrival_ppm: u32,
}

impl Connection {
    pub fn new(config: Config, now_us: u64) -> Self {
        Self::with_overhead(config, now_us, 0)
    }

    pub(crate) fn with_overhead(config: Config, now_us: u64, overhead: usize) -> Self {
        assert!(config.send_limit() > overhead + wire::PACKET_HEADER_LEN + wire::PARITY_HEADER_LEN, "max_packet_size too small");
        assert!(config.max_packet_size <= u16::MAX as usize, "max_packet_size too large");
        assert!(config.send_window > 0 && config.recv_window > 0, "windows must be positive");
        assert!(config.recv_window < 1 << (wire::PARITY_FIRST_BITS - 1), "recv_window exceeds the wire format");
        assert!(config.reorder_threshold > 0, "reorder_threshold must be positive");
        let max_segment = config.send_limit() - overhead - wire::PACKET_HEADER_LEN - wire::PARITY_HEADER_LEN;
        let max_recv_segment = config.max_packet_size - overhead - wire::PACKET_HEADER_LEN - wire::PARITY_HEADER_LEN;
        let rtt = RttEstimator::new(config.initial_rto_us, config.min_rto_us, config.max_rto_us, config.ack_delay_us);
        let packet_size = config.send_limit() as u64;
        let max_cwnd = config.send_window as u64 * packet_size;
        let fast = config.recovery_policy == RecoveryPolicy::Fast;
        let initial_segments = if fast { 128 } else { INITIAL_CWND_SEGMENTS };
        let mut congestion = Bbr::new(
            (initial_segments * packet_size).min(max_cwnd),
            (MIN_CWND_SEGMENTS * packet_size).min(max_cwnd),
            max_cwnd,
            if fast { Some(16_000_000) } else { None },
            config.recovery_policy != RecoveryPolicy::Lean,
        );
        if config.bandwidth_share == BandwidthShare::Fair {
            congestion.set_fair_share(config.send_limit() as u64);
        }
        let (sequence, packet) = (config.initial_sequence, config.initial_packet_number);
        let send_packet_size = config.send_limit();
        let mut connection = Self {
            send_packet_size,
            overhead,
            max_segment,
            max_recv_segment,
            rtt,
            congestion,
            stats: Stats::default(),
            dead: false,
            last_heard: now_us,
            spare_buffers: Vec::new(),
            segments: VecDeque::new(),
            snd_una: sequence,
            snd_sent: sequence,
            send_buffered: 0,
            send_streams: BTreeMap::from([(DEFAULT_STREAM, SendStream::new(Priority::Normal, 0))]),
            scheduler: Scheduler::default(),
            progress_at: 0,
            next_stream_id: DEFAULT_STREAM + 1,
            mixed_traffic: false,
            last_interactive_at: None,
            last_other_at: None,
            urgent_round_at: 0,
            urgent_round_bytes: 0,
            tail_stream: (DEFAULT_STREAM, 0),
            retransmit: BTreeSet::new(),
            duplicates: VecDeque::new(),
            parity_pending: 0,
            parity_target: 0,
            parity_symbol: 0,
            parity_flush_at: 0,
            parity_group_number: 1,
            parity_sent_at: [None; PARITY_RECORDS],
            sent: VecDeque::new(),
            lost: VecDeque::new(),
            packet_threshold: config.reorder_threshold,
            reorder_delay_us: 0,
            reorder_decay_at: now_us,
            next_packet: packet,
            largest_acked: None,
            largest_acked_sent_at: 0,
            in_flight: 0,
            bytes_in_flight: 0,
            delivered: 0,
            delivered_at: now_us,
            first_sent_at: now_us,
            consecutive_timeouts: 0,
            last_timeout_at: 0,
            timeouts_held_until: 0,
            loss_ppm: 0,
            loss_samples: 0,
            late_ppm: 0,
            jitter_late_ppm: 0,
            jitter_parity_ppm: 0,
            jitter_parity_round: 0,
            jitter_parity_ceiling: 1_000_000,
            bundle_until: 0,
            parity_floor_until: 0,
            lost_run_ppm: 0,
            last_lost_packet: 0,
            peer_una: sequence,
            peer_window: Self::initial_window(&config),
            peer_window_max: Self::initial_window(&config),
            peer_window_known: false,
            grant_all: false,
            probe_at: None,
            probe_interval_us: config.probe_initial_us,
            probe_due: false,
            rcv_next: sequence,
            reorder: BTreeMap::new(),
            reorder_bytes: 0,
            recv_streams: BTreeMap::from([(DEFAULT_STREAM, RecvStream::new(0))]),
            unread_segments: 0,
            ready_bytes: 0,
            rcv_tail: (DEFAULT_STREAM, 0),
            events: VecDeque::new(),
            history: VecDeque::new(),
            history_bytes: 0,
            pending_parity: VecDeque::new(),
            parity_dirty: false,
            parity_seen_at: None,
            received: VecDeque::new(),
            largest_received: None,
            acks_sent: 0,
            largest_received_at: now_us,
            late_packets: [0; MAX_LATE_PACKETS],
            late_packet_count: 0,
            ack_pending: false,
            ack_deadline: 0,
            unacked_packets: 0,
            arrival_gap_us: u64::MAX,
            last_arrival_at: 0,
            last_data_at: 0,
            recent_arrivals: [(0, 0); RECENT_ARRIVALS],
            recent_cursor: 0,
            late_arrival_us: 0,
            late_arrival_ppm: 0,
            config,
        };
        connection.anchor_clock(now_us);
        connection
    }

    pub fn is_dead(&self) -> bool {
        self.dead
    }

    pub fn stats(&self) -> Stats {
        Stats {
            acknowledged_bytes: self.delivered,
            srtt_us: self.rtt.srtt_us(),
            min_rtt_us: self.congestion.min_rtt_us(),
            bandwidth: self.congestion.bandwidth_estimate(),
            random_loss_ppm: self.congestion.random_loss_ppm(),
            rate_cap: self.congestion.rate_cap(),
            rate_limits_found: self.congestion.rate_limits_found(),
            pacing_rate: self.congestion.pacing_rate_estimate(),
            ..self.stats
        }
    }

    pub fn buffered_bytes(&self) -> usize {
        self.send_buffered + self.reorder_bytes + self.ready_bytes + self.history_bytes
    }

    pub fn check_invariants(&self) {
        let flying = self.segments.iter().filter(|segment| segment.in_flight).count() as u32;
        assert_eq!(self.in_flight, flying, "in_flight counter");
        let buffered: usize = self.segments.iter().map(|segment| segment.data.len()).sum();
        let pending: usize = self.send_streams.values().map(|stream| stream.pending.len()).sum();
        assert_eq!(self.send_buffered, buffered + pending, "send buffer accounting");
        for (&id, stream) in &self.send_streams {
            let unacked: usize = self.segments.iter().filter(|segment| segment.stream == id).map(|segment| segment.data.len()).sum();
            assert_eq!(stream.unacked, unacked, "stream {id} send accounting");
            let outstanding: usize = self.segments.iter().filter(|segment| segment.stream == id && !segment.acked).map(|segment| segment.data.len()).sum();
            assert_eq!(stream.outstanding, outstanding, "stream {id} unacknowledged accounting");
        }
        assert_eq!(self.segments.len() as u64, self.snd_sent - self.snd_una, "segment queue length");
        assert!(self.snd_una <= self.snd_sent, "send sequence order");
        assert_eq!(self.reorder_bytes, self.reorder.values().map(|entry| entry.body.len()).sum::<usize>(), "reorder accounting");
        let ready: usize = self.recv_streams.values().flat_map(|stream| stream.ready.iter()).map(Vec::len).sum();
        let offsets: usize = self.recv_streams.values().map(|stream| stream.ready_offset).sum();
        assert_eq!(self.ready_bytes, ready - offsets, "ready accounting");
        assert_eq!(self.unread_segments, self.recv_streams.values().map(|stream| stream.ready.len()).sum::<usize>(), "unread accounting");
        assert_eq!(self.history_bytes, self.history.iter().map(|entry| entry.body.len()).sum::<usize>(), "history accounting");
        assert!(self.send_streams.len() <= self.config.max_streams as usize, "send stream bound");
        assert!(self.recv_streams.len() <= self.config.max_streams as usize, "receive stream bound");
        assert!(self.recv_streams.values().all(|stream| stream.waiting.len() <= self.config.recv_window as usize), "out of order stream bound");
        assert!(self.history.len() <= MAX_HISTORY_SEGMENTS, "history bound");
        assert!(self.pending_parity.len() <= MAX_PENDING_PARITY, "pending parity bound");
        assert!(self.reorder.keys().all(|&sn| sn > self.rcv_next), "reorder holds delivered data");
        let bytes: u64 = self.sent.iter().map(|packet| packet.bytes as u64).sum();
        assert_eq!(self.bytes_in_flight, bytes, "bytes in flight");
        assert!(
            self.sent.iter().zip(self.sent.iter().skip(1)).all(|(a, b)| a.number < b.number && a.sent_at <= b.sent_at),
            "sent order"
        );
        assert!(self.lost.iter().zip(self.lost.iter().skip(1)).all(|(a, b)| a.packet.number < b.packet.number), "lost packet order");
    }

    pub fn has_unacked_data(&self) -> bool {
        !self.segments.is_empty() || self.send_streams.values().any(SendStream::has_data)
    }

    fn take_buffer(&mut self) -> Vec<u8> {
        self.spare_buffers.pop().unwrap_or_else(|| Vec::with_capacity(self.max_segment))
    }

    fn recycle_buffer(&mut self, mut buffer: Vec<u8>) {
        if self.spare_buffers.len() < MAX_SPARE_BUFFERS {
            buffer.clear();
            self.spare_buffers.push(buffer);
        }
    }

    pub fn send(&mut self, now_us: u64, data: &[u8]) -> usize {
        self.send_stream(now_us, DEFAULT_STREAM, data)
    }

    pub fn open_stream(&mut self, priority: Priority) -> Option<u32> {
        if self.send_streams.len() >= self.config.max_streams as usize || self.max_segment <= STREAM_HEADER_LEN {
            return None;
        }
        let id = self.next_stream_id;
        self.next_stream_id = id.checked_add(1)?;
        self.send_streams.insert(id, SendStream::new(priority, Self::initial_window(&self.config) as u64));
        Some(id)
    }

    pub fn set_priority(&mut self, stream: u32, priority: Priority) -> bool {
        self.send_streams.get_mut(&stream).map(|state| state.priority = priority).is_some()
    }

    fn stream_send_buffer(&self) -> usize {
        let cap = self.config.send_buffer_bytes;
        (self.congestion.cwnd() as usize).saturating_mul(SEND_BUFFER_CWNDS).clamp(cap.min(SEND_BUFFER_FLOOR), cap)
    }

    fn shared_buffer_used(&self, priority: Priority, per_stream: usize) -> usize {
        if priority.is_lowest() {
            return self.send_buffered;
        }
        let lower: usize = self.send_streams.values()
            .filter(|state| state.priority.is_lower_than(priority))
            .map(|state| state.pending.len() + state.unacked)
            .sum();
        let lower_limit = per_stream.saturating_mul(MAX_SEND_BUFFERS).saturating_sub(per_stream / PRIORITY_BUFFER_RESERVE_DIVISOR);
        self.send_buffered.saturating_sub(lower) + lower.min(lower_limit)
    }

    pub fn send_stream(&mut self, now_us: u64, stream: u32, data: &[u8]) -> usize {
        if self.dead || data.is_empty() {
            return 0;
        }
        let was_runnable = self.has_runnable_payload();
        if !self.has_unacked_data() {
            self.last_heard = now_us;
        }
        if !self.bytes_waiting() {
            self.progress_at = now_us;
        }
        let per_stream = self.stream_send_buffer();
        let Some(priority) = self.send_streams.get(&stream).filter(|state| !state.finishing).map(|state| state.priority) else { return 0 };
        let total_room = per_stream.saturating_mul(MAX_SEND_BUFFERS).saturating_sub(self.shared_buffer_used(priority, per_stream));
        let max_segment = self.max_segment;
        let Some(state) = self.send_streams.get_mut(&stream) else { return 0 };
        let own = state.pending.len() + state.unacked;
        let total_room = if own == 0 { total_room.max(max_segment) } else { total_room };
        let room = per_stream.saturating_sub(own).min(total_room);
        let accepted = data.len().min(room);
        if !state.waiting() && accepted > 0 {
            state.progress_at = now_us;
        }
        state.pending.extend(&data[..accepted]);
        self.send_buffered += accepted;
        if accepted > 0 {
            self.reset_stall_clock_on_runnable_transition(now_us, was_runnable);
        }
        accepted
    }

    fn capped_packet_size(&self) -> usize {
        (self.max_segment + self.overhead + wire::PACKET_HEADER_LEN + wire::PARITY_HEADER_LEN).min(self.send_packet_size)
    }

    fn has_capped_in_flight(&self) -> bool {
        if self.in_flight == 0 {
            return false;
        }
        if self.capped_packet_size() == self.send_packet_size {
            return true;
        }
        self.segments.iter().any(|segment| segment.in_flight && segment.data.len() <= self.max_segment)
    }

    fn reset_stall_clock_when_work_starts(&mut self, now_us: u64) {
        if !self.has_capped_in_flight() {
            self.progress_at = now_us;
        }
    }

    fn reset_stall_clock_on_runnable_transition(&mut self, now_us: u64, was_runnable: bool) {
        if !was_runnable && self.has_runnable_payload() {
            self.reset_stall_clock_when_work_starts(now_us);
        }
    }

    pub fn stream_buffered(&self, stream: u32) -> usize {
        self.send_streams.get(&stream).map_or(0, |state| state.pending.len() + state.unacked)
    }

    pub fn stream_progress(&self, now_us: u64, stream: u32) -> Option<StreamProgress> {
        let state = self.send_streams.get(&stream)?;
        let buffered = state.pending.len() + state.unacked;
        Some(StreamProgress { acked_bytes: state.acked, buffered, stalled_us: if state.waiting() { now_us.saturating_sub(state.progress_at) } else { 0 } })
    }

    fn bytes_waiting(&self) -> bool {
        self.send_streams.values().any(SendStream::waiting)
    }

    pub fn send_progress(&self, now_us: u64) -> SendProgress {
        let mut queued = [0usize; PRIORITY_LEVELS];
        for state in self.send_streams.values() {
            queued[state.priority.value() as usize] += state.pending.len() + state.unacked;
        }
        let transport_waiting = self.has_capped_in_flight() || self.has_runnable_payload();
        let stalled_us = if transport_waiting { now_us.saturating_sub(self.progress_at) } else { 0 };
        SendProgress { queued, stalled_us }
    }

    pub fn abandon_stream(&mut self, stream: u32) -> Option<usize> {
        if stream == DEFAULT_STREAM {
            return None;
        }
        let state = self.send_streams.get_mut(&stream).filter(|state| !state.fin_sent)?;
        let dropped = state.pending.len();
        state.pending.clear();
        state.finishing = true;
        self.send_buffered -= dropped;
        Some(dropped)
    }

    pub fn finish_stream(&mut self, stream: u32) -> bool {
        if stream == DEFAULT_STREAM {
            return false;
        }
        self.send_streams.get_mut(&stream).map(|state| state.finishing = true).is_some()
    }

    pub fn has_unread(&self) -> bool {
        self.ready_bytes > 0 || !self.events.is_empty()
    }

    pub fn poll_event(&mut self) -> Option<StreamEvent> {
        self.events.pop_front()
    }

    fn push_event(&mut self, event: StreamEvent) {
        if self.events.len() < self.config.max_streams as usize * 4 {
            self.events.push_back(event);
        }
    }

    pub fn recv(&mut self, now_us: u64, out: &mut [u8]) -> usize {
        self.recv_stream(now_us, DEFAULT_STREAM, out)
    }

    pub fn recv_stream(&mut self, now_us: u64, stream: u32, out: &mut [u8]) -> usize {
        let window_before = self.advertised_window();
        let Self { recv_streams, spare_buffers, ready_bytes, unread_segments, .. } = self;
        let Some(state) = recv_streams.get_mut(&stream) else { return 0 };
        let mut written = 0;
        while written < out.len() {
            let Some(front) = state.ready.front() else { break };
            let available = &front[state.ready_offset..];
            let take = available.len().min(out.len() - written);
            out[written..written + take].copy_from_slice(&available[..take]);
            written += take;
            state.ready_offset += take;
            *ready_bytes -= take;
            if state.ready_offset == front.len() {
                state.ready_offset = 0;
                state.consumed += 1;
                *unread_segments -= 1;
                if let Some(mut buffer) = state.ready.pop_front()
                    && spare_buffers.len() < MAX_SPARE_BUFFERS
                {
                    buffer.clear();
                    spare_buffers.push(buffer);
                }
            }
        }
        if stream == DEFAULT_STREAM {
            let half = self.config.recv_window / 2;
            let window_after = self.advertised_window();
            if (window_before == 0 && window_after > 0) || (window_before < half && window_after >= half) {
                self.request_ack(now_us);
            }
        } else {
            self.grant_credit(now_us, stream);
            self.close_if_drained(stream);
        }
        written
    }

    fn grant_credit(&mut self, now_us: u64, stream: u32) {
        let window = self.config.recv_window as u64;
        let Some(state) = self.recv_streams.get_mut(&stream) else { return };
        if state.fin_seq.is_none() && state.consumed + window >= state.granted_end + (window / GRANT_FRACTION).max(1) {
            state.granted_end = state.consumed + window;
            state.grant_repeats = GRANT_REPEATS;
            self.request_ack(now_us);
        }
    }

    fn close_if_drained(&mut self, stream: u32) {
        if stream != DEFAULT_STREAM && self.recv_streams.get(&stream).is_some_and(RecvStream::is_drained) {
            self.recv_streams.remove(&stream);
            self.push_event(StreamEvent::Finished(stream));
        }
    }

    fn retire_received(&mut self, entry: Received) {
        if self.parity_seen_at.is_none_or(|at| at + PARITY_HISTORY_US < self.last_heard) {
            while let Some(old) = self.history.pop_front() {
                self.history_bytes -= old.body.len();
                self.recycle_buffer(old.body);
            }
            self.recycle_buffer(entry.body);
            return;
        }
        self.history_bytes += entry.body.len();
        self.history.push_back(entry);
        if self.history.len() > MAX_HISTORY_SEGMENTS
            && let Some(old) = self.history.pop_front()
        {
            self.history_bytes -= old.body.len();
            self.recycle_buffer(old.body);
        }
    }

    fn received_segment(&self, sn: u64) -> Option<(&[u8], bool)> {
        let entry = if sn >= self.rcv_next {
            self.reorder.get(&sn)
        } else {
            let index = (sn + self.history.len() as u64).checked_sub(self.rcv_next)?;
            self.history.get(index as usize)
        };
        entry.map(|entry| (entry.body.as_slice(), entry.headed))
    }

    fn try_recover(&mut self) {
        while self.recover_once() {}
    }

    fn recover_once(&mut self) -> bool {
        let mut holes = [0u64; MAX_UNKNOWNS];
        let mut hole_count = 0;
        let mut index = 0;
        while index < self.pending_parity.len() {
            let (first, end) = (self.pending_parity[index].first, self.pending_parity[index].end());
            let mut useful = first >= self.rcv_next || self.received_segment(first).is_some();
            let mut missing = false;
            for sn in first.max(self.rcv_next)..end {
                if !useful {
                    break;
                }
                if self.reorder.contains_key(&sn) {
                    continue;
                }
                missing = true;
                if hole_count < MAX_UNKNOWNS && !holes[..hole_count].contains(&sn) {
                    holes[hole_count] = sn;
                    hole_count += 1;
                }
            }
            useful &= missing;
            if useful {
                index += 1;
            } else if let Some(parity) = self.pending_parity.remove(index) {
                self.recycle_buffer(parity.data);
            }
        }
        hole_count > 0 && self.rebuild_segments(&holes[..hole_count])
    }

    fn rebuild_segments(&mut self, holes: &[u64]) -> bool {
        let symbols = self.pending_parity.len();
        let mut rows = [[0u8; MAX_UNKNOWNS]; MAX_UNKNOWNS];
        let mut combination = [[0u8; MAX_UNKNOWNS]; MAX_UNKNOWNS];
        for (row, parity) in self.pending_parity.iter().enumerate() {
            combination[row][row] = 1;
            for (column, &sn) in holes.iter().enumerate() {
                if (parity.first..parity.end()).contains(&sn) {
                    rows[row][column] = parity::coefficient(parity.symbol, sn);
                }
            }
        }
        let pivots = parity::reduce(&mut rows, &mut combination, symbols, holes.len());
        if pivots.iter().all(Option::is_none) {
            return false;
        }
        let recovered_before = self.stats.recovered_segments;
        let mut known: [Option<(Vec<u8>, u16)>; MAX_UNKNOWNS] = [const { None }; MAX_UNKNOWNS];
        for &pivot in &pivots {
            let Some(pivot) = pivot else { continue };
            for row in 0..symbols {
                if combination[pivot as usize][row] != 0 && known[row].is_none() {
                    known[row] = self.known_part(row, holes);
                }
            }
        }
        for (column, &pivot) in pivots.iter().enumerate() {
            let Some(pivot) = pivot else { continue };
            let mut restored = self.take_buffer();
            let mut length = 0u16;
            let mut complete = true;
            for row in 0..symbols {
                let factor = combination[pivot as usize][row];
                if factor == 0 {
                    continue;
                }
                match &known[row] {
                    Some((data, known_length)) => {
                        parity::add_scaled(&mut restored, data, factor);
                        length ^= parity::scale_length(*known_length, factor);
                    }
                    None => complete = false,
                }
            }
            let headed = length & HEADED_LENGTH_BIT != 0;
            let length = (length & !HEADED_LENGTH_BIT) as usize;
            let sn = holes[column];
            let sized = length > 0 && length <= restored.len() && length <= self.max_recv_segment && (!headed || length >= STREAM_HEADER_LEN);
            if complete && sized && self.accept_segment(sn, &restored[..length], headed) {
                self.stats.recovered_segments += 1;
            }
            self.recycle_buffer(restored);
        }
        for known in known.into_iter().flatten() {
            self.recycle_buffer(known.0);
        }
        self.stats.recovered_segments > recovered_before
    }

    fn known_part(&mut self, row: usize, holes: &[u64]) -> Option<(Vec<u8>, u16)> {
        let mut data = self.take_buffer();
        let parity = &self.pending_parity[row];
        data.extend_from_slice(&parity.data);
        let mut length = parity.length;
        for sn in parity.first..parity.end() {
            if holes.contains(&sn) {
                continue;
            }
            let Some((segment, headed)) = self.received_segment(sn) else {
                self.recycle_buffer(data);
                return None;
            };
            let factor = parity::coefficient(parity.symbol, sn);
            length ^= parity::scale_length(coded_length(segment.len(), headed), factor);
            parity::add_scaled(&mut data, segment, factor);
        }
        Some((data, length))
    }

    fn on_parity(&mut self, now_us: u64, first: u64, count: u8, symbol: u8, length: u16, payload: &[u8]) {
        self.parity_seen_at = Some(now_us);
        if first + count as u64 <= self.rcv_next || self.pending_parity.iter().any(|parity| parity.first == first && parity.symbol == symbol) {
            return;
        }
        if self.pending_parity.len() == MAX_PENDING_PARITY
            && let Some(old) = self.pending_parity.pop_front()
        {
            self.recycle_buffer(old.data);
        }
        let mut data = self.take_buffer();
        data.extend_from_slice(payload);
        self.pending_parity.push_back(PendingParity { first, count, symbol, length, data });
        self.parity_dirty = true;
    }

    fn initial_window(config: &Config) -> u32 {
        config.recv_window.min(LEGACY_WINDOW)
    }

    fn send_window_now(&self) -> u32 {
        self.config.send_window.min(self.peer_window_max)
    }

    fn advertised_window(&self) -> u32 {
        let unread = self.recv_streams.get(&DEFAULT_STREAM).map_or(0, |stream| stream.ready.len());
        self.config.recv_window.saturating_sub(unread as u32)
    }

    fn request_ack(&mut self, now_us: u64) {
        self.ack_pending = true;
        self.ack_deadline = now_us;
    }

    fn schedule_ack(&mut self, deadline: u64) {
        self.ack_deadline = if self.ack_pending { self.ack_deadline.min(deadline) } else { deadline };
        self.ack_pending = true;
    }

    pub fn on_packet(&mut self, now_us: u64, packet: &[u8]) -> Result<(), PacketError> {
        self.on_packet_numbered(now_us, None, packet)
    }

    pub(crate) fn on_packet_numbered(&mut self, now_us: u64, number: Option<u64>, packet: &[u8]) -> Result<(), PacketError> {
        if self.dead {
            return Err(PacketError::Dead);
        }
        let result = self.process_packet(now_us, number, packet);
        if result.is_err() {
            self.stats.rejected_packets += 1;
        }
        result
    }

    pub(crate) fn ping(&mut self) {
        if !self.dead {
            self.probe_due = true;
        }
    }

    pub(crate) fn ping_pending(&self) -> bool {
        self.probe_due
    }

    pub(crate) fn expected_packet_number(&self) -> u64 {
        self.largest_received.map_or(self.config.initial_packet_number, |value| value + 1)
    }

    pub(crate) fn last_packet_number(&self) -> u64 {
        self.next_packet - 1
    }

    pub(crate) fn take_packet_number(&mut self, wire_bytes: usize) -> u64 {
        let number = self.next_packet;
        self.next_packet += 1;
        self.stats.packets_sent += 1;
        self.stats.wire_bytes_sent += wire_bytes as u64;
        number
    }

    pub(crate) fn on_probe_received(&mut self, wire_bytes: usize) {
        self.stats.packets_received += 1;
        self.stats.wire_bytes_received += wire_bytes as u64;
    }

    pub(crate) fn last_heard(&self) -> u64 {
        self.last_heard
    }

    pub(crate) fn last_data_at(&self) -> u64 {
        self.last_data_at
    }

    pub(crate) fn bytes_in_flight(&self) -> u64 {
        self.bytes_in_flight
    }

    pub(crate) fn srtt_us(&self) -> u64 {
        self.rtt.srtt_us()
    }

    pub(crate) fn timeouts_in_a_row(&self) -> u32 {
        self.consecutive_timeouts
    }

    pub(crate) fn on_path_change(&mut self, now_us: u64) {
        self.requeue_in_flight();
        self.progress_at = now_us;
        for state in self.send_streams.values_mut() {
            if state.waiting() {
                state.progress_at = now_us;
            }
        }
        self.lost.clear();
        self.rtt = RttEstimator::new(self.config.initial_rto_us, self.config.min_rto_us, self.config.max_rto_us, self.config.ack_delay_us);
        self.congestion.restart();
        self.packet_threshold = self.config.reorder_threshold;
        self.reorder_delay_us = 0;
        self.reorder_decay_at = now_us;
        self.consecutive_timeouts = 0;
        self.loss_ppm = 0;
        self.loss_samples = 0;
        self.late_ppm = 0;
        self.jitter_late_ppm = 0;
        self.jitter_parity_ppm = 0;
        self.jitter_parity_round = 0;
        self.jitter_parity_ceiling = 1_000_000;
        self.bundle_until = 0;
        self.parity_floor_until = 0;
        self.lost_run_ppm = 0;
        self.arrival_gap_us = u64::MAX;
        self.late_arrival_us = 0;
        self.late_arrival_ppm = 0;
        self.delivered_at = now_us;
        self.first_sent_at = now_us;
    }

    pub(crate) fn on_port_change(&mut self) {
        self.requeue_in_flight();
        self.consecutive_timeouts = 0;
    }

    pub(crate) fn ack_now(&mut self, now_us: u64) {
        self.request_ack(now_us);
    }

    fn requeue_in_flight(&mut self) {
        while let Some(packet) = self.sent.pop_front() {
            self.bytes_in_flight -= packet.bytes as u64;
            for &sn in &packet.segments[..packet.segment_count as usize] {
                let Some(segment) = self.segment_mut(sn) else { continue };
                if segment.acked {
                    continue;
                }
                segment.in_flight = false;
                let urgent = segment.urgent;
                self.in_flight -= 1;
                self.retransmit.insert((!urgent, sn));
            }
        }
    }

    pub(crate) fn reset_clock(&mut self, now_us: u64) {
        debug_assert!(self.stats.packets_sent == 0 && self.stats.packets_received == 0);
        self.anchor_clock(now_us);
    }

    fn anchor_clock(&mut self, now_us: u64) {
        self.last_heard = now_us;
        self.reorder_decay_at = now_us;
        self.delivered_at = now_us;
        self.first_sent_at = now_us;
        self.largest_received_at = now_us;
        self.last_arrival_at = now_us;
        self.largest_acked_sent_at = now_us;
    }

    fn process_packet(&mut self, now_us: u64, known_number: Option<u64>, packet: &[u8]) -> Result<(), PacketError> {
        let (truncated, eager_ack) = wire::parse_header(packet).ok_or(PacketError::Malformed)?;

        let mut pos = wire::PACKET_HEADER_LEN;
        if pos == packet.len() {
            return Err(PacketError::Malformed);
        }
        while pos < packet.len() {
            match wire::parse_frame(packet, &mut pos).ok_or(PacketError::Malformed)? {
                Frame::Ack(ack) => self.validate_ack(&ack)?,
                Frame::Data { payload, .. } | Frame::Parity { payload, .. } if payload.len() > self.max_recv_segment => {
                    return Err(PacketError::Malformed);
                }
                _ => {}
            }
        }

        let number = known_number.unwrap_or_else(|| wire::expand(truncated, self.expected_packet_number(), wire::PACKET_NUMBER_BITS));
        self.stats.packets_received += 1;
        self.stats.wire_bytes_received += (packet.len() + self.overhead) as u64;
        self.last_heard = now_us;

        if self.is_duplicate(number) {
            self.stats.duplicate_packets += 1;
            self.request_ack(now_us);
            return Ok(());
        }

        let mut ack_eliciting = false;
        let mut carries_data = false;
        let mut urgent = false;
        let mut accepted = true;
        let rcv_next_before = self.rcv_next;
        let mut pos = wire::PACKET_HEADER_LEN;
        while pos < packet.len() {
            match wire::parse_frame(packet, &mut pos).ok_or(PacketError::Malformed)? {
                Frame::Data { sn, payload, headed } => {
                    ack_eliciting = true;
                    carries_data = true;
                    accepted &= self.accept_segment(wire::expand(sn, self.rcv_next, wire::SEQUENCE_BITS), payload, headed);
                }
                Frame::Ack(ack) => self.apply_ack(now_us, &ack),
                Frame::Ping => {
                    ack_eliciting = true;
                    urgent = true;
                    for state in self.recv_streams.values_mut() {
                        state.grant_repeats = state.grant_repeats.max(1);
                    }
                    self.grant_all = true;
                }
                Frame::Credit { stream, end } => {
                    let was_runnable = self.has_runnable_payload();
                    let mut runnable = false;
                    if let Some(state) = self.send_streams.get_mut(&stream) {
                        let credit_end = state.credit_end.max(wire::expand(end, state.credit_end, wire::SEQUENCE_BITS));
                        if credit_end > state.credit_end {
                            state.credit_end = credit_end;
                            runnable = state.has_data();
                            if runnable { state.progress_at = now_us; }
                        }
                    }
                    if runnable { self.reset_stall_clock_on_runnable_transition(now_us, was_runnable); }
                }
                Frame::Parity { first, count, index, length, payload } => {
                    ack_eliciting = true;
                    carries_data = true;
                    self.on_parity(now_us, wire::expand(first, self.rcv_next, wire::PARITY_FIRST_BITS), count, index, length, payload);
                }
            }
        }
        if core::mem::take(&mut self.parity_dirty) {
            self.try_recover();
        }
        if carries_data {
            self.last_data_at = now_us;
        }
        if !accepted {
            self.request_ack(now_us);
            return Ok(());
        }

        urgent |= self.rcv_next > rcv_next_before + 1;
        let in_order = self.largest_received.is_none_or(|value| number == value + 1);
        let arrived_late = self.largest_received.is_some_and(|value| number < value);
        if arrived_late {
            let first_after = self.recent_arrivals.iter().filter(|&&(n, at)| n > number && at > 0).map(|&(_, at)| at).min();
            let lateness = first_after.map_or(0, |at| now_us.saturating_sub(at));
            self.late_arrival_us = (self.late_arrival_us * 7 + lateness) / 8;
        }
        self.recent_arrivals[self.recent_cursor] = (number, now_us);
        self.recent_cursor = (self.recent_cursor + 1) % RECENT_ARRIVALS;
        let sample = if arrived_late { 1_000_000 } else { 0 };
        self.late_arrival_ppm = self.late_arrival_ppm - self.late_arrival_ppm / LOSS_SMOOTHING + sample / LOSS_SMOOTHING;
        if arrived_late && self.late_packet_count < MAX_LATE_PACKETS {
            self.late_packets[self.late_packet_count] = number;
            self.late_packet_count += 1;
        }
        self.record_received(number);
        if self.largest_received.is_none_or(|value| number > value) {
            self.largest_received = Some(number);
            self.largest_received_at = now_us;
        }
        if ack_eliciting {
            let gap = now_us.saturating_sub(self.last_arrival_at);
            self.arrival_gap_us = if self.last_arrival_at == 0 || self.arrival_gap_us == u64::MAX { gap } else { (self.arrival_gap_us * 7 + gap) / 8 };
            self.last_arrival_at = now_us;
            self.unacked_packets += 1;
            let jittery = self.late_arrival_ppm >= JITTERY_LATE_PPM && self.late_arrival_us >= JITTERY_LATE_US;
            let every = if self.arrival_gap_us < FAST_ARRIVAL_GAP_US || jittery || eager_ack { 1 } else { self.config.ack_every };
            if urgent || self.unacked_packets >= every {
                self.request_ack(now_us);
            } else if !in_order {
                self.schedule_ack(now_us + REORDER_ACK_DELAY_US);
            } else {
                self.schedule_ack(now_us + self.config.ack_delay_us);
            }
        }
        Ok(())
    }

    fn validate_ack(&self, ack: &wire::AckFrame<'_>) -> Result<(), PacketError> {
        let expected = self.next_packet.saturating_sub(1);
        let largest = wire::expand(ack.largest, expected, wire::ACK_NUMBER_BITS);
        if largest >= self.next_packet {
            return Err(PacketError::InvalidAck);
        }
        if wire::expand(ack.una, self.snd_una, wire::ACK_NUMBER_BITS) > self.snd_sent {
            return Err(PacketError::InvalidAck);
        }
        if ack.first_run as u64 > largest + 1 {
            return Err(PacketError::InvalidAck);
        }
        let mut low = largest + 1 - ack.first_run as u64;
        for (gap, run) in ack.ranges() {
            let span = gap as u64 + run as u64;
            if gap == 0 || run == 0 || span > low {
                return Err(PacketError::InvalidAck);
            }
            low -= span;
        }
        Ok(())
    }

    pub(crate) fn effective_send_limit(&self) -> usize {
        self.send_packet_size
    }

    pub(crate) fn try_set_send_packet_size(&mut self, size: usize) -> bool {
        let min_limit = self.overhead + wire::PACKET_HEADER_LEN + wire::PARITY_HEADER_LEN + 64;
        let target = size.clamp(min_limit, self.config.send_limit());
        if target == self.send_packet_size {
            self.max_segment = target - self.overhead - wire::PACKET_HEADER_LEN - wire::PARITY_HEADER_LEN;
            return true;
        }
        let new_max_segment = target - self.overhead - wire::PACKET_HEADER_LEN - wire::PARITY_HEADER_LEN;
        if target < self.send_packet_size && self.segments.iter().any(|segment| segment.data.len() > new_max_segment) {
            self.max_segment = new_max_segment;
            self.parity_pending = 0;
            self.parity_target = 0;
            return false;
        }
        if target < self.send_packet_size && self.parity_pending > 0 {
            self.parity_pending = 0;
            self.parity_target = 0;
        }
        self.send_packet_size = target;
        self.max_segment = new_max_segment;
        self.congestion.set_max_cwnd(self.send_window_now() as u64 * target as u64);
        if self.config.bandwidth_share == BandwidthShare::Fair {
            self.congestion.set_fair_share(target as u64);
        }
        true
    }

    fn apply_ack(&mut self, now_us: u64, ack: &wire::AckFrame<'_>) {
        if !self.peer_window_known || ack.window > self.peer_window_max {
            self.peer_window_known = true;
            self.peer_window_max = self.peer_window_max.max(ack.window);
            self.congestion.set_max_cwnd(self.send_window_now() as u64 * self.send_packet_size as u64);
        }
        let largest = wire::expand(ack.largest, self.next_packet.saturating_sub(1), wire::ACK_NUMBER_BITS);
        let late_sample = (self.rtt.srtt_us() > 0)
            .then(|| self.lost.binary_search_by_key(&largest, |lost| lost.packet.number).ok())
            .flatten()
            .map(|index| self.lost[index].packet.sent_at)
            .filter(|_| self.largest_acked.is_none_or(|value| largest > value));
        let mut newest = None;
        let mut high = largest;
        let mut low = high + 1 - ack.first_run as u64;
        self.ack_packets(now_us, low, high, &mut newest);
        self.ack_lost_packets(now_us, low, high);
        for (gap, run) in ack.ranges() {
            high = low - gap as u64 - 1;
            low = high + 1 - run as u64;
            self.ack_packets(now_us, low, high, &mut newest);
            self.ack_lost_packets(now_us, low, high);
        }

        if let Some(packet) = newest {
            self.largest_acked_sent_at = self.largest_acked_sent_at.max(packet.sent_at);
            self.consecutive_timeouts = 0;
            let elapsed = now_us.saturating_sub(packet.sent_at);
            let rtt_us = elapsed.saturating_sub(ack.delay_us.min(elapsed / 2));
            if self.largest_acked.is_none_or(|value| packet.number > value) {
                self.rtt.observe(rtt_us);
            }
            let send_elapsed = packet.sent_at.saturating_sub(packet.first_sent_at);
            let ack_elapsed = now_us.saturating_sub(packet.delivered_at);
            let interval = send_elapsed.max(ack_elapsed).max(1);
            let delivered = self.delivered.saturating_sub(packet.delivered);
            self.first_sent_at = packet.sent_at;
            let sample = RateSample {
                delivery_rate: delivered.saturating_mul(1_000_000) / interval,
                rtt_us,
                prior_delivered: packet.delivered,
                app_limited: packet.app_limited,
                app_idle: packet.app_idle && !packet.tail,
                send_span_us: send_elapsed,
                train: packet.train,
            };
            self.congestion.on_ack(now_us, &sample, self.delivered, self.bytes_in_flight);
            self.adjust_jitter_parity();
        } else if let Some(sent_at) = late_sample {
            let elapsed = now_us.saturating_sub(sent_at);
            self.rtt.observe(elapsed.saturating_sub(ack.delay_us.min(elapsed / 2)));
        }
        if self.largest_acked.is_none_or(|value| largest > value) {
            self.largest_acked = Some(largest);
        }

        let una = wire::expand(ack.una, self.snd_una, wire::ACK_NUMBER_BITS);
        self.advance_una(una);
        let window_increased = ack.window > self.peer_window;
        self.peer_una = self.peer_una.max(una);
        self.peer_window = ack.window;
        if window_increased && self.send_streams.get(&DEFAULT_STREAM).is_some_and(SendStream::has_data) {
            self.progress_at = now_us;
            if let Some(state) = self.send_streams.get_mut(&DEFAULT_STREAM) { state.progress_at = now_us; }
        }
        self.retire_repaired_idle_packets(now_us);
        self.detect_losses(now_us);

        if !self.window_blocked() {
            self.probe_at = None;
            self.probe_due = false;
            self.probe_interval_us = self.config.probe_initial_us;
        }
    }

    fn retire_repaired_idle_packets(&mut self, now_us: u64) {
        if self.rtt.srtt_us() == 0 {
            return;
        }
        let mut index = 0;
        while index < self.sent.len() {
            let packet = self.sent[index];
            if now_us.saturating_sub(packet.sent_at) < self.rtt.loss_delay_us() {
                break;
            }
            let repaired = packet.app_idle && packet.segment_count > 0 && packet.segments[..packet.segment_count as usize].iter().all(|&sn| {
                sn < self.snd_una || self.segments.get((sn - self.snd_una) as usize).is_some_and(|segment| segment.acked)
            });
            if repaired {
                self.sent.remove(index);
                self.declare_lost(now_us, &packet);
            } else {
                index += 1;
            }
        }
    }

    fn ack_packets(&mut self, now_us: u64, low: u64, high: u64, newest: &mut Option<SentPacket>) {
        let start = self.sent.partition_point(|packet| packet.number < low);
        let end = self.sent.partition_point(|packet| packet.number <= high);
        for index in start..end {
            let packet = self.sent[index];
            self.bytes_in_flight -= packet.bytes as u64;
            self.delivered += packet.bytes as u64;
            self.delivered_at = now_us;
            self.observe_outcome(&packet, false);
            let late = self.is_slow(now_us, &packet) && self.largest_acked.is_some_and(|largest| packet.number + LATE_PACKET_DISTANCE <= largest);
            self.observe_lateness(late);
            let reordered = self.largest_acked.is_some_and(|largest| packet.number < largest);
            let delayed = now_us.saturating_sub(packet.sent_at) > self.congestion.min_rtt_us() + self.rtt.srtt_us() / 16;
            let sample = if reordered && delayed { 1_000_000 } else { 0 };
            self.jitter_late_ppm = self.jitter_late_ppm - self.jitter_late_ppm / LOSS_SMOOTHING + sample / LOSS_SMOOTHING;
            if newest.is_none_or(|value: SentPacket| packet.number > value.number) {
                *newest = Some(packet);
            }
            self.mark_packet_acked(&packet);
        }
        self.sent.drain(start..end);
    }

    fn ack_lost_packets(&mut self, now_us: u64, low: u64, high: u64) {
        let start = self.lost.partition_point(|lost| lost.packet.number < low);
        let end = self.lost.partition_point(|lost| lost.packet.number <= high);
        for index in start..end {
            let lost = self.lost[index];
            self.stats.spurious_losses += 1;
            if self.rtt.srtt_us() == 0 {
                self.rtt.observe(now_us.saturating_sub(lost.packet.sent_at));
            }
            self.congestion.undo_lost(lost.packet.bytes as u64);
            self.delivered += lost.packet.bytes as u64;
            self.delivered_at = now_us;
            self.consecutive_timeouts = 0;
            self.loss_ppm = self.loss_ppm.saturating_sub(1_000_000 / self.loss_samples.max(1));
            self.observe_lateness(self.is_slow(now_us, &lost.packet));
            if lost.packet.below_capacity && lost.packet.calm_trusted {
                self.congestion.undo_calm_loss();
            }
            if let Some(calm) = lost.packet.compared_phase() {
                self.congestion.undo_phase_loss(lost.packet.cycle, calm);
            }
            let late = now_us.saturating_sub(lost.declared_at);
            self.reorder_delay_us = self.reorder_delay_us.max(late + late / 4).min(self.rtt.srtt_us());
            let limit = (self.send_window_now() as u64 / 2).max(self.config.reorder_threshold);
            self.packet_threshold = self.packet_threshold.max(lost.distance + 1).min(limit);
            self.reorder_decay_at = now_us + REORDER_DECAY_RTTS * self.rtt.srtt_us();
            self.mark_packet_acked(&lost.packet);
        }
        self.lost.drain(start..end);
    }

    fn mark_packet_acked(&mut self, packet: &SentPacket) {
        for &sn in &packet.segments[..packet.segment_count as usize] {
            self.mark_segment_acked(sn);
        }
        for &sn in &packet.bundled[..packet.bundled_count as usize] {
            self.mark_segment_acked(sn);
        }
    }

    fn observe_outcome(&mut self, packet: &SentPacket, lost: bool) {
        let sample = if lost { 1_000_000 } else { 0 };
        self.loss_samples = (self.loss_samples + 1).min(LOSS_SMOOTHING);
        self.loss_ppm = (self.loss_ppm as u64 * (self.loss_samples - 1) as u64 / self.loss_samples as u64) as u32 + sample / self.loss_samples;
        self.lost_run_ppm -= self.lost_run_ppm / LOST_RUN_DECAY_PACKETS;
        if packet.below_capacity {
            self.congestion.on_calm_outcome(lost, packet.calm_trusted, packet.calm_foreign);
        }
        if let Some(calm) = packet.compared_phase() {
            self.congestion.on_phase_outcome(packet.cycle, calm, lost);
        }
        if packet.probing {
            self.congestion.on_probe_outcome(lost);
        }
    }

    fn is_slow(&self, now_us: u64, packet: &SentPacket) -> bool {
        let srtt = self.rtt.srtt_us();
        now_us.saturating_sub(packet.sent_at) >= srtt + srtt / 2
    }

    fn observe_lateness(&mut self, late: bool) {
        let sample = if late { 1_000_000 } else { 0 };
        self.late_ppm = self.late_ppm - self.late_ppm / LOSS_SMOOTHING + sample / LOSS_SMOOTHING;
    }

    fn relax_reorder_tolerance(&mut self, now_us: u64) {
        if now_us < self.reorder_decay_at {
            return;
        }
        self.reorder_decay_at = now_us + REORDER_DECAY_RTTS * self.rtt.srtt_us();
        self.reorder_delay_us -= self.reorder_delay_us / 4;
        let threshold = self.packet_threshold - self.packet_threshold / 4;
        self.packet_threshold = threshold.max(self.config.reorder_threshold);
    }

    fn loss_delay_us(&self) -> u64 {
        self.rtt.loss_delay_us() + self.reorder_delay_us.max(self.jitter_reorder_us())
    }

    fn jitter_reorder_us(&self) -> u64 {
        self.congestion.rtt_jitter_us() * 3
    }

    fn segment_mut(&mut self, sn: u64) -> Option<&mut Segment> {
        let index = sn.checked_sub(self.snd_una)?;
        self.segments.get_mut(index as usize)
    }

    fn mark_segment_acked(&mut self, sn: u64) {
        let Some(segment) = self.segment_mut(sn) else { return };
        if segment.acked {
            return;
        }
        segment.acked = true;
        let was_in_flight = core::mem::replace(&mut segment.in_flight, false);
        let (stream, bytes) = (segment.stream, segment.data.len());
        if was_in_flight {
            self.in_flight -= 1;
        }
        self.progress_at = self.last_heard;
        if let Some(state) = self.send_streams.get_mut(&stream) {
            state.acked += bytes as u64;
            state.outstanding -= bytes;
            state.progress_at = self.last_heard;
        }
    }

    fn advance_una(&mut self, una: u64) {
        while self.snd_una < una {
            self.mark_segment_acked(self.snd_una);
            self.pop_front_segment();
        }
        while self.segments.front().is_some_and(|segment| segment.acked) {
            self.pop_front_segment();
        }
    }

    fn pop_front_segment(&mut self) {
        if let Some(segment) = self.segments.pop_front() {
            self.send_buffered -= segment.data.len();
            self.snd_una += 1;
            if let Some(state) = self.send_streams.get_mut(&segment.stream) {
                state.unacked -= segment.data.len();
                if state.is_done() {
                    self.send_streams.remove(&segment.stream);
                }
            }
            self.recycle_buffer(segment.data);
        }
    }

    fn detect_losses(&mut self, now_us: u64) {
        let Some(largest) = self.largest_acked else { return };
        self.relax_reorder_tolerance(now_us);
        let expiry = 2 * self.rtt.srtt_us();
        while self.lost.front().is_some_and(|lost| lost.declared_at + expiry < now_us) {
            self.lost.pop_front();
            self.parity_floor_until = now_us + PARITY_FLOOR_HOLD_US;
        }
        let delay = self.loss_delay_us();
        let window = self.jitter_reorder_us();
        while let Some(&packet) = self.sent.front() {
            if self.parity_hold_until(&packet).is_some_and(|at| at > now_us) {
                break;
            }
            let lost = packet.number < largest
                && ((packet.number + self.packet_threshold <= largest && packet.sent_at + window <= self.largest_acked_sent_at) || packet.sent_at + delay <= now_us);
            if !lost {
                break;
            }
            self.sent.pop_front();
            self.stats.fast_losses += 1;
            self.congestion.on_overtaken(packet.bytes as u64);
            self.declare_lost(now_us, &packet);
        }
    }

    fn declare_lost(&mut self, now_us: u64, packet: &SentPacket) {
        let srtt = self.rtt.srtt_us();
        self.bundle_until = now_us + if srtt == 0 { BUNDLE_HOLD_US } else { (srtt * BUNDLE_HOLD_RTTS).min(BUNDLE_HOLD_US) };
        let run = if packet.number == self.last_lost_packet + 1 { 1_000_000 } else { 0 };
        self.lost_run_ppm = self.lost_run_ppm - self.lost_run_ppm / LOST_RUN_SMOOTHING + run / LOST_RUN_SMOOTHING;
        self.last_lost_packet = packet.number;
        self.bytes_in_flight -= packet.bytes as u64;
        self.observe_outcome(packet, true);
        self.congestion.on_lost(packet.bytes as u64);
        let distance = self.largest_acked.unwrap_or(0).saturating_sub(packet.number);
        let index = self.lost.partition_point(|lost| lost.packet.number < packet.number);
        self.lost.insert(index, LostPacket { packet: *packet, declared_at: now_us, distance });
        if self.lost.len() > self.config.send_window as usize {
            self.lost.pop_front();
        }
        for &sn in &packet.segments[..packet.segment_count as usize] {
            let Some(segment) = self.segment_mut(sn) else { continue };
            if segment.acked {
                continue;
            }
            segment.in_flight = false;
            let urgent = segment.urgent;
            self.in_flight -= 1;
            self.retransmit.insert((!urgent, sn));
        }
    }

    fn is_duplicate(&self, number: u64) -> bool {
        self.received.iter().rev().any(|&(low, high, _)| low <= number && number <= high)
    }

    fn record_received(&mut self, number: u64) {
        let index = self.received.partition_point(|&(_, high, _)| high < number);
        let joins_previous = index > 0 && self.received[index - 1].1 + 1 == number;
        let joins_next = self.received.get(index).is_some_and(|&(low, _, _)| low == number + 1);
        let acks = self.acks_sent;
        match (joins_previous, joins_next) {
            (true, true) => {
                let high = self.received[index].1;
                self.received[index - 1].1 = high;
                self.received.remove(index);
                self.received[index - 1].2 = acks;
            }
            (true, false) => {
                self.received[index - 1].1 = number;
                self.received[index - 1].2 = acks;
            }
            (false, true) => {
                self.received[index].0 = number;
                self.received[index].2 = acks;
            }
            (false, false) => self.received.insert(index, (number, number, acks)),
        }
        if self.received.len() > MAX_TRACKED_RANGES {
            self.received.pop_front();
        }
    }

    fn accept_segment(&mut self, sn: u64, payload: &[u8], headed: bool) -> bool {
        if sn < self.rcv_next || self.reorder.contains_key(&sn) {
            return true;
        }
        let window = self.config.recv_window as usize;
        if sn - self.rcv_next >= window as u64 || self.unread_segments >= window * MAX_UNREAD_WINDOWS {
            return false;
        }
        if headed && !self.admits_header(payload) {
            return false;
        }
        self.parity_dirty |= self.pending_parity.iter().any(|parity| sn < parity.end());
        self.reorder_bytes += payload.len();
        let mut body = self.take_buffer();
        body.extend_from_slice(payload);
        self.reorder.insert(sn, Received { body, headed, place: None, delivered: false });
        self.resolve_places(sn);
        while self.reorder.get(&self.rcv_next).is_some_and(|entry| entry.place.is_some()) {
            let Some(entry) = self.reorder.remove(&self.rcv_next) else { break };
            self.reorder_bytes -= entry.body.len();
            self.rcv_next += 1;
            if let Some((stream, seq)) = entry.place {
                self.rcv_tail = (stream, seq + 1);
                if !entry.delivered
                    && let Some(state) = self.recv_streams.get_mut(&stream)
                {
                    state.waiting.remove(&seq);
                }
            }
            self.retire_received(entry);
        }
        true
    }

    fn admits_header(&self, body: &[u8]) -> bool {
        let Some(header) = StreamHeader::parse(body) else { return false };
        self.recv_streams.contains_key(&header.stream) || self.recv_streams.len() < self.config.max_streams as usize
    }

    fn resolve_places(&mut self, mut sn: u64) {
        loop {
            let previous = if sn == self.rcv_next {
                Some(self.rcv_tail)
            } else {
                sn.checked_sub(1).and_then(|before| self.reorder.get(&before)).and_then(|entry| entry.place).map(|(stream, seq)| (stream, seq + 1))
            };
            let Some(entry) = self.reorder.get(&sn).filter(|entry| entry.place.is_none()) else { return };
            let (stream, seq, fin) = if entry.headed {
                let Some(header) = StreamHeader::parse(&entry.body) else { return };
                if !self.recv_streams.contains_key(&header.stream) {
                    let mut state = RecvStream::new(Self::initial_window(&self.config) as u64);
                    if self.config.recv_window as u64 > state.granted_end {
                        state.granted_end = self.config.recv_window as u64;
                        state.grant_repeats = GRANT_REPEATS;
                    }
                    self.recv_streams.insert(header.stream, state);
                    self.push_event(StreamEvent::Opened(header.stream));
                }
                let next = self.recv_streams.get(&header.stream).map_or(0, |state| state.next_seq);
                (header.stream, wire::expand(header.seq, next, wire::SEQUENCE_BITS), header.fin)
            } else {
                let Some((stream, seq)) = previous else { return };
                (stream, seq, false)
            };
            if let Some(entry) = self.reorder.get_mut(&sn) {
                entry.place = Some((stream, seq));
            }
            if let Some(state) = self.recv_streams.get_mut(&stream) {
                if fin && stream != DEFAULT_STREAM {
                    state.fin_seq = Some(seq);
                }
                if seq >= state.next_seq {
                    state.waiting.insert(seq, sn);
                }
            }
            self.deliver(stream);
            sn += 1;
        }
    }

    fn deliver(&mut self, stream: u32) {
        let Self { recv_streams, reorder, spare_buffers, ready_bytes, unread_segments, max_segment, .. } = self;
        let Some(state) = recv_streams.get_mut(&stream) else { return };
        while let Some(sn) = state.waiting.remove(&state.next_seq) {
            let Some(entry) = reorder.get_mut(&sn) else { break };
            entry.delivered = true;
            state.next_seq += 1;
            let payload = &entry.body[if entry.headed { STREAM_HEADER_LEN } else { 0 }..];
            if payload.is_empty() {
                state.consumed += 1;
                continue;
            }
            let mut buffer = spare_buffers.pop().unwrap_or_else(|| Vec::with_capacity(*max_segment));
            buffer.extend_from_slice(payload);
            *ready_bytes += buffer.len();
            *unread_segments += 1;
            state.ready.push_back(buffer);
        }
        self.close_if_drained(stream);
    }

    fn peer_allows(&self, id: u32, stream: &SendStream) -> bool {
        if id == DEFAULT_STREAM { self.snd_sent < self.peer_una + self.peer_window as u64 } else { stream.next_seq < stream.credit_end }
    }

    fn window_blocked(&self) -> bool {
        self.send_streams.iter().any(|(&id, stream)| stream.has_data() && !self.peer_allows(id, stream))
    }

    fn needs_window_probe(&self) -> bool {
        self.send_streams.iter().any(|(&id, stream)| {
            stream.has_data()
                && !self.peer_allows(id, stream)
                && if id == DEFAULT_STREAM { self.in_flight == 0 } else { stream.outstanding == 0 }
        })
    }

    fn has_runnable_payload(&self) -> bool {
        self.pick_stream(|stream| !stream.pending.is_empty()).is_some()
    }

    fn next_stream(&self) -> Option<u32> {
        self.pick_stream(SendStream::has_data)
    }

    fn pick_stream(&self, has_work: impl Fn(&SendStream) -> bool) -> Option<u32> {
        let window = self.send_window_now() as u64;
        let room = (self.snd_una + window).saturating_sub(self.snd_sent);
        let reserve = if self.mixed_traffic { (window / INTERACTIVE_WINDOW_RESERVE).max(1) } else { 0 };
        self.scheduler.pick(&self.send_streams, |id, stream| {
            let allowed = if stream.priority.is_urgent() { room > 0 } else { room > reserve };
            allowed && has_work(stream) && self.peer_allows(id, stream)
        })
    }

    fn update_mixed_traffic(&mut self, now_us: u64) {
        let active = |at: Option<u64>| at.is_some_and(|at| now_us.saturating_sub(at) < STREAM_ACTIVE_US);
        self.mixed_traffic = active(self.last_interactive_at) && active(self.last_other_at);
        self.congestion.set_low_queue(self.mixed_traffic);
    }

    fn cut_segment(&mut self, now_us: u64, id: u32, room: usize) -> Option<u64> {
        let max_segment = self.max_segment;
        let tail_stream = self.tail_stream;
        let state = self.send_streams.get(&id)?;
        let continuing = tail_stream == (id, state.next_seq);
        let capacity = if continuing && !state.finishing { max_segment } else { max_segment - STREAM_HEADER_LEN };
        let count = state.pending.len().min(capacity);
        let fin = state.finishing && count == state.pending.len();
        let headed = !continuing || fin;
        let size = count + if headed { STREAM_HEADER_LEN } else { 0 };
        if size > room {
            return None;
        }
        if count == 0 && fin && !self.has_runnable_payload() {
            self.reset_stall_clock_when_work_starts(now_us);
        }
        let mut data = self.take_buffer();
        let state = self.send_streams.get_mut(&id)?;
        if headed {
            StreamHeader { stream: id, seq: state.next_seq as u32, fin }.write(&mut data);
        }
        if count == 0 && !state.waiting() {
            state.progress_at = now_us;
        }
        state.take_pending(count, &mut data);
        state.unacked += size;
        state.outstanding += size;
        state.next_seq += 1;
        state.fin_sent |= fin;
        let (next_seq, priority) = (state.next_seq, state.priority);
        self.send_buffered += size - count;
        self.tail_stream = (id, next_seq);
        self.scheduler.record(id, priority, &self.send_streams);
        let urgent = priority.is_urgent();
        *(if urgent { &mut self.last_interactive_at } else { &mut self.last_other_at }) = Some(now_us);
        self.update_mixed_traffic(now_us);
        self.segments.push_back(Segment { data, stream: id, headed, urgent, acked: false, in_flight: false, sent_before: false });
        Some(self.snd_sent)
    }

    fn timeout_deadline(&self) -> Option<u64> {
        let front = self.sent.front()?;
        let aged = (front.sent_at + self.timeout_age_us()).max(self.parity_hold_until(front).unwrap_or(0)).max(self.timeouts_held_until);
        if self.consecutive_timeouts == 0 {
            return Some(aged);
        }
        let pending: usize = self.send_streams.values().map(|stream| stream.pending.len()).sum();
        let sparse = self.snd_sent - self.snd_una + pending.div_ceil(self.max_segment) as u64 <= SPARSE_BACKLOG_SEGMENTS;
        let backoff = self.rtt.timeout_us(self.consecutive_timeouts, self.long_outage(self.last_timeout_at), sparse);
        Some(aged.max(self.last_timeout_at + backoff + self.reorder_delay_us))
    }

    pub(crate) fn hold_timeouts(&mut self, until_us: u64) {
        self.timeouts_held_until = self.timeouts_held_until.max(until_us);
    }

    fn long_outage(&self, now_us: u64) -> bool {
        self.rtt.srtt_us() == 0 || now_us.saturating_sub(self.last_heard) >= LONG_OUTAGE_US
    }

    fn timeout_age_us(&self) -> u64 {
        self.rtt.timeout_us(0, false, false) + self.reorder_delay_us
    }

    fn loss_deadline(&self) -> Option<u64> {
        let front = self.sent.front()?;
        let aged = front.sent_at + self.loss_delay_us();
        (front.number < self.largest_acked?).then(|| aged.max(self.parity_hold_until(front).unwrap_or(0)))
    }

    fn parity_hold_until(&self, packet: &SentPacket) -> Option<u64> {
        let age = self.parity_group_number.checked_sub(packet.parity_group)?;
        if packet.parity_group == 0 || age as usize >= PARITY_RECORDS {
            return None;
        }
        let sent_at = self.parity_sent_at[packet.parity_group as usize % PARITY_RECORDS]?;
        Some(sent_at + self.rtt.loss_delay_us() + self.config.ack_delay_us)
    }

    fn finish_parity_group(&mut self, sent_at: u64) {
        self.parity_sent_at[self.parity_group_number as usize % PARITY_RECORDS] = Some(sent_at);
        self.parity_group_number += 1;
        self.parity_sent_at[self.parity_group_number as usize % PARITY_RECORDS] = None;
    }

    pub fn tick(&mut self, now_us: u64) {
        if self.dead {
            return;
        }
        if self.has_unacked_data() && now_us.saturating_sub(self.last_heard) >= self.config.dead_after_us {
            self.dead = true;
            return;
        }
        self.detect_losses(now_us);
        if self.timeout_deadline().is_some_and(|at| at <= now_us) {
            let age = self.timeout_age_us();
            let bulk_probe = self.send_streams.values().any(SendStream::has_data) && self.consecutive_timeouts + 1 < RECOVERY_TIMEOUTS;
            let initial_probe = self.rtt.srtt_us() == 0 && (self.consecutive_timeouts == 0 || bulk_probe);
            let mut lost_data = false;
            while let Some(&packet) = self.sent.front() {
                if packet.sent_at + age > now_us || self.parity_hold_until(&packet).is_some_and(|at| at > now_us) {
                    break;
                }
                self.sent.pop_front();
                self.stats.timeout_losses += 1;
                lost_data |= packet.segment_count > 0;
                self.declare_lost(now_us, &packet);
                if initial_probe && packet.segment_count > 0 {
                    break;
                }
            }
            if lost_data {
                self.consecutive_timeouts += 1;
                self.last_timeout_at = now_us;
                self.congestion.on_timeout(now_us, self.consecutive_timeouts, self.long_outage(now_us));
            }
        }
        if self.needs_window_probe() {
            match self.probe_at {
                None => self.probe_at = Some(now_us + self.probe_interval_us),
                Some(at) if at <= now_us => {
                    self.probe_due = true;
                    self.probe_interval_us =
                        (self.probe_interval_us + self.probe_interval_us / 2).min(self.config.probe_max_us);
                    self.probe_at = Some(now_us + self.probe_interval_us);
                }
                Some(_) => {}
            }
        } else {
            self.probe_at = None;
            self.probe_interval_us = self.config.probe_initial_us;
        }
    }

    fn sync_probe_timer(&mut self, now_us: u64) {
        if !self.needs_window_probe() {
            self.probe_at = None;
            self.probe_interval_us = self.config.probe_initial_us;
        } else if self.probe_at.is_none() {
            self.probe_at = Some(now_us + self.probe_interval_us);
        }
    }

    pub fn next_wake(&self) -> Option<u64> {
        if self.dead {
            return None;
        }
        let mut wake = self.ack_pending.then_some(self.ack_deadline);
        let mut consider = |at: u64| wake = Some(wake.map_or(at, |value: u64| value.min(at)));
        if let Some(at) = self.timeout_deadline() {
            consider(at);
        }
        if let Some(at) = self.loss_deadline() {
            consider(at);
        }
        if self.needs_window_probe() {
            consider(self.probe_at.unwrap_or(self.last_heard));
        }
        if self.within_flight_limits() {
            if self.has_data_to_send() {
                consider(self.congestion.next_send_wake());
            }
            if let Some(at) = self.parity_due_at() {
                consider(at.max(self.congestion.next_send_wake()));
            }
        }
        if self.has_unacked_data() {
            consider(self.last_heard + self.config.dead_after_us);
        }
        wake
    }

    pub fn needs_fine_timer(&self, granularity_us: u64) -> bool {
        !self.dead
            && self.has_data_to_send()
            && self.congestion.pacing_rate_estimate().saturating_mul(granularity_us) / 1_000_000 >= FINE_TIMER_BURST_BYTES
    }

    fn has_data_to_send(&self) -> bool {
        !self.retransmit.is_empty() || !self.duplicates.is_empty() || self.next_stream().is_some()
    }

    fn parity_due_at(&self) -> Option<u64> {
        let (first, end) = self.parity_range();
        if self.parity_pending == 0 || end - first < 2 || !self.parity_fits_current_send_limit() {
            return None;
        }
        if self.parity_pending >= self.parity_target {
            return Some(0);
        }
        self.next_stream().is_none().then_some(self.parity_flush_at)
    }

    fn parity_due(&self, now_us: u64) -> bool {
        self.parity_due_at().is_some_and(|at| at <= now_us)
    }

    fn parity_fits_current_send_limit(&self) -> bool {
        self.parity_frame_len() <= self.capped_packet_size().saturating_sub(self.overhead + wire::PACKET_HEADER_LEN)
    }

    fn parity_interval(&self) -> Option<u32> {
        if self.config.recovery_policy == RecoveryPolicy::Lean {
            return None;
        }
        let fast = self.config.recovery_policy == RecoveryPolicy::Fast;
        let coverable = self.send_window_now() as u64 <= parity::MAX_COVERED * HEAVY_PARITY_COVERAGE_FACTOR;
        let early = !fast
            && coverable
            && self.congestion.is_starting()
            && self.loss_ppm > 0
            && self.congestion.window_bound_path()
            && !self.limiter_suspected();
        let warmup = (fast && self.loss_samples < BUNDLE_WARMUP_PACKETS) || early;
        let floor = if self.last_heard < self.parity_floor_until { PARITY_MIN_LOSS_PPM } else { 0 };
        let holes = if early { (self.loss_ppm + self.late_ppm).max(EARLY_PARITY_LOSS_PPM) } else if warmup { 50_000 } else { (self.loss_ppm + self.late_ppm).max(floor) };
        let useful = (PARITY_MIN_LOSS_PPM..=PARITY_MAX_LOSS_PPM).contains(&holes);
        let limiter_losses = self.congestion.rate_cap() > 0
            && self.loss_ppm as u64 > (self.congestion.random_loss_ppm() as u64).saturating_mul(2).saturating_add(LIMITER_EXCESS_LOSS_PPM);
        if (!warmup && !self.congestion.window_bound_path()) || !useful || self.congestion.is_rate_limited() || limiter_losses {
            return None;
        }
        if self.lost_run_ppm >= PARITY_LOST_RUN_PPM {
            return None;
        }
        let spare = warmup || self.congestion.window_is_the_limit();
        let heavy = fast || early || (spare && coverable && self.congestion.window_has_room());
        let interval = if heavy { parity::fast_repair_interval(holes, spare) } else { parity::repair_interval(holes, spare) };
        let share = self.jitter_parity_ppm.min(500_000) as u64;
        let jitter_interval = if share > 0 { ((1_000_000 - share) / share).max(1) as u32 } else { u32::MAX };
        Some(interval.min(jitter_interval))
    }

    fn adjust_jitter_parity(&mut self) {
        let round = self.congestion.round_count();
        if round == self.jitter_parity_round {
            return;
        }
        self.jitter_parity_round = round;
        if self.congestion.queue_rising() || self.congestion.rate_cap() > 0 {
            if self.jitter_parity_ppm > 0 {
                self.jitter_parity_ceiling = self.jitter_parity_ppm * 3 / 4;
            }
            self.jitter_parity_ppm /= 2;
        } else if self.congestion.window_limited_without_queue()
            && self.congestion.window_binds()
            && self.congestion.min_rtt_us() >= JITTER_PARITY_MIN_RTT_US
        {
            self.jitter_parity_ceiling = (self.jitter_parity_ceiling + JITTER_CEILING_RELAX_PPM).min(1_000_000);
            let wanted = self.jitter_late_ppm.max((self.loss_ppm + self.late_ppm).saturating_mul(LOSS_PARITY_FACTOR).min(LOSS_PARITY_MAX_PPM));
            self.jitter_parity_ppm = (self.jitter_parity_ppm + JITTER_PARITY_STEP_PPM).min(wanted).min(self.jitter_parity_ceiling);
        }
    }

    fn parity_range(&self) -> (u64, u64) {
        (self.snd_una.max(self.snd_sent.saturating_sub(parity::MAX_COVERED)), self.snd_sent)
    }

    fn parity_frame_len(&self) -> usize {
        let (first, end) = self.parity_range();
        let largest = self.segments.iter().skip((first - self.snd_una) as usize).take((end - first) as usize).map(|segment| segment.data.len()).max();
        wire::PARITY_HEADER_LEN + largest.unwrap_or(0)
    }

    fn write_parity(&mut self, out: &mut [u8], used: usize, now_us: u64) -> usize {
        let (first, end) = self.parity_range();
        let symbol = self.parity_symbol;
        self.parity_symbol = (symbol + 1) % parity::SYMBOLS;
        let mut data = self.take_buffer();
        let mut length = 0u16;
        for sn in first..end {
            let segment = &self.segments[(sn - self.snd_una) as usize];
            let factor = parity::coefficient(symbol, sn);
            length ^= parity::scale_length(coded_length(segment.data.len(), segment.headed), factor);
            parity::add_scaled(&mut data, &segment.data, factor);
        }
        let used = wire::write_parity(out, used, first, (end - first) as u8, symbol, length, &data);
        self.recycle_buffer(data);
        self.parity_pending = 0;
        self.finish_parity_group(now_us);
        self.stats.parity_packets += 1;
        used
    }

    fn limiter_suspected(&self) -> bool {
        self.lost_run_ppm >= PARITY_LOST_RUN_PPM || self.congestion.rate_cap() > 0
    }

    fn wants_eager_acks(&self) -> bool {
        let floor = if self.last_heard < self.parity_floor_until { PARITY_MIN_LOSS_PPM } else { 0 };
        self.config.recovery_policy != RecoveryPolicy::Lean
            && self.congestion.window_bound_path()
            && !self.limiter_suspected()
            && (self.loss_ppm + self.late_ppm).max(floor) >= PARITY_MIN_LOSS_PPM
    }

    fn should_duplicate(&self) -> bool {
        if self.config.recovery_policy == RecoveryPolicy::Lean {
            return false;
        }
        let threshold = if self.parity_interval().is_some() { DUPLICATE_WITH_PARITY_LOSS_PPM } else { DUPLICATE_LOSS_PPM };
        let unmeasured = self.congestion.is_starting() && self.congestion.window_bound_path() && !self.limiter_suspected();
        let loss = if unmeasured { self.loss_ppm } else { self.congestion.random_loss_ppm() };
        loss >= threshold
            && !self.congestion.is_rate_limited()
            && self.duplicates.len() < MAX_DUPLICATES_QUEUED
            && self.next_stream().is_none()
    }

    fn within_flight_limits(&self) -> bool {
        let cwnd = self.congestion.cwnd();
        let parity_room = self.parity_interval().map_or(0, |interval| cwnd / interval as u64);
        self.in_flight < self.send_window_now() && self.bytes_in_flight < cwnd + parity_room
    }

    fn may_send(&mut self, now_us: u64) -> bool {
        if !self.within_flight_limits() {
            self.congestion.stop_pacing_catch_up();
        } else if self.in_flight < UNPACED_SEGMENTS || self.congestion.can_send(now_us) {
            return true;
        }
        if now_us.saturating_sub(self.urgent_round_at) >= self.rtt.srtt_us().max(1) {
            self.urgent_round_at = now_us;
            self.urgent_round_bytes = 0;
        }
        self.urgent_round_bytes < INTERACTIVE_ROUND_SEGMENTS * self.send_packet_size
            && self.in_flight < self.send_window_now()
            && self.next_is_urgent()
    }

    fn next_duplicate(&mut self) -> Option<u64> {
        while let Some(&sn) = self.duplicates.front() {
            if sn >= self.snd_una && self.segment_mut(sn).is_some_and(|segment| !segment.acked) {
                return Some(sn);
            }
            self.duplicates.pop_front();
        }
        None
    }

    fn next_retransmit(&mut self) -> Option<(bool, u64)> {
        while let Some(&(routine, sn)) = self.retransmit.first() {
            if sn >= self.snd_una && self.segment_mut(sn).is_some_and(|segment| !segment.acked && !segment.in_flight) {
                return Some((routine, sn));
            }
            self.retransmit.pop_first();
        }
        None
    }

    fn next_interactive_stream(&self) -> Option<u32> {
        self.next_stream().filter(|id| self.send_streams.get(id).is_some_and(|stream| stream.priority.is_urgent()))
    }

    fn next_is_urgent(&mut self) -> bool {
        matches!(self.next_retransmit(), Some((false, _))) || self.next_interactive_stream().is_some()
    }

    fn next_segment_to_send(&mut self, now_us: u64, room: usize) -> Option<u64> {
        let retransmit = self.next_retransmit();
        if !matches!(retransmit, Some((false, _)))
            && let Some(id) = self.next_interactive_stream()
        {
            return self.cut_segment(now_us, id, room);
        }
        if let Some((_, sn)) = retransmit {
            let size = self.segment_mut(sn)?.data.len();
            return (size <= room).then_some(sn);
        }
        let id = self.next_stream()?;
        self.cut_segment(now_us, id, room)
    }

    pub fn poll_transmit(&mut self, now_us: u64, out: &mut [u8]) -> Option<usize> {
        self.poll_transmit_with_probe(now_us, out, false).map(|(size, _)| size)
    }

    pub(crate) fn poll_transmit_with_probe(&mut self, now_us: u64, out: &mut [u8], request_probe: bool) -> Option<(usize, bool)> {
        if self.dead {
            return None;
        }
        if self.loss_deadline().is_some_and(|at| at <= now_us)
            || self.timeout_deadline().is_some_and(|at| at <= now_us)
            || (self.needs_window_probe() && self.probe_at.is_some_and(|at| at <= now_us))
        {
            self.tick(now_us);
            if self.dead {
                return None;
            }
        }
        self.sync_probe_timer(now_us);
        self.update_mixed_traffic(now_us);
        if !self.has_data_to_send() {
            self.congestion.stop_pacing_catch_up();
        }
        let max_segment = self.max_segment;
        let capped_packet_size = self.capped_packet_size();
        let oversized_duplicate = capped_packet_size < self.send_packet_size
            && self.next_duplicate().is_some_and(|sn| self.segment_mut(sn).is_some_and(|segment| segment.data.len() > max_segment));
        let oversized_retransmit = !oversized_duplicate
            && capped_packet_size < self.send_packet_size
            && self.next_retransmit().is_some_and(|(routine, sn)| {
                (!routine || self.next_interactive_stream().is_none())
                    && self.segment_mut(sn).is_some_and(|segment| segment.data.len() > max_segment)
            });
        let packet_size = if oversized_duplicate || oversized_retransmit { self.send_packet_size } else { capped_packet_size };
        let out = &mut out[..packet_size - self.overhead];
        let mut bundled = [0u64; MAX_BUNDLED_SEGMENTS];
        let mut bundled_count = 0;
        let duplicate_limit = if oversized_duplicate { 1 } else { MAX_BUNDLED_SEGMENTS };
        let segment_limit = if oversized_retransmit { 1 } else { MAX_SEGMENTS_PER_PACKET };
        let can_send_data =
            self.may_send(now_us) && (self.parity_due(now_us) || self.next_duplicate().is_some() || self.next_retransmit().is_some() || self.next_stream().is_some());
        let ack_due = self.ack_pending && self.ack_deadline <= now_us;
        if !ack_due && !can_send_data && !self.probe_due && !request_probe {
            return None;
        }

        let number = self.next_packet;
        let header = wire::write_header(out, number, self.wants_eager_acks());
        let mut used = header;
        if self.ack_pending {
            let delay = now_us.saturating_sub(self.largest_received_at);
            let window = self.advertised_window();
            let late_packets = &self.late_packets[..self.late_packet_count];
            let acks = self.acks_sent;
            let ranges = self.received.iter().map(|&(low, high, changed)| (low, high, acks.wrapping_sub(changed) < wire::RANGE_REPORT_ACKS));
            used = wire::write_ack(out, used, ranges, late_packets, delay, self.rcv_next, window);
            self.acks_sent = self.acks_sent.wrapping_add(1);
            self.late_packet_count = 0;
            self.ack_pending = false;
            self.unacked_packets = 0;
            used = self.write_grants(out, used);
        }

        let capped_payload_size = capped_packet_size.saturating_sub(self.overhead);
        let parity_sent = !oversized_duplicate && self.parity_due(now_us) && self.may_send(now_us) && used + self.parity_frame_len() <= capped_payload_size;
        if parity_sent {
            used = self.write_parity(out, used, now_us);
        }

        while !oversized_retransmit && !parity_sent && bundled_count < duplicate_limit && self.may_send(now_us) {
            let Some(sn) = self.next_duplicate() else { break };
            if bundled[..bundled_count].contains(&sn) {
                break;
            }
            let Some(segment) = self.segment_mut(sn) else { break };
            if used + wire::DATA_HEADER_LEN + segment.data.len() > out.len() {
                break;
            }
            used = wire::write_data(out, used, sn, &segment.data, segment.headed);
            self.duplicates.pop_front();
            bundled[bundled_count] = sn;
            bundled_count += 1;
            self.stats.bundled_segments += 1;
        }

        let mut segments = [0u64; MAX_SEGMENTS_PER_PACKET];
        let mut count = 0usize;
        let mut small_copied = false;
        let mut protected_by = 0;
        while !oversized_duplicate && !parity_sent && !self.parity_due(now_us) && count < segment_limit && self.may_send(now_us) {
            let Some(sn) = self.next_segment_to_send(now_us, (out.len() - used).saturating_sub(wire::DATA_HEADER_LEN)) else { break };
            let Some(segment) = self.segment_mut(sn) else { break };
            used = wire::write_data(out, used, sn, &segment.data, segment.headed);
            let retransmission = core::mem::replace(&mut segment.sent_before, true);
            let urgent = segment.urgent;
            let size = segment.data.len();
            segment.in_flight = true;
            if urgent {
                self.urgent_round_bytes += size;
            }
            self.in_flight += 1;
            if !self.retransmit.remove(&(!urgent, sn)) {
                self.snd_sent += 1;
            }
            if !retransmission {
                match self.parity_interval() {
                    Some(interval) => {
                        if self.parity_pending == 0 {
                            self.parity_flush_at = now_us + self.rtt.srtt_us() / PARITY_FLUSH_RTT_DIVISOR;
                        }
                        self.parity_target = interval;
                        self.parity_pending += 1;
                        protected_by = self.parity_group_number;
                    }
                    None if self.parity_pending > 0 => {
                        self.parity_pending = 0;
                        self.finish_parity_group(0);
                    }
                    None => {}
                }
            }
            if !retransmission && self.queue_small_message_copies(now_us, sn) {
                small_copied = true;
            }
            if retransmission {
                self.stats.retransmitted_segments += 1;
                if !urgent {
                    self.scheduler.record_retransmission();
                }
                if self.should_duplicate() {
                    self.duplicates.push_back(sn);
                }
            }
            segments[count] = sn;
            count += 1;
        }
        let warmup_packets = if self.config.recovery_policy == RecoveryPolicy::Fast { BUNDLE_WARMUP_PACKETS } else { AUTO_BUNDLE_WARMUP_PACKETS };
        let warmup = self.loss_samples < warmup_packets;
        let bundling = self.loss_ppm >= BUNDLE_LOSS_PPM || now_us < self.bundle_until || warmup;
        let burst_losses = self.lost_run_ppm >= PARITY_LOST_RUN_PPM;
        if !oversized_duplicate
            && !oversized_retransmit
            && self.config.recovery_policy != RecoveryPolicy::Lean
            && count > 0
            && !parity_sent
            && bundling
            && (!small_copied || burst_losses)
        {
            (used, bundled_count) = self.bundle_unacked(out, used, &segments[..count], &mut bundled, bundled_count);
        }

        let mut ack_eliciting = count > 0 || bundled_count > 0 || parity_sent;
        let ping_sent = (self.probe_due || request_probe) && used < out.len() && !parity_sent;
        if ping_sent {
            self.probe_due = false;
            used = wire::write_ping(out, used);
            ack_eliciting = true;
        }
        if used == header {
            return None;
        }

        self.next_packet += 1;
        self.stats.packets_sent += 1;
        let wire_bytes = used + self.overhead;
        self.stats.wire_bytes_sent += wire_bytes as u64;
        if ack_eliciting {
            if self.bytes_in_flight == 0 {
                self.first_sent_at = now_us;
                self.delivered_at = now_us;
            }
            let app_limited = self.retransmit.is_empty() && self.next_stream().is_none();
            let app_idle = self.retransmit.is_empty() && !self.send_streams.values().any(SendStream::has_data);
            let below_capacity = app_idle || self.congestion.sends_below_capacity();
            let tail = app_idle && self.bytes_in_flight > self.congestion.initial_window_bytes();
            self.sent.push_back(SentPacket {
                number,
                sent_at: now_us,
                bytes: wire_bytes as u32,
                segment_count: count as u8,
                segments,
                parity_group: protected_by,
                bundled_count: bundled_count as u8,
                bundled,
                below_capacity,
                calm_trusted: self.congestion.trusts_calm_samples(),
                calm_foreign: self.congestion.queue_is_foreign(),
                probing: self.congestion.is_probing_up(),
                cruising: self.congestion.is_cruising(),
                cycle: self.congestion.phase_cycle(),
                app_idle,
                tail,
                delivered: self.delivered,
                delivered_at: self.delivered_at,
                first_sent_at: self.first_sent_at,
                app_limited,
                train: false,
            });
            self.bytes_in_flight += wire_bytes as u64;
            let backlog = if app_limited { 0 } else { self.send_streams.values().map(|stream| stream.pending.len() as u64).sum() };
            let train = self.congestion.on_sent(now_us, wire_bytes as u64, backlog);
            if let Some(packet) = self.sent.back_mut() {
                packet.train = train;
            }
        }
        Some((used, ping_sent))
    }

    fn write_grants(&mut self, out: &mut [u8], mut used: usize) -> usize {
        let limit = if core::mem::take(&mut self.grant_all) { usize::MAX } else { MAX_GRANTS_PER_PACKET };
        let mut written = 0;
        for (&id, state) in self.recv_streams.iter_mut() {
            if written == limit || used + wire::CREDIT_FRAME_LEN > out.len() {
                break;
            }
            if state.grant_repeats > 0 && id != DEFAULT_STREAM {
                state.grant_repeats -= 1;
                used = wire::write_credit(out, used, id, state.granted_end);
                written += 1;
            }
        }
        used
    }

    fn queue_small_message_copies(&mut self, now_us: u64, sn: u64) -> bool {
        if self.config.recovery_policy == RecoveryPolicy::Lean
            || self.segments[(sn - self.snd_una) as usize].data.len() > self.send_packet_size / 4
            || (self.loss_ppm < BUNDLE_LOSS_PPM && now_us >= self.bundle_until)
            || self.congestion.is_rate_limited()
            || self.rtt.srtt_us() == 0
            || now_us.saturating_sub(self.last_heard) >= LONG_OUTAGE_US
        {
            return false;
        }
        let mut copies = BUNDLE_COPIES.iter().find(|&&(loss, _)| self.loss_ppm >= loss).map_or(1, |&(_, copies)| copies);
        if self.config.recovery_policy == RecoveryPolicy::Fast {
            copies = copies.max(3);
        }
        if self.duplicates.len() + copies > MAX_DUPLICATES_QUEUED {
            return false;
        }
        self.duplicates.extend(core::iter::repeat_n(sn, copies));
        true
    }

    fn bundle_unacked(
        &mut self,
        out: &mut [u8],
        mut used: usize,
        primary: &[u64],
        bundled: &mut [u64; MAX_BUNDLED_SEGMENTS],
        mut added: usize,
    ) -> (usize, usize) {
        let copies = BUNDLE_COPIES.iter().find(|&&(loss, _)| self.loss_ppm >= loss).map_or(1, |&(_, copies)| copies);
        let limit = (added + copies).min(MAX_BUNDLED_SEGMENTS);
        let sent = (self.snd_sent - self.snd_una) as usize;
        let scan = sent.min(BUNDLE_SCAN_SEGMENTS);
        let stalled = self.consecutive_timeouts >= BUNDLE_OLDEST_TIMEOUTS;
        for offset in 0..scan {
            let index = if stalled { offset } else { sent - 1 - offset };
            let sn = self.snd_una + index as u64;
            let segment = &self.segments[index];
            if added == limit {
                break;
            }
            if segment.acked || (!stalled && !segment.in_flight) || primary.contains(&sn) {
                continue;
            }
            if used + wire::DATA_HEADER_LEN + segment.data.len() > out.len() {
                continue;
            }
            used = wire::write_data(out, used, sn, &segment.data, segment.headed);
            bundled[added] = sn;
            added += 1;
            self.stats.bundled_segments += 1;
        }
        (used, added)
    }
}

#[cfg(test)]
mod tests {
    use alloc::vec;

    use super::*;

    #[test]
    fn connection_stall_clock_restarts_when_another_stream_becomes_runnable() {
        let mut connection = Connection::new(Config::default(), 0);
        let blocked = connection.open_stream(Priority::Normal).expect("blocked stream");
        connection.send_streams.get_mut(&blocked).expect("blocked stream state").credit_end = 0;
        assert_eq!(connection.send_stream(0, blocked, b"flow controlled"), 15);
        assert_eq!(connection.send_progress(8_910_000).stalled_us, 0);

        let fin = connection.open_stream(Priority::Normal).expect("fin-only stream");
        assert!(connection.finish_stream(fin));
        assert_eq!(connection.send_progress(8_910_000).stalled_us, 0);
        let runnable = connection.open_stream(Priority::Interactive).expect("runnable stream");
        assert_eq!(connection.send_stream(8_910_000, runnable, b"fresh data"), 10);
        assert_eq!(connection.next_stream(), Some(runnable));
        assert_eq!(connection.send_progress(8_910_000).stalled_us, 0);
        assert!(connection.poll_transmit(8_920_000, &mut [0; 1500]).is_some());
        assert!(connection.send_streams[&fin].fin_sent);
        assert_eq!(connection.send_progress(8_920_000).stalled_us, 10_000);

        let mut stalled = Connection::new(Config::default(), 0);
        let blocked = stalled.open_stream(Priority::Normal).expect("blocked stream");
        stalled.send_streams.get_mut(&blocked).expect("blocked stream state").credit_end = 0;
        assert_eq!(stalled.send_stream(0, blocked, b"flow controlled"), 15);
        stalled.in_flight = 1;
        stalled.progress_at = 0;
        let runnable = stalled.open_stream(Priority::Normal).expect("runnable stream");
        assert_eq!(stalled.send_stream(8_910_000, runnable, b"new work"), 8);
        assert_eq!(stalled.send_progress(8_910_000).stalled_us, 8_910_000);
    }

    #[test]
    fn connection_stall_clock_starts_for_fin_only_work_after_flow_control() {
        const NOW: u64 = 8_910_000;
        for abandon in [false, true] {
            let mut connection = Connection::new(Config::default(), 0);
            let blocked = connection.open_stream(Priority::Normal).expect("blocked stream");
            connection.send_streams.get_mut(&blocked).expect("blocked stream state").credit_end = 0;
            assert_eq!(connection.send_stream(0, blocked, b"flow controlled"), 15);
            assert_eq!(connection.send_progress(NOW).stalled_us, 0);

            let fin = connection.open_stream(Priority::Normal).expect("fin-only stream");
            if abandon {
                assert_eq!(connection.abandon_stream(fin), Some(0));
            } else {
                assert!(connection.finish_stream(fin));
            }
            assert_eq!(connection.next_stream(), Some(fin));
            assert!(connection.cut_segment(NOW, fin, usize::MAX).is_some());
            assert!(connection.send_streams.get(&fin).expect("fin stream state").fin_sent);
            connection.in_flight = 1;
            assert_eq!(connection.send_progress(NOW).stalled_us, 0);
            assert_eq!(connection.send_progress(NOW + 10_000).stalled_us, 10_000);
        }

        let mut stalled = Connection::new(Config::default(), 0);
        let blocked = stalled.open_stream(Priority::Normal).expect("blocked stream");
        stalled.send_streams.get_mut(&blocked).expect("blocked stream state").credit_end = 0;
        assert_eq!(stalled.send_stream(0, blocked, b"flow controlled"), 15);
        stalled.in_flight = 1;
        let fin = stalled.open_stream(Priority::Normal).expect("fin-only stream");
        assert!(stalled.finish_stream(fin));
        assert!(stalled.cut_segment(NOW, fin, usize::MAX).is_some());
        assert_eq!(stalled.send_progress(NOW).stalled_us, NOW);
    }

    #[test]
    fn fast_warmup_bundles_previous_data_when_parity_becomes_due() {
        let config = Config::for_policy(RecoveryPolicy::Fast);
        let mut sender = Connection::new(config.clone(), 0);
        let mut receiver = Connection::new(config, 0);
        let mut out = vec![0; sender.config.max_packet_size];
        let first = sender.open_stream(Priority::Normal).unwrap();
        let second = sender.open_stream(Priority::Normal).unwrap();
        assert_eq!(sender.send_stream(0, first, b"a"), 1);
        sender.poll_transmit(0, &mut out).expect("first data packet");
        assert_eq!(sender.send_stream(1_000, second, b"b"), 1);
        let size = sender.poll_transmit(1_000, &mut out).expect("second data packet");
        receiver.on_packet(1_000, &out[..size]).unwrap();
        assert!(sender.parity_due(1_000));
        sender.poll_transmit(2_000, &mut out).expect("independent repair packet");
        assert_eq!(sender.stats().parity_packets, 1);
        assert_eq!(sender.stats().retransmitted_segments, 0);
        for (stream, expected) in [(first, b'a'), (second, b'b')] {
            let mut data = [0];
            assert_eq!(receiver.recv_stream(2_000, stream, &mut data), 1);
            assert_eq!(data, [expected]);
        }
    }

    #[test]
    fn fast_parity_repairs_tail_data_from_an_independent_packet() {
        let config = Config::for_policy(RecoveryPolicy::Fast);
        let mut sender = Connection::new(config, 0);
        sender.jitter_parity_ppm = 200_000;

        let mut packets: Vec<Vec<u8>> = Vec::new();
        let mut out = vec![0; sender.config.max_packet_size];
        let mut streams = Vec::new();
        let mut now_us = 0;
        for index in 0..4 {
            let stream = sender.open_stream(Priority::Normal).expect("stream");
            assert_eq!(sender.send_stream(now_us, stream, &[index]), 1);
            streams.push((stream, index));
            let packet_start = packets.len();
            while !packets[packet_start..].iter().any(|packet| {
                let mut pos = wire::PACKET_HEADER_LEN;
                let mut has_data = false;
                while pos < packet.len() {
                    if matches!(wire::parse_frame(packet, &mut pos), Some(Frame::Data { .. })) {
                        has_data = true;
                    }
                }
                has_data
            }) {
                if let Some(size) = sender.poll_transmit(now_us, &mut out) {
                    packets.push(out[..size].to_vec());
                    break;
                }
                now_us += 1_000;
            }
            now_us += 1_000;
        }
        for _ in 0..100 {
            if let Some(size) = sender.poll_transmit(now_us, &mut out) {
                packets.push(out[..size].to_vec());
            } else if sender.parity_pending == 0 {
                break;
            }
            now_us += 1_000;
        }
        let packet_frames = packets
            .iter()
            .map(|packet| {
                let mut pos = wire::PACKET_HEADER_LEN;
                let mut data = Vec::new();
                let mut parity = Vec::new();
                while pos < packet.len() {
                    match wire::parse_frame(packet, &mut pos).expect("valid frame") {
                        Frame::Data { sn, .. } => data.push(sn),
                        Frame::Parity { first, count, .. } => parity.push((first, count)),
                        _ => {}
                    }
                }
                (data, parity)
            })
            .collect::<Vec<_>>();
        assert_eq!(streams.len(), 4);
        let tail_packet = packet_frames.iter().rposition(|(data, _)| !data.is_empty()).expect("tail data packet");
        let tail_sn = *packet_frames[tail_packet].0.last().expect("tail segment number");
        assert!(packet_frames.iter().any(|(_, parity)| !parity.is_empty()), "parity must be emitted");
        assert!(packet_frames.iter().all(|(data, parity)| data.is_empty() || parity.is_empty()), "parity must not share a datagram with data");
        assert!(packet_frames[tail_packet + 1..].iter().any(|(_, parity)| {
            parity.iter().any(|&(first, count)| (first..first + count as u32).contains(&tail_sn))
        }), "tail data must have a later independent repair packet");
    }

    #[test]
    fn fitting_parity_is_sent_before_an_oversized_retransmission() {
        let config = Config::for_policy(RecoveryPolicy::Fast);
        let mut sender = Connection::new(config, 0);
        let old_stream = sender.open_stream(Priority::Normal).expect("old stream");
        assert_eq!(sender.send_stream(0, old_stream, &vec![7; sender.max_segment]), sender.max_segment);
        let mut out = vec![0; sender.config.max_packet_size];
        let old_size = sender.poll_transmit(0, &mut out).expect("pre-cap packet");
        assert!(old_size > 1100);
        assert!(!sender.try_set_send_packet_size(1100));

        sender.segments[0].in_flight = false;
        sender.retransmit.insert((false, 0));
        sender.segments.extend((1..65).map(|_| Segment {
            data: vec![3; 32],
            stream: old_stream,
            headed: false,
            urgent: false,
            acked: false,
            in_flight: true,
            sent_before: true,
        }));
        sender.snd_sent = 65;
        sender.in_flight = 64;
        sender.parity_pending = 2;
        sender.parity_target = 2;
        sender.parity_flush_at = 0;

        let size = sender.poll_transmit(1, &mut out).expect("fitting parity should be emitted");
        assert!(size <= 1100, "parity packet exceeded the deferred cap: {size}");
        let mut pos = wire::PACKET_HEADER_LEN;
        assert!(matches!(wire::parse_frame(&out[..size], &mut pos), Some(Frame::Parity { .. })));
        assert_eq!(pos, size, "the oversized retransmission must remain queued for its own packet");
        assert_eq!(sender.next_retransmit(), Some((false, 0)));
    }

    #[test]
    fn oversized_legacy_in_flight_does_not_stall_deferred_mtu_shrink() {
        let mut sender = Connection::new(Config::default(), 0);
        let legacy_stream = sender.open_stream(Priority::Normal).expect("legacy stream");
        let legacy_payload_len = sender.max_segment - STREAM_HEADER_LEN;
        assert_eq!(sender.send_stream(0, legacy_stream, &vec![7; legacy_payload_len]), legacy_payload_len);
        let mut out = vec![0; sender.config.max_packet_size];
        let legacy_size = sender.poll_transmit(0, &mut out).expect("pre-cap packet");
        assert!(legacy_size > 1100);
        assert!(sender.next_stream().is_none());
        assert!(!sender.try_set_send_packet_size(1100));

        assert_eq!(sender.in_flight, 1);
        assert_eq!(sender.send_progress(3_000_000).stalled_us, 0);
        let retransmit_size = sender.poll_transmit(3_000_000, &mut out).expect("oversized retransmit");
        assert!(retransmit_size > 1100);
        assert_eq!(sender.send_progress(3_000_000).stalled_us, 0);

        let fresh_stream = sender.open_stream(Priority::Normal).expect("fresh stream");
        assert_eq!(sender.send_stream(3_000_000, fresh_stream, b"fresh"), 5);
        assert_eq!(sender.send_progress(3_000_000).stalled_us, 0);
        let fresh_size = sender.poll_transmit(3_000_000, &mut out).expect("capped packet");
        assert!(fresh_size <= 1100);
        assert_eq!(sender.send_progress(6_000_000).stalled_us, 3_000_000);
    }
}

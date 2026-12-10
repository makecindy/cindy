use alloc::collections::{BTreeMap, VecDeque};
use alloc::vec::Vec;

pub const DEFAULT_STREAM: u32 = 0;
pub(crate) const STREAM_HEADER_LEN: usize = 9;
pub(crate) const HEADED_LENGTH_BIT: u16 = 0x8000;
const FLAG_FIN: u8 = 1;
pub const PRIORITY_LEVELS: usize = 8;
const PRIORITIES: usize = PRIORITY_LEVELS;
const ROUND_QUANTUM: u32 = 8;
const STARVATION_LIMIT: u32 = 15;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Priority(u8);

#[allow(non_upper_case_globals)]
impl Priority {
    pub const Interactive: Priority = Priority(1);
    pub const Normal: Priority = Priority(3);
    pub const Background: Priority = Priority(6);

    pub const fn level(level: u8) -> Option<Priority> {
        if (level as usize) < PRIORITY_LEVELS { Some(Priority(level)) } else { None }
    }

    pub const fn value(self) -> u8 {
        self.0
    }

    pub const fn is_urgent(self) -> bool {
        self.0 <= Priority::Interactive.0
    }

    fn rank(self) -> usize {
        self.0 as usize
    }

    pub(crate) fn is_lower_than(self, other: Priority) -> bool {
        self.rank() > other.rank()
    }

    pub(crate) fn is_lowest(self) -> bool {
        self.rank() == PRIORITIES - 1
    }
}

impl Default for Priority {
    fn default() -> Self {
        Priority::Normal
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StreamProgress {
    pub acked_bytes: u64,
    pub buffered: usize,
    pub stalled_us: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SendProgress {
    pub queued: [usize; PRIORITY_LEVELS],
    pub stalled_us: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamEvent {
    Opened(u32),
    Finished(u32),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct StreamHeader {
    pub(crate) stream: u32,
    pub(crate) seq: u32,
    pub(crate) fin: bool,
}

impl StreamHeader {
    pub(crate) fn write(self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.stream.to_be_bytes());
        out.extend_from_slice(&self.seq.to_be_bytes());
        out.push(if self.fin { FLAG_FIN } else { 0 });
    }

    pub(crate) fn parse(body: &[u8]) -> Option<Self> {
        let bytes = body.get(..STREAM_HEADER_LEN)?;
        Some(Self {
            stream: u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            seq: u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
            fin: bytes[8] & FLAG_FIN != 0,
        })
    }
}

pub(crate) struct SendStream {
    pub(crate) priority: Priority,
    pub(crate) pending: VecDeque<u8>,
    pub(crate) unacked: usize,
    pub(crate) outstanding: usize,
    pub(crate) next_seq: u64,
    pub(crate) credit_end: u64,
    pub(crate) finishing: bool,
    pub(crate) fin_sent: bool,
    pub(crate) acked: u64,
    pub(crate) progress_at: u64,
}

impl SendStream {
    pub(crate) fn new(priority: Priority, credit_end: u64) -> Self {
        Self { priority, pending: VecDeque::new(), unacked: 0, outstanding: 0, next_seq: 0, credit_end, finishing: false, fin_sent: false, acked: 0, progress_at: 0 }
    }

    pub(crate) fn waiting(&self) -> bool {
        !self.pending.is_empty() || self.outstanding > 0
    }

    pub(crate) fn has_data(&self) -> bool {
        !self.pending.is_empty() || (self.finishing && !self.fin_sent)
    }

    pub(crate) fn is_done(&self) -> bool {
        self.fin_sent && self.pending.is_empty() && self.unacked == 0
    }

    pub(crate) fn take_pending(&mut self, count: usize, out: &mut Vec<u8>) {
        let (front, back) = self.pending.as_slices();
        let first = count.min(front.len());
        out.extend_from_slice(&front[..first]);
        out.extend_from_slice(&back[..count - first]);
        self.pending.drain(..count);
    }
}

#[derive(Default)]
pub(crate) struct Scheduler {
    last: [Option<u32>; PRIORITIES],
    quantum_left: [u32; PRIORITIES],
    waited: [u32; PRIORITIES],
}

impl Scheduler {
    pub(crate) fn pick(&self, streams: &BTreeMap<u32, SendStream>, mut ready: impl FnMut(u32, &SendStream) -> bool) -> Option<u32> {
        let mut candidates: [Option<u32>; PRIORITIES] = [None; PRIORITIES];
        let mut next_after_last: [Option<u32>; PRIORITIES] = [None; PRIORITIES];
        for (&id, stream) in streams {
            if !ready(id, stream) {
                continue;
            }
            let rank = stream.priority.rank();
            candidates[rank].get_or_insert(id);
            if self.last[rank] == Some(id) && self.quantum_left[rank] > 0 {
                next_after_last[rank] = Some(id);
            } else if self.last[rank].is_some_and(|last| id > last) {
                next_after_last[rank].get_or_insert(id);
            }
        }
        let choice = |rank: usize| next_after_last[rank].or(candidates[rank]);
        let highest = (0..PRIORITIES).find(|&rank| candidates[rank].is_some())?;
        if let Some(starved) = (highest + 1..PRIORITIES).rev().find(|&rank| candidates[rank].is_some() && self.waited[rank] >= STARVATION_LIMIT) {
            return choice(starved);
        }
        choice(highest)
    }

    pub(crate) fn record_retransmission(&mut self) {
        self.waited = [0; PRIORITIES];
    }

    pub(crate) fn record(&mut self, id: u32, priority: Priority, streams: &BTreeMap<u32, SendStream>) {
        let rank = priority.rank();
        self.quantum_left[rank] = if self.last[rank] == Some(id) { self.quantum_left[rank].saturating_sub(1) } else { ROUND_QUANTUM - 1 };
        self.last[rank] = Some(id);
        let mut waiting = [false; PRIORITIES];
        for stream in streams.values().filter(|stream| stream.has_data()) {
            waiting[stream.priority.rank()] = true;
        }
        for (other, waited) in self.waited.iter_mut().enumerate() {
            *waited = if other == rank || !waiting[other] { 0 } else if other > rank { waited.saturating_add(1) } else { *waited };
        }
    }
}

pub(crate) struct RecvStream {
    pub(crate) next_seq: u64,
    pub(crate) waiting: BTreeMap<u64, u64>,
    pub(crate) ready: VecDeque<Vec<u8>>,
    pub(crate) ready_offset: usize,
    pub(crate) fin_seq: Option<u64>,
    pub(crate) consumed: u64,
    pub(crate) granted_end: u64,
    pub(crate) grant_repeats: u8,
}

impl RecvStream {
    pub(crate) fn new(granted_end: u64) -> Self {
        Self {
            next_seq: 0,
            waiting: BTreeMap::new(),
            ready: VecDeque::new(),
            ready_offset: 0,
            fin_seq: None,
            consumed: 0,
            granted_end,
            grant_repeats: 0,
        }
    }

    pub(crate) fn is_drained(&self) -> bool {
        self.fin_seq.is_some_and(|fin| self.next_seq > fin) && self.ready.is_empty()
    }
}

use crate::parity::{MAX_COVERED, SYMBOLS};
use crate::stream::{HEADED_LENGTH_BIT, STREAM_HEADER_LEN};

const VERSION_BITS: u8 = 0xA0;
const VERSION_MASK: u8 = 0xE0;
const EAGER_ACK_FLAG: u8 = 0x10;
pub(crate) const PACKET_HEADER_LEN: usize = 3;
pub(crate) const DATA_HEADER_LEN: usize = 7;
pub(crate) const PARITY_HEADER_LEN: usize = 7;
const ACK_FIXED_LEN: usize = 14;
pub(crate) const PACKET_NUMBER_BITS: u32 = 20;
pub(crate) const ACK_NUMBER_BITS: u32 = 24;
pub(crate) const PARITY_FIRST_BITS: u32 = 16;
pub(crate) const SEQUENCE_BITS: u32 = 32;
const ACK_RANGE_LEN: usize = 4;
pub(crate) const MAX_ACK_RANGES: usize = 32;
const MAX_SENT_ACK_RANGES: usize = 8;
pub(crate) const RANGE_REPORT_ACKS: u32 = 32;

const FRAME_DATA: u8 = 1;
const FRAME_ACK: u8 = 2;
const FRAME_PING: u8 = 3;
const FRAME_PARITY: u8 = 4;
const FRAME_CREDIT: u8 = 5;
const FRAME_PATH_CHALLENGE: u8 = 6;
const FRAME_PATH_RESPONSE: u8 = 7;
const FRAME_PATH_CHALLENGE_SAME_ROUTE: u8 = 8;
const FRAME_CLOSE: u8 = 9;
pub(crate) const CREDIT_FRAME_LEN: usize = 9;
pub(crate) const PATH_FRAME_LEN: usize = 9;
pub(crate) const CLOSE_FRAME_LEN: usize = 1;

const ACK_DELAY_UNIT_US: u64 = 64;

pub(crate) struct AckFrame<'a> {
    pub(crate) largest: u32,
    pub(crate) delay_us: u64,
    pub(crate) una: u32,
    pub(crate) window: u32,
    pub(crate) first_run: u32,
    ranges: &'a [u8],
}

impl AckFrame<'_> {
    pub(crate) fn ranges(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.ranges
            .chunks_exact(ACK_RANGE_LEN)
            .map(|item| (u16::from_be_bytes([item[0], item[1]]) as u32, u16::from_be_bytes([item[2], item[3]]) as u32))
    }
}

pub(crate) enum Frame<'a> {
    Data { sn: u32, payload: &'a [u8], headed: bool },
    Ack(AckFrame<'a>),
    Ping,
    Parity { first: u32, count: u8, index: u8, length: u16, payload: &'a [u8] },
    Credit { stream: u32, end: u32 },
}

fn take<'a>(packet: &'a [u8], pos: &mut usize, len: usize) -> Option<&'a [u8]> {
    let end = pos.checked_add(len)?;
    let slice = packet.get(*pos..end)?;
    *pos = end;
    Some(slice)
}

fn take_u16(packet: &[u8], pos: &mut usize) -> Option<u16> {
    take(packet, pos, 2).map(|bytes| u16::from_be_bytes([bytes[0], bytes[1]]))
}

fn take_u24(packet: &[u8], pos: &mut usize) -> Option<u32> {
    take(packet, pos, 3).map(|bytes| u32::from_be_bytes([0, bytes[0], bytes[1], bytes[2]]))
}

fn take_u32(packet: &[u8], pos: &mut usize) -> Option<u32> {
    take(packet, pos, 4).map(|bytes| u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

pub(crate) fn parse_header(packet: &[u8]) -> Option<(u32, bool)> {
    if packet.len() < PACKET_HEADER_LEN || packet[0] & VERSION_MASK != VERSION_BITS {
        return None;
    }
    Some((u32::from_be_bytes([0, packet[0] & 0x0F, packet[1], packet[2]]), packet[0] & EAGER_ACK_FLAG != 0))
}

pub(crate) fn parse_frame<'a>(packet: &'a [u8], pos: &mut usize) -> Option<Frame<'a>> {
    match *take(packet, pos, 1)?.first()? {
        FRAME_DATA => {
            let sn = take_u32(packet, pos)?;
            let coded = take_u16(packet, pos)?;
            let headed = coded & HEADED_LENGTH_BIT != 0;
            let len = (coded & !HEADED_LENGTH_BIT) as usize;
            if len == 0 || (headed && len < STREAM_HEADER_LEN) {
                return None;
            }
            Some(Frame::Data { sn, payload: take(packet, pos, len)?, headed })
        }
        FRAME_ACK => {
            let largest = take_u24(packet, pos)?;
            let delay_us = take_u16(packet, pos)? as u64 * ACK_DELAY_UNIT_US;
            let una = take_u24(packet, pos)?;
            let window = take_u16(packet, pos)? as u32;
            let first_run = take_u16(packet, pos)? as u32;
            let count = *take(packet, pos, 1)?.first()? as usize;
            if first_run == 0 || count > MAX_ACK_RANGES {
                return None;
            }
            let ranges = take(packet, pos, count * ACK_RANGE_LEN)?;
            Some(Frame::Ack(AckFrame { largest, delay_us, una, window, first_run, ranges }))
        }
        FRAME_PING => Some(Frame::Ping),
        FRAME_PARITY => {
            let first = take_u16(packet, pos)? as u32;
            let count = *take(packet, pos, 1)?.first()?;
            let index = *take(packet, pos, 1)?.first()?;
            let length = take_u16(packet, pos)?;
            if count < 2 || count as u64 > MAX_COVERED || index >= SYMBOLS || *pos == packet.len() {
                return None;
            }
            let payload = take(packet, pos, packet.len() - *pos)?;
            Some(Frame::Parity { first, count, index, length, payload })
        }
        FRAME_CREDIT => Some(Frame::Credit { stream: take_u32(packet, pos)?, end: take_u32(packet, pos)? }),
        _ => None,
    }
}

pub(crate) fn write_header(out: &mut [u8], packet_number: u64, eager_ack: bool) -> usize {
    let [_, high, middle, low] = (packet_number as u32).to_be_bytes();
    out[0] = VERSION_BITS | if eager_ack { EAGER_ACK_FLAG } else { 0 } | (high & 0x0F);
    out[1] = middle;
    out[2] = low;
    PACKET_HEADER_LEN
}

pub(crate) fn write_data(out: &mut [u8], used: usize, sn: u64, payload: &[u8], headed: bool) -> usize {
    let end = used + DATA_HEADER_LEN;
    out[used] = FRAME_DATA;
    out[used + 1..used + 5].copy_from_slice(&(sn as u32).to_be_bytes());
    let coded = payload.len() as u16 | if headed { HEADED_LENGTH_BIT } else { 0 };
    out[used + 5..end].copy_from_slice(&coded.to_be_bytes());
    out[end..end + payload.len()].copy_from_slice(payload);
    end + payload.len()
}

pub(crate) fn write_parity(out: &mut [u8], used: usize, first: u64, count: u8, index: u8, length: u16, payload: &[u8]) -> usize {
    let end = used + PARITY_HEADER_LEN;
    out[used] = FRAME_PARITY;
    out[used + 1..used + 3].copy_from_slice(&(first as u16).to_be_bytes());
    out[used + 3] = count;
    out[used + 4] = index;
    out[used + 5..end].copy_from_slice(&length.to_be_bytes());
    out[end..end + payload.len()].copy_from_slice(payload);
    end + payload.len()
}

pub(crate) fn write_credit(out: &mut [u8], used: usize, stream: u32, end: u64) -> usize {
    out[used] = FRAME_CREDIT;
    out[used + 1..used + 5].copy_from_slice(&stream.to_be_bytes());
    out[used + 5..used + CREDIT_FRAME_LEN].copy_from_slice(&(end as u32).to_be_bytes());
    used + CREDIT_FRAME_LEN
}

pub(crate) fn write_ping(out: &mut [u8], used: usize) -> usize {
    out[used] = FRAME_PING;
    used + 1
}

pub(crate) fn write_path_frame(out: &mut [u8], frame: PathFrame, value: u64) {
    out[0] = match frame {
        PathFrame::Challenge { same_route: false } => FRAME_PATH_CHALLENGE,
        PathFrame::Challenge { same_route: true } => FRAME_PATH_CHALLENGE_SAME_ROUTE,
        PathFrame::Response => FRAME_PATH_RESPONSE,
    };
    out[1..PATH_FRAME_LEN].copy_from_slice(&value.to_be_bytes());
    out[PATH_FRAME_LEN..].fill(0);
}

pub(crate) fn write_close_frame(out: &mut [u8]) {
    out[0] = FRAME_CLOSE;
}

pub(crate) fn is_close_frame(frames: &[u8]) -> bool {
    frames == [FRAME_CLOSE]
}

pub(crate) fn is_path_frame(frames: &[u8]) -> bool {
    matches!(frames.first(), Some(&FRAME_PATH_CHALLENGE | &FRAME_PATH_RESPONSE | &FRAME_PATH_CHALLENGE_SAME_ROUTE))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PathFrame {
    Challenge { same_route: bool },
    Response,
}

pub(crate) fn parse_path_frame(frames: &[u8]) -> Option<(PathFrame, u64)> {
    let value = u64::from_be_bytes(frames.get(1..PATH_FRAME_LEN)?.try_into().ok()?);
    if frames[PATH_FRAME_LEN..].iter().any(|&byte| byte != 0) {
        return None;
    }
    let frame = match frames[0] {
        FRAME_PATH_RESPONSE => PathFrame::Response,
        FRAME_PATH_CHALLENGE_SAME_ROUTE => PathFrame::Challenge { same_route: true },
        _ => PathFrame::Challenge { same_route: false },
    };
    Some((frame, value))
}

pub(crate) fn write_ack(
    out: &mut [u8],
    used: usize,
    received: impl DoubleEndedIterator<Item = (u64, u64, bool)>,
    late_packets: &[u64],
    delay_us: u64,
    una: u64,
    window: u32,
) -> usize {
    let mut newest_first = received.rev();
    let Some((first_low, first_high, _)) = newest_first.next() else {
        return used;
    };
    if used + ACK_FIXED_LEN > out.len() {
        return used;
    }
    let first_run = (first_high - first_low + 1).min(u16::MAX as u64);
    let header = used;
    out[header] = FRAME_ACK;
    out[header + 1..header + 4].copy_from_slice(&(first_high as u32).to_be_bytes()[1..]);
    out[header + 4..header + 6].copy_from_slice(&((delay_us / ACK_DELAY_UNIT_US).min(u16::MAX as u64) as u16).to_be_bytes());
    out[header + 6..header + 9].copy_from_slice(&(una as u32).to_be_bytes()[1..]);
    out[header + 9..header + 11].copy_from_slice(&(window.min(u16::MAX as u32) as u16).to_be_bytes());
    out[header + 11..header + 13].copy_from_slice(&(first_run as u16).to_be_bytes());

    let mut cursor = header + ACK_FIXED_LEN;
    let mut count = 0usize;
    let mut previous_low = first_high + 1 - first_run;
    for (low, high, fresh) in newest_first {
        if cursor + ACK_RANGE_LEN > out.len() {
            break;
        }
        let stale = count >= MAX_SENT_ACK_RANGES || !fresh;
        if stale && !late_packets.iter().any(|&number| low <= number && number <= high) {
            continue;
        }
        let gap = previous_low - high - 1;
        let run = high - low + 1;
        if gap == 0 || gap > u16::MAX as u64 || run > u16::MAX as u64 {
            break;
        }
        out[cursor..cursor + 2].copy_from_slice(&(gap as u16).to_be_bytes());
        out[cursor + 2..cursor + 4].copy_from_slice(&(run as u16).to_be_bytes());
        cursor += ACK_RANGE_LEN;
        count += 1;
        previous_low = low;
    }
    out[header + 13] = count as u8;
    cursor
}

pub(crate) fn expand(truncated: u32, expected: u64, bits: u32) -> u64 {
    let window = 1u64 << bits;
    let half = window / 2;
    let candidate = (expected & !(window - 1)) | truncated as u64;
    if candidate + half <= expected {
        candidate + window
    } else if candidate > expected + half && candidate >= window {
        candidate - window
    } else {
        candidate
    }
}

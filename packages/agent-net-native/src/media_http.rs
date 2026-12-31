use std::{collections::{BTreeMap, VecDeque}, io::{Read, Write}, net::{Shutdown, SocketAddr, TcpListener, TcpStream},
    sync::{Arc, Condvar, Mutex, atomic::{AtomicBool, AtomicU64, Ordering}, mpsc::{self, SyncSender}}, thread, time::{Duration, Instant}};
use serde_json::{Value, json};
use crate::{bytes, crypto::NativeCrypto, encoded, text};

const BLOCK: u64 = 1024 * 1024;
const CLIENT_LIMIT: usize = 4;
const HEADER_LIMIT: usize = 8192;
const DISCONNECT_POLL: Duration = Duration::from_millis(250);
const SEEK_RECHECK: Duration = Duration::from_millis(25);
const CLIENT_WAIT: Duration = Duration::from_millis(500);
const INACTIVITY: Duration = Duration::from_secs(60);
#[derive(Clone, Copy)]
struct Timing { disconnect_poll: Duration, seek_recheck: Duration, client_wait: Duration }
const DEFAULT_TIMING: Timing = Timing {
    disconnect_poll: DISCONNECT_POLL, seek_recheck: SEEK_RECHECK, client_wait: CLIENT_WAIT,
};
struct Ticket {
    length: usize, sender: SyncSender<Result<Vec<u8>, ()>>,
    queued: bool, loaded: u64, last_progress: Instant,
}
impl Ticket {
    fn update(&mut self, state: &str, loaded: u64, now: Instant) -> Result<(), &'static str> {
        if loaded > 2 * BLOCK + 32 || loaded < self.loaded || !["queued", "active"].contains(&state) {
            return Err("INVALID_MEDIA_PROGRESS");
        }
        if state == "queued" {
            if self.loaded != 0 || loaded != 0 { return Err("INVALID_MEDIA_PROGRESS"); }
            self.queued = true;
        } else {
            if self.queued || loaded > self.loaded { self.last_progress = now; }
            self.queued = false; self.loaded = loaded;
        }
        Ok(())
    }
    fn expired(&self, now: Instant, last_poll: Instant) -> bool {
        now.duration_since(if self.queued { last_poll } else { self.last_progress }) >= INACTIVITY
    }
}
#[derive(Clone)]
struct Request { id: u64, start: u64, end: u64 }
struct Shared {
    stopped: AtomicBool, sequence: AtomicU64, last_poll: Mutex<Instant>,
    clients: Mutex<BTreeMap<u64, TcpStream>>, client_released: Condvar, waiting_for_slot: AtomicBool,
    requests: Mutex<VecDeque<Request>>, tickets: Mutex<BTreeMap<u64, Ticket>>,
    timing: Timing,
    #[cfg(test)] poll_counts: Mutex<BTreeMap<u64, u64>>,
    #[cfg(test)] poll_event: Condvar,
}
impl Shared {
    fn expired(&self, id: u64, now: Instant) -> bool {
        let last_poll = *self.last_poll.lock().unwrap();
        self.tickets.lock().unwrap().get(&id).is_some_and(|t| t.expired(now, last_poll))
    }
    #[cfg(test)]
    fn note_waiting(&self) {
        let _guard = self.poll_counts.lock().unwrap();
        self.poll_event.notify_all();
    }
    #[cfg(not(test))]
    fn note_waiting(&self) {}
    #[cfg(test)]
    fn note_poll(&self, client_id: u64) {
        let mut counts = self.poll_counts.lock().unwrap();
        *counts.entry(client_id).or_insert(0) += 1;
        self.poll_event.notify_all();
    }
    #[cfg(not(test))]
    fn note_poll(&self, _client_id: u64) {}
}
pub struct MediaHttp { shared: Arc<Shared>, address: SocketAddr }
impl Drop for MediaHttp {
    fn drop(&mut self) {
        self.shared.stopped.store(true, Ordering::Release);
        self.shared.tickets.lock().unwrap().clear();
        for stream in self.shared.clients.lock().unwrap().values() { let _ = stream.shutdown(Shutdown::Both); }
        self.shared.client_released.notify_all();
        let _ = TcpStream::connect_timeout(&self.address, Duration::from_millis(50));
    }
}
impl MediaHttp {
    pub fn start(command: &Value) -> Result<(Self, Value), &'static str> {
        Self::start_with_timing(command, DEFAULT_TIMING)
    }
    fn start_with_timing(command: &Value, timing: Timing) -> Result<(Self, Value), &'static str> {
        let size = command["size"].as_u64().filter(|n| *n <= 2 * 1024 * 1024 * 1024).ok_or("INVALID_MEDIA_SIZE")?;
        let prefix = command["prefixBytes"].as_u64().filter(|n| *n <= BLOCK && *n <= size).unwrap_or(0);
        let block = command["blockBytes"].as_u64().filter(|n| (64 * 1024..=BLOCK).contains(n)).unwrap_or(BLOCK);
        let content_type = text(command, "contentType")?;
        if content_type.len() > 128 || !content_type.bytes().all(|b| b.is_ascii_alphanumeric() || b"/._+-".contains(&b)) || !content_type.contains('/') {
            return Err("INVALID_MEDIA_CONTENT_TYPE");
        }
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| "MEDIA_HTTP_BIND_FAILED")?;
        let address = listener.local_addr().map_err(|_| "MEDIA_HTTP_BIND_FAILED")?;
        let port = address.port();
        let token = encoded(&NativeCrypto::random::<32>());
        let path = format!("/{token}");
        let url = format!("http://127.0.0.1:{port}{path}");
        let shared = Arc::new(Shared { stopped: AtomicBool::new(false), sequence: AtomicU64::new(1), last_poll: Mutex::new(Instant::now()),
            clients: Mutex::new(BTreeMap::new()), client_released: Condvar::new(), waiting_for_slot: AtomicBool::new(false),
            requests: Mutex::new(VecDeque::new()), tickets: Mutex::new(BTreeMap::new()), timing,
            #[cfg(test)] poll_counts: Mutex::new(BTreeMap::new()),
            #[cfg(test)] poll_event: Condvar::new() });
        let worker = shared.clone(); let content_type = content_type.to_owned();
        thread::spawn(move || {
            while !worker.stopped.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, source)) => {
                        if worker.stopped.load(Ordering::Acquire) { break; }
                        if !source.ip().is_loopback() { continue; }
                        let mut clients = worker.clients.lock().unwrap();
                        if clients.len() >= CLIENT_LIMIT {
                            worker.waiting_for_slot.store(true, Ordering::Release);
                            worker.note_waiting();
                            (clients, _) = worker.client_released.wait_timeout_while(
                                clients, worker.timing.client_wait,
                                |open| open.len() >= CLIENT_LIMIT && !worker.stopped.load(Ordering::Acquire),
                            ).unwrap();
                            worker.waiting_for_slot.store(false, Ordering::Release);
                        }
                        if worker.stopped.load(Ordering::Acquire) { break; }
                        if clients.len() >= CLIENT_LIMIT {
                            drop(clients);
                            let _ = reject_busy(stream);
                            continue;
                        }
                        let client_id = worker.sequence.fetch_add(1, Ordering::Relaxed);
                        let Ok(copy) = stream.try_clone() else { continue; };
                        clients.insert(client_id, copy); drop(clients);
                        let state = worker.clone(); let path = path.clone(); let kind = content_type.clone();
                        thread::spawn(move || {
                            let _ = serve(&mut stream, &state, client_id, size, &kind, &path, prefix, block);
                            let _ = stream.shutdown(Shutdown::Both);
                            state.clients.lock().unwrap().remove(&client_id);
                            state.client_released.notify_one();
                        });
                    }
                    Err(_) => break,
                }
            }
        });
        Ok((Self { shared, address }, json!({"url":url,"progress":true})))
    }
    pub fn command(&self, command: &Value) -> Result<Value, &'static str> {
        match text(command, "op")? {
            "httpMediaPoll" => {
                let now = Instant::now();
                *self.shared.last_poll.lock().unwrap() = now;
                let requests: Vec<_> = self.shared.requests.lock().unwrap().drain(..).collect();
                let mut tickets = self.shared.tickets.lock().unwrap();
                for r in &requests { if let Some(ticket) = tickets.get_mut(&r.id) {
                    ticket.queued = false; ticket.last_progress = now;
                } }
                if let Some(updates) = command.get("updates") {
                    let updates = updates.as_array().filter(|u| u.len() <= CLIENT_LIMIT).ok_or("INVALID_MEDIA_PROGRESS")?;
                    for update in updates {
                        let id = update["id"].as_u64().ok_or("INVALID_MEDIA_REQUEST")?;
                        let loaded = update["loaded"].as_u64().ok_or("INVALID_MEDIA_PROGRESS")?;
                        if let Some(ticket) = tickets.get_mut(&id) {
                            ticket.update(text(update, "state")?, loaded, now)?;
                        }
                    }
                }
                let requests: Vec<_> = requests.into_iter().filter(|r| tickets.contains_key(&r.id)).map(|r|
                    json!({"id":r.id,"start":r.start,"end":r.end})).collect();
                if command["progress"].as_bool() == Some(true) {
                    let jobs = command["jobs"].as_array().filter(|v| v.len() <= CLIENT_LIMIT).ok_or("INVALID_MEDIA_REQUEST")?;
                    let active: Vec<_> = jobs.iter().filter_map(|id| id.as_u64()).filter(|id| tickets.contains_key(id)).collect();
                    Ok(json!({"requests":requests,"active":active}))
                } else { Ok(json!(requests)) }
            }
            "httpMediaReply" => {
                let id = command["id"].as_u64().ok_or("INVALID_MEDIA_REQUEST")?;
                let Some(ticket) = self.shared.tickets.lock().unwrap().remove(&id) else { return Ok(json!(false)); };
                let data = if command.get("data").is_some() { bytes(&command["data"])? } else {
                    let _ = ticket.sender.send(Err(())); return Ok(json!(true));
                };
                if data.len() != ticket.length { return Err("INVALID_MEDIA_CHUNK"); }
                Ok(json!(ticket.sender.send(Ok(data)).is_ok()))
            }
            _ => Err("UNKNOWN_NATIVE_OPERATION"),
        }
    }
}
fn interval(input: Option<&str>, size: u64) -> Option<(u64, u64)> {
    if size == 0 { return if input.is_none() { Some((0, 0)) } else { None }; }
    let Some(input) = input else { return Some((0, size - 1)); };
    let (start, end) = input.strip_prefix("bytes=")?.split_once('-')?;
    if start.is_empty() {
        let count: u64 = end.parse().ok()?; return (count > 0).then_some((size.saturating_sub(count), size - 1));
    }
    let start: u64 = start.parse().ok()?;
    let end: u64 = if end.is_empty() { size - 1 } else { end.parse().ok()? };
    (start < size && end >= start).then_some((start, end.min(size - 1)))
}
fn block_end(start: u64, end: u64, prefix: u64, block: u64) -> u64 {
    if prefix == 0 { return end.min(start + block - 1); }
    if start < prefix { return end.min(prefix - 1); }
    end.min(start + block - 1 - (start - prefix) % block)
}
fn reject_busy(mut stream: TcpStream) -> std::io::Result<()> {
    stream.write_all(b"HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")?;
    stream.shutdown(Shutdown::Write)?;
    stream.set_nonblocking(true)?;
    match std::io::copy(&mut stream.take(HEADER_LIMIT as u64), &mut std::io::sink()) {
        Err(error) if error.kind() != std::io::ErrorKind::WouldBlock => Err(error),
        _ => Ok(()),
    }
}
fn serve(stream: &mut TcpStream, state: &Shared, client_id: u64, size: u64, kind: &str, path: &str, prefix: u64, block: u64) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut bytes = Vec::new();
    while !bytes.windows(4).any(|v| v == b"\r\n\r\n") {
        let mut buffer = [0; 1024]; let n = stream.read(&mut buffer)?;
        if n == 0 || bytes.len() + n > HEADER_LIMIT { return Ok(()); } bytes.extend_from_slice(&buffer[..n]);
    }
    let Ok(header) = std::str::from_utf8(&bytes) else { return Ok(()); };
    let mut lines = header.split("\r\n"); let parts: Vec<_> = lines.next().unwrap_or("").split(' ').collect();
    if parts.len() != 3 || parts[1] != path || !["GET", "HEAD"].contains(&parts[0]) {
        return stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
    let mut range = None;
    for line in lines.take_while(|s| !s.is_empty()) {
        if let Some((key, value)) = line.split_once(':') { if key.eq_ignore_ascii_case("range") {
            if range.is_some() { return Ok(()); } range = Some(value.trim());
        } }
    }
    let Some((mut start, end)) = interval(range, size) else {
        return stream.write_all(format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{size}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes());
    };
    let status = if range.is_some() { "206 Partial Content" } else { "200 OK" };
    let length = if size == 0 { 0 } else { end - start + 1 };
    let content_range = if range.is_some() { format!("Content-Range: bytes {start}-{end}/{size}\r\n") } else { String::new() };
    stream.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nContent-Type: {kind}\r\nAccept-Ranges: bytes\r\n{content_range}Cache-Control: no-store\r\nConnection: close\r\n\r\n").as_bytes())?;
    if parts[0] == "HEAD" || size == 0 { return Ok(()); }
    while start <= end && !state.stopped.load(Ordering::Acquire) {
        let to = block_end(start, end, prefix, block);
        let id = state.sequence.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::sync_channel(1);
        state.tickets.lock().unwrap().insert(id, Ticket { length: (to - start + 1) as usize, sender, queued: true, loaded: 0, last_progress: Instant::now() });
        state.requests.lock().unwrap().push_back(Request { id, start, end: to });
        let result = loop {
            let poll = if state.waiting_for_slot.load(Ordering::Acquire) { state.timing.seek_recheck } else { state.timing.disconnect_poll };
            state.note_poll(client_id);
            match receiver.recv_timeout(poll) {
                Ok(result) => break Some(result),
                Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if state.stopped.load(Ordering::Acquire) { break None; }
            let now = Instant::now();
            if state.expired(id, now) { break None; }
            stream.set_nonblocking(true)?;
            let disconnected = match stream.peek(&mut [0; 1]) {
                Ok(0) => true,
                Err(error) => error.kind() != std::io::ErrorKind::WouldBlock,
                _ => false,
            };
            stream.set_nonblocking(false)?;
            if disconnected { break None; }
        };
        state.tickets.lock().unwrap().remove(&id);
        state.requests.lock().unwrap().retain(|r| r.id != id);
        let Some(Ok(data)) = result else { break; };
        stream.write_all(&data)?; start = to + 1;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn open_range(server: &MediaHttp, path: &str, offset: usize) -> TcpStream {
        let mut socket = TcpStream::connect(server.address).unwrap();
        socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        write!(socket, "GET /{path} HTTP/1.1\r\nRange: bytes={offset}-\r\n\r\n").unwrap();
        socket
    }

    #[track_caller]
    fn status(socket: &mut TcpStream) -> u16 {
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            socket.read_exact(&mut byte).unwrap();
            bytes.push(byte[0]);
        }
        std::str::from_utf8(&bytes[9..12]).unwrap().parse().unwrap()
    }

    #[test]
    fn seek_can_reuse_a_disconnecting_client_without_exceeding_the_read_limit() {
        check_seek_replaces_client(3, false, DEFAULT_TIMING);
    }

    #[test]
    fn seek_rechecks_when_the_oldest_client_disconnects_after_the_first_poll() {
        check_seek_replaces_client(0, true, Timing {
            disconnect_poll: Duration::from_millis(600),
            seek_recheck: Duration::from_millis(10),
            client_wait: Duration::from_millis(1_000),
        });
    }

    fn fill_clients(server: &MediaHttp, path: &str) -> Vec<TcpStream> {
        (0..4).map(|i| {
            let mut socket = open_range(server, path, i * 1024);
            assert_eq!(status(&mut socket), 206);
            socket
        }).collect()
    }

    fn wait_for_first_poll(server: &MediaHttp, target_client: u64) {
        let counts = server.shared.poll_counts.lock().unwrap();
        let (_guard, timeout) = server.shared.poll_event.wait_timeout_while(
            counts, Duration::from_secs(2),
            |seen| seen.get(&target_client).copied().unwrap_or(0) == 0,
        ).unwrap();
        assert!(!timeout.timed_out());
    }

    fn wait_for_slot_wait(server: &MediaHttp, target_client: u64, after_first_poll: bool) {
        let mut counts = server.shared.poll_counts.lock().unwrap();
        let (guard, timeout) = server.shared.poll_event.wait_timeout_while(
            counts, Duration::from_secs(2),
            |_| !server.shared.waiting_for_slot.load(Ordering::Acquire),
        ).unwrap();
        assert!(!timeout.timed_out());
        counts = guard;
        if !after_first_poll { return; }
        let baseline = counts.get(&target_client).copied().unwrap_or(0).max(1);
        let (_guard, timeout) = server.shared.poll_event.wait_timeout_while(
            counts, Duration::from_secs(2),
            |seen| seen.get(&target_client).copied().unwrap_or(0) <= baseline,
        ).unwrap();
        assert!(!timeout.timed_out());
    }

    fn check_seek_replaces_client(index: usize, after_first_poll: bool, timing: Timing) {
        let (server, info) = MediaHttp::start_with_timing(&json!({"size":1048576,"contentType":"video/mp4"}), timing).unwrap();
        let path = info["url"].as_str().unwrap().rsplit('/').next().unwrap();
        let mut open = fill_clients(&server, path);
        let target_client = *server.shared.clients.lock().unwrap().keys().nth(index).unwrap();
        wait_for_first_poll(&server, target_client);
        let mut next = open_range(&server, path, 8192);
        wait_for_slot_wait(&server, target_client, after_first_poll);
        drop(open.remove(index));
        assert_eq!(status(&mut next), 206);
        assert!(server.shared.clients.lock().unwrap().len() <= 4);
        let mut busy = open_range(&server, path, 16384);
        assert_eq!(status(&mut busy), 503);
        assert_eq!(busy.read(&mut [0; 1]).unwrap(), 0);
        assert!(server.shared.tickets.lock().unwrap().len() <= 4);
    }

    #[test]
    fn incomplete_busy_request_does_not_block_the_next_seek() {
        let (server, info) = MediaHttp::start(&json!({"size":1048576,"contentType":"video/mp4"})).unwrap();
        let path = info["url"].as_str().unwrap().rsplit('/').next().unwrap();
        let mut open = fill_clients(&server, path);
        let mut partial = TcpStream::connect(server.address).unwrap();
        partial.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        write!(partial, "GET /{path} HTTP/1.1\r\nX-Padding: {}", "a".repeat(4096)).unwrap();
        assert_eq!(status(&mut partial), 503);
        assert_eq!(partial.read(&mut [0; 1]).unwrap(), 0);
        drop(open.pop());
        let mut next = open_range(&server, path, 8192);
        assert_eq!(status(&mut next), 206);
    }

    #[test]
    fn delivers_verified_prefix_first_and_realigns_seek_reads() {
        let prefix = 128 * 1024;
        let block = 256 * 1024;
        assert_eq!(block_end(0, 1, prefix, block), 1);
        assert_eq!(block_end(2, BLOCK, prefix, block), prefix - 1);
        assert_eq!(block_end(prefix, BLOCK, prefix, block), prefix + block - 1);
        assert_eq!(block_end(prefix + block + 37, BLOCK, prefix, block), prefix + 2 * block - 1);
        assert_eq!(block_end(BLOCK - 17, BLOCK, prefix, block), BLOCK);
        assert_eq!(block_end(37, 2 * BLOCK, 0, BLOCK), BLOCK + 36);
    }
    #[test]
    fn progress_and_queue_have_separate_idle_budgets() {
        let now = Instant::now(); let (sender, _) = mpsc::sync_channel(1);
        let mut ticket = Ticket { length: 16, sender, queued: true, loaded: 0, last_progress: now };
        assert!(!ticket.expired(now + Duration::from_secs(120), now + Duration::from_secs(119)));
        assert!(ticket.expired(now + INACTIVITY, now));
        ticket.update("active", 0, now + Duration::from_secs(120)).unwrap();
        for loaded in 1..=16 {
            let time = now + Duration::from_secs(120 + loaded * 59);
            assert!(!ticket.expired(time, time));
            ticket.update("active", loaded, time).unwrap();
        }
        let last = ticket.last_progress;
        ticket.update("active", 16, last + Duration::from_secs(59)).unwrap();
        assert!(ticket.expired(last + INACTIVITY, last + INACTIVITY));
        assert!(ticket.update("queued", 16, last).is_err());
        assert!(ticket.update("active", 15, last).is_err());
        assert!(ticket.update("active", 2 * BLOCK + 33, last).is_err());
    }
    #[test]
    fn reply_handoff_is_not_mistaken_for_ticket_expiry() {
        let now = Instant::now(); let (sender, receiver) = mpsc::sync_channel(1);
        let state = Shared { stopped: AtomicBool::new(false), sequence: AtomicU64::new(1),
            last_poll: Mutex::new(now), clients: Mutex::new(BTreeMap::new()), client_released: Condvar::new(), waiting_for_slot: AtomicBool::new(false),
            requests: Mutex::new(VecDeque::new()),
            tickets: Mutex::new(BTreeMap::from([(1, Ticket { length: 1, sender, queued: false, loaded: 0, last_progress: now })])),
            timing: DEFAULT_TIMING, poll_counts: Mutex::new(BTreeMap::new()), poll_event: Condvar::new() };
        assert!(state.expired(1, now + INACTIVITY));
        let reply = state.tickets.lock().unwrap().remove(&1).unwrap();
        assert!(!state.expired(1, now + INACTIVITY));
        reply.sender.send(Ok(vec![74])).unwrap();
        assert_eq!(receiver.try_recv().unwrap().unwrap(), vec![74]);
    }

}

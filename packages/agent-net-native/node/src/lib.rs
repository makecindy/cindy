use std::{
    collections::BTreeMap,
    net::UdpSocket,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, Mutex, OnceLock, atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering}},
    thread,
    time::Instant,
};
use cindy_agent_net_native::{NativeEngine, Waiter, create as create_engine};
use napi::{Env, JsBuffer};
use napi_derive::napi;
use serde_json::{Value, json};

const MAX_COMMAND: usize = 2 * 1024 * 1024;
const MAX_IO: usize = 4 * 1024 * 1024;
const MAX_PUMP_WAIT_MS: u64 = 250;
const BATCH_US: u64 = 1_000;

fn micros() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_micros() as u64
}

struct Cell(NativeEngine);
unsafe impl Send for Cell {}

struct Shared {
    engine: Mutex<Option<Cell>>,
    notified: AtomicBool,
    read_at: AtomicU64,
    closed: AtomicBool,
    wake: UdpSocket,
}
impl Shared {
    fn with<T>(&self, call: impl FnOnce(&mut NativeEngine) -> Result<T, &'static str>) -> Result<T, &'static str> {
        let mut guard = self.engine.lock().map_err(|_| "NATIVE_ENGINE_FAILURE")?;
        let cell = guard.as_mut().ok_or("AGENT_NET_ENGINE_CLOSED")?;
        match catch_unwind(AssertUnwindSafe(|| call(&mut cell.0))) {
            Ok(result) => result,
            Err(_) => { cell.0.poison(); Err("NATIVE_ENGINE_FAILURE") },
        }
    }
    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        let engine = self.engine.lock().ok().and_then(|mut guard| guard.take());
        drop(engine);
    }
}

fn engines() -> &'static Mutex<BTreeMap<u32, Arc<Shared>>> {
    static ENGINES: OnceLock<Mutex<BTreeMap<u32, Arc<Shared>>>> = OnceLock::new();
    ENGINES.get_or_init(Default::default)
}
fn engine(handle: u32) -> Option<Arc<Shared>> { engines().lock().ok()?.get(&handle).cloned() }
fn remove(handle: u32) {
    let shared = engines().lock().ok().and_then(|mut all| all.remove(&handle));
    if let Some(shared) = shared { shared.close(); }
}

#[napi]
pub fn create(mut env: Env, options: String, wake_port: u32) -> napi::Result<u32> {
    pin_module();
    let wake_port = u16::try_from(wake_port).ok().filter(|port| *port > 0).ok_or_else(|| failure("INVALID_WAKE_PORT"))?;
    if options.len() > MAX_COMMAND { return Err(failure("INVALID_NATIVE_COMMAND")); }
    let options: Value = serde_json::from_str(&options).map_err(|_| failure("INVALID_NATIVE_COMMAND"))?;
    let engine = match catch_unwind(AssertUnwindSafe(|| create_engine(&options))) {
        Ok(result) => result.map_err(failure)?,
        Err(_) => return Err(failure("NATIVE_ENGINE_FAILURE")),
    };
    let waiter = engine.waiter();
    let wake = UdpSocket::bind(("127.0.0.1", 0)).and_then(|socket| socket.connect(("127.0.0.1", wake_port)).map(|_| socket))
        .map_err(|_| failure("NATIVE_ENGINE_FAILURE"))?;
    let shared = Arc::new(Shared { engine: Mutex::new(Some(Cell(engine))), notified: AtomicBool::new(false), read_at: AtomicU64::new(0), closed: AtomicBool::new(false), wake });
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let handle = NEXT.fetch_add(1, Ordering::Relaxed);
    let pump_shared = shared.clone();
    thread::Builder::new()
        .name("cindy-agent-net-pump".into())
        .spawn(move || pump(pump_shared, waiter))
        .map_err(|_| failure("NATIVE_ENGINE_FAILURE"))?;
    engines().lock().map_err(|_| failure("NATIVE_ENGINE_FAILURE"))?.insert(handle, shared);
    if let Err(error) = env.add_env_cleanup_hook(handle, remove) { remove(handle); return Err(error); }
    Ok(handle)
}

fn pump(shared: Arc<Shared>, waiter: Waiter) {
    let mut wait_ms = 0u64;
    loop {
        if wait_ms > 0 { waiter.wait(wait_ms as u32); }
        if shared.closed.load(Ordering::Acquire) { break; }
        match shared.with(|engine| engine.pump()) {
            Ok((work, wake_ms)) => {
                wait_ms = wake_ms.clamp(1, MAX_PUMP_WAIT_MS);
                if work {
                    let since_read = micros().saturating_sub(shared.read_at.load(Ordering::Acquire));
                    if since_read >= BATCH_US { notify(&shared); } else { wait_ms = wait_ms.min((BATCH_US - since_read).div_ceil(1000)); }
                }
            },
            Err(_) => { notify(&shared); break; },
        }
    }
}
fn notify(shared: &Shared) {
    if !shared.notified.swap(true, Ordering::AcqRel) && shared.wake.send(&[1]).is_err() {
        shared.notified.store(false, Ordering::Release);
    }
}

#[napi]
pub fn command(handle: u32, input: String) -> String {
    let result = if input.len() > MAX_COMMAND { Err("INVALID_NATIVE_COMMAND") } else {
        serde_json::from_str::<Value>(&input).map_err(|_| "INVALID_NATIVE_COMMAND")
            .and_then(|command| engine(handle).ok_or("AGENT_NET_ENGINE_CLOSED")?.with(|engine| engine.command(&command)))
    };
    match result { Ok(value) => json!({"ok":true,"value":value}), Err(code) => json!({"ok":false,"code":code}) }.to_string()
}
#[napi(ts_args_type = "handle: number, input: Uint8Array", ts_return_type = "Buffer")]
pub fn io(env: Env, handle: u32, input: JsBuffer) -> napi::Result<JsBuffer> {
    let input = input.into_value()?;
    let result = if input.len() > MAX_IO { Err("INVALID_NATIVE_COMMAND") } else {
        split(&input).ok_or("INVALID_NATIVE_IO")
            .and_then(|(header, payload)| serde_json::from_slice::<Value>(header).map_err(|_| "INVALID_NATIVE_IO").map(|header| (header, payload)))
            .and_then(|(header, payload)| {
                let shared = engine(handle).ok_or("AGENT_NET_ENGINE_CLOSED")?;
                if header["poll"] == true {
                    shared.read_at.store(micros(), Ordering::Release);
                    shared.notified.store(false, Ordering::Release);
                }
                shared.with(|engine| engine.io(&header, payload))
            })
    };
    let (header, payload) = match result {
        Ok((value, payload)) => (json!({"ok":true,"value":value}), payload),
        Err(code) => (json!({"ok":false,"code":code}), Vec::new()),
    };
    let header = header.to_string().into_bytes();
    let mut output = Vec::with_capacity(4 + header.len() + payload.len());
    output.extend_from_slice(&(header.len() as u32).to_le_bytes());
    output.extend_from_slice(&header);
    output.extend_from_slice(&payload);
    Ok(env.create_buffer_copy(output)?.into_raw())
}
#[napi]
pub fn ready(handle: u32) -> bool {
    engine(handle).is_some_and(|shared| shared.with(|engine| engine.pump()).is_ok_and(|(work, _)| work))
}
#[napi]
pub fn wake_source(handle: u32) -> u32 {
    engine(handle).and_then(|shared| shared.wake.local_addr().ok()).map_or(0, |address| u32::from(address.port()))
}
#[napi]
pub fn destroy(handle: u32) { remove(handle); }

fn pin_module() {
    static PINNED: std::sync::Once = std::sync::Once::new();
    PINNED.call_once(|| {
        #[cfg(windows)]
        {
            const PIN: u32 = 0x1;
            const FROM_ADDRESS: u32 = 0x4;
            #[link(name = "kernel32")] unsafe extern "system" {
                fn GetModuleHandleExW(flags: u32, name: *const u16, module: *mut *mut std::ffi::c_void) -> i32;
            }
            let mut module = std::ptr::null_mut();
            unsafe { GetModuleHandleExW(PIN | FROM_ADDRESS, pin_module as *const () as *const u16, &mut module); }
        }
        #[cfg(unix)]
        {
            #[repr(C)] struct DlInfo { fname: *const std::ffi::c_char, fbase: *mut std::ffi::c_void, sname: *const std::ffi::c_char, saddr: *mut std::ffi::c_void }
            #[cfg(target_vendor = "apple")] const NODELETE: i32 = 0x80;
            #[cfg(not(target_vendor = "apple"))] const NODELETE: i32 = 0x1000;
            const NOW: i32 = 0x2;
            unsafe extern "C" {
                fn dladdr(address: *const std::ffi::c_void, info: *mut DlInfo) -> i32;
                fn dlopen(file: *const std::ffi::c_char, mode: i32) -> *mut std::ffi::c_void;
            }
            let mut info = DlInfo { fname: std::ptr::null(), fbase: std::ptr::null_mut(), sname: std::ptr::null(), saddr: std::ptr::null_mut() };
            unsafe { if dladdr(pin_module as *const std::ffi::c_void, &mut info) != 0 && !info.fname.is_null() { dlopen(info.fname, NOW | NODELETE); } }
        }
    });
}
fn split(input: &[u8]) -> Option<(&[u8], &[u8])> {
    let length = u32::from_le_bytes(input.get(..4)?.try_into().ok()?) as usize;
    let end = 4usize.checked_add(length).filter(|end| *end <= input.len())?;
    Some((&input[4..end], &input[end..]))
}
fn failure(code: &str) -> napi::Error { napi::Error::from_reason(code) }

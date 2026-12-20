#[path = "../job.rs"]
mod job;

use job::{JobScope, SpawnCommand};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, BufRead, Write},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::Path,
    ptr::null_mut,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{Foundation::{DuplicateHandle, HANDLE, DUPLICATE_SAME_ACCESS, WAIT_OBJECT_0, WAIT_TIMEOUT}, System::Threading::{GetCurrentProcess, GetExitCodeProcess, WaitForSingleObject}};

fn invalid(message: &str) -> io::Error { io::Error::new(io::ErrorKind::InvalidInput, message) }

fn deadline_open(deadline: &Value) -> bool {
    match deadline {
        Value::Null => true,
        value => value.as_u64().filter(|v| *v <= 9_007_199_254_740_991).map(|v| {
            SystemTime::now().duration_since(UNIX_EPOCH).map(|now| now.as_millis() < u128::from(v)).unwrap_or(false)
        }).unwrap_or(false),
    }
}

fn start_before_deadline<F: FnOnce()>(job: &JobScope, command: SpawnCommand, handles: [HANDLE; 3], deadline: &Value, before_resume: F) -> io::Result<Option<(OwnedHandle, u32)>> {
    let process = job.spawn_suspended(command, handles)?;
    before_resume();
    if !deadline_open(deadline) {
        job.terminate(1)?;
        return Ok(None);
    }
    process.resume().map(Some)
}

fn field<'a>(value: &'a Value, name: &str) -> io::Result<&'a str> {
    value.get(name).and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| invalid(name))
}

fn uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36 && bytes.iter().enumerate().all(|(i, b)| match i {
        8 | 13 | 18 | 23 => *b == b'-',
        14 => *b == b'4',
        19 => matches!(*b, b'8' | b'9' | b'a' | b'b'),
        _ => b.is_ascii_digit() || (b'a'..=b'f').contains(b),
    })
}

fn boot(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 107 && &bytes[64..71] == b":win32:" &&
        bytes[..64].iter().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b)) &&
        bytes[71..].iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(b),
        }) && &bytes[71..] != b"00000000-0000-0000-0000-000000000000"
}

fn emit(value: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &value)?;
    writeln!(out)?;
    out.flush()
}

fn stream(path: Option<&str>, input: bool) -> io::Result<OwnedHandle> {
    let file = OpenOptions::new().read(input).write(!input).open(path.unwrap_or("NUL"))?;
    unsafe {
        let mut handle: HANDLE = null_mut();
        let current = GetCurrentProcess();
        if DuplicateHandle(current, file.as_raw_handle(), current, &mut handle, 0, 1, DUPLICATE_SAME_ACCESS) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(OwnedHandle::from_raw_handle(handle))
    }
}

fn exit_code(process: &OwnedHandle) -> io::Result<Option<u32>> {
    unsafe {
        match WaitForSingleObject(process.as_raw_handle(), 0) {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                if GetExitCodeProcess(process.as_raw_handle(), &mut code) == 0 { return Err(io::Error::last_os_error()); }
                Ok(Some(code))
            }
            _ => Err(io::Error::last_os_error()),
        }
    }
}

fn publish(path: &Path, identity: &Value) -> io::Result<()> {
    let mut temp = path.as_os_str().to_owned();
    temp.push(format!(".{}.tmp", std::process::id()));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&temp)?;
    let result = (|| {
        serde_json::to_writer(&mut file, &json!({"version": 1, "identity": identity}))?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        fs::hard_link(&temp, path)?;
        Ok(())
    })();
    let cleanup = fs::remove_file(&temp);
    result.and(cleanup)
}

fn run() -> io::Result<()> {
    let mut identity: Option<Value> = None;
    let mut receipt: Option<String> = None;
    let mut committed = false;
    let mut scope: Option<JobScope> = None;
    let mut process: Option<OwnedHandle> = None;
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 { break; }
        if line.len() > 1_048_576 { return Err(invalid("control frame too large")); }
        let frame: Value = serde_json::from_str(&line)?;
        match field(&frame, "type")? {
            "prepare" if identity.is_none() => {
                let value = frame.get("identity").ok_or_else(|| invalid("identity"))?;
                let schedule = field(value, "scheduleId")?;
                let generation = value.get("generation").and_then(Value::as_u64).filter(|v| *v > 0 && *v <= 9_007_199_254_740_991).ok_or_else(|| invalid("generation"))?;
                let boot_id = field(value, "bootIdentity")?;
                let nonce = field(value, "scopeNonce")?;
                if !boot(boot_id) || !uuid(nonce) { return Err(invalid("identity")); }
                let path = field(&frame, "receiptPath")?;
                if !Path::new(path).is_absolute() { return Err(invalid("receiptPath")); }
                identity = Some(json!({"scheduleId": schedule, "generation": generation, "bootIdentity": boot_id, "scopeNonce": nonce}));
                receipt = Some(path.to_string());
                emit(json!({"type": "ready", "identity": identity, "startAuthorization": 1}))?;
            }
            "commit" if identity.is_some() && !committed => {
                committed = true;
                emit(json!({"type": "committed", "identity": identity}))?;
            }
            "start" if committed && scope.is_none() => {
                let options = frame.get("options").ok_or_else(|| invalid("options"))?;
                let env = match options.get("env") {
                    None | Some(Value::Null) => None,
                    Some(Value::Array(values)) => Some(values.iter().map(|v| v.as_str().map(str::to_string).ok_or_else(|| invalid("env"))).collect::<io::Result<Vec<_>>>()?),
                    _ => return Err(invalid("env")),
                };
                let command = SpawnCommand::new(field(options, "application")?, field(options, "commandLine")?, options.get("cwd").and_then(Value::as_str), env)?;
                let job = JobScope::new()?;
                let input = stream(options.get("stdinPath").and_then(Value::as_str), true)?;
                let output = stream(options.get("stdoutPath").and_then(Value::as_str), false)?;
                let error = stream(options.get("stderrPath").and_then(Value::as_str), false)?;
                emit(json!({"type": "authorize", "identity": identity}))?;
                let mut authorization = String::new();
                if reader.read_line(&mut authorization)? == 0 || authorization.len() > 1_048_576 { return Err(invalid("authorization")); }
                let authorization: Value = serde_json::from_str(&authorization)?;
                let deadline = authorization.get("deadline");
                let valid_deadline = deadline.map(deadline_open).unwrap_or(false);
                if field(&authorization, "type")? != "authorization" || authorization.get("identity") != identity.as_ref() ||
                    authorization.get("allowed").and_then(Value::as_bool) != Some(true) || !valid_deadline {
                    emit(json!({"type": "started", "denied": true}))?;
                    continue;
                }
                let Some((root, pid)) = start_before_deadline(&job, command, [input.as_raw_handle(), output.as_raw_handle(), error.as_raw_handle()], deadline.unwrap(), || {})? else {
                    emit(json!({"type": "started", "denied": true}))?;
                    continue;
                };
                process = Some(root);
                scope = Some(job);
                emit(json!({"type": "started", "pid": pid}))?;
            }
            "status" if scope.is_some() && process.is_some() => {
                emit(json!({"type": "status", "exitCode": exit_code(process.as_ref().unwrap())?, "activeProcesses": scope.as_ref().unwrap().active_processes()?}))?;
            }
            "release" if identity.is_some() => break,
            _ => return Err(invalid("unexpected control frame")),
        }
    }
    if let Some(job) = scope.as_ref() {
        job.terminate(1)?;
        while job.active_processes()? != 0 { thread::sleep(Duration::from_millis(20)); }
    }
    let observed_exit = process.as_ref().map(exit_code).transpose()?.flatten();
    drop(process);
    drop(scope);
    if let (Some(identity), Some(path)) = (identity, receipt) {
        publish(Path::new(&path), &identity)?;
        let _ = emit(json!({"type": "released", "identity": identity, "exitCode": observed_exit}));
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("resident owner: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_while_process_is_suspended_never_runs_script() -> io::Result<()> {
        let dir = std::env::temp_dir().join(format!("cindy-owner-deadline-{}", std::process::id()));
        fs::create_dir_all(&dir)?;
        let marker = dir.join("started.txt");
        let _ = fs::remove_file(&marker);
        let shell = std::env::var("COMSPEC").map_err(io::Error::other)?;
        let command = SpawnCommand::new(&shell, &format!("\"{}\" /d /c echo started > \"{}\"", shell, marker.display()), None, None)?;
        let job = JobScope::new()?;
        let input = stream(None, true)?;
        let output = stream(None, false)?;
        let error = stream(None, false)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(io::Error::other)?.as_millis() as u64;
        let deadline = json!(now + 2_000);
        let started = start_before_deadline(&job, command, [input.as_raw_handle(), output.as_raw_handle(), error.as_raw_handle()], &deadline, || {
            assert!(deadline_open(&deadline));
            thread::sleep(Duration::from_millis(2_100));
        })?;
        assert!(started.is_none());
        while job.active_processes()? != 0 { thread::sleep(Duration::from_millis(10)); }
        assert!(!marker.exists());
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

static LOG_FILE: OnceLock<Mutex<Option<File>>> = OnceLock::new();
static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

pub fn init(path: &Path) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() > MAX_LOG_BYTES {
            if let Ok(mut f) = OpenOptions::new().write(true).truncate(true).open(path) {
                let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
                let header = format!(
                    "[{ts}] [INFO] [logger] log truncated (was {} bytes, cap {} bytes)\n",
                    meta.len(),
                    MAX_LOG_BYTES
                );
                let _ = f.write_all(header.as_bytes());
            }
        }
    }

    let file = OpenOptions::new().create(true).append(true).open(path).ok();
    let _ = LOG_FILE.set(Mutex::new(file));
    let _ = LOG_PATH.set(path.to_path_buf());
}

fn write(level: &str, line: impl AsRef<str>) {
    let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let formatted = format!("[{ts}] [{level}] {}\n", line.as_ref());
    if let Some(lock) = LOG_FILE.get() {
        if let Ok(mut guard) = lock.lock() {
            if let Some(file) = guard.as_mut() {
                let _ = file.write_all(formatted.as_bytes());
                let _ = file.flush();
            }
        }
    }
    eprint!("{formatted}");
}

pub fn info(line: impl AsRef<str>) {
    write("INFO", line);
}

pub fn warn(line: impl AsRef<str>) {
    write("WARN", line);
}

pub fn error(line: impl AsRef<str>) {
    write("ERROR", line);
}

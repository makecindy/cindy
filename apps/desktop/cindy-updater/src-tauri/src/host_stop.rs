use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const EXIT_STOPPED: i32 = 40;
const EXIT_NOT_RUNNING: i32 = 41;
const EXIT_NOT_STARTED: i32 = 42;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(180);
const COMMAND_POLL: Duration = Duration::from_millis(200);
const PROGRAM_ATTEMPTS: u32 = 10;

pub(crate) const STILL_IN_USE: &str = "host_not_stopped";
pub(crate) const RESTART_REQUIRED: &str = "host_restart_required";

pub(crate) fn host_root(app_dir: &Path) -> PathBuf {
    app_dir.join("resources").join("cindy-host")
}

pub(crate) fn host_program_dir(app_dir: &Path) -> PathBuf {
    host_root(app_dir).join("bin")
}

pub(crate) fn program_locked(app_dir: &Path) -> bool {
    let program = host_program_dir(app_dir).join("node.exe");
    (0..PROGRAM_ATTEMPTS).all(|attempt| {
        if attempt > 0 {
            std::thread::sleep(COMMAND_POLL);
        }
        match std::fs::OpenOptions::new().write(true).open(&program) {
            Ok(_) => false,
            Err(error) => error.kind() != std::io::ErrorKind::NotFound,
        }
    })
}

pub(crate) fn is_host_command(command: &[OsString]) -> bool {
    command.is_empty()
        || command.iter().any(|argument| {
            Path::new(argument)
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("host.mjs"))
        })
}

pub(crate) fn clear_running_host(
    elevated: bool,
    running: impl Fn() -> bool,
    stop: impl FnOnce() -> Option<i32>,
) -> Result<bool, &'static str> {
    if !running() {
        return Ok(false);
    }
    if elevated {
        return Err(STILL_IN_USE);
    }
    match stop() {
        Some(EXIT_STOPPED) => Ok(true),
        Some(EXIT_NOT_RUNNING) if !running() => Ok(true),
        Some(EXIT_NOT_STARTED) => Err(STILL_IN_USE),
        _ => Err(RESTART_REQUIRED),
    }
}

fn is_host_setting(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    name.starts_with("CINDY_HOST_")
        || [
            "XDT_USER_DATA_DIR",
            "NODE_OPTIONS",
            "NODE_PATH",
            "ELECTRON_RUN_AS_NODE",
        ]
        .contains(&name.as_str())
}

pub(crate) fn request_stop(app_dir: &Path) -> Option<i32> {
    let programs = host_program_dir(app_dir);
    let mut command = Command::new(programs.join("node.exe"));
    command
        .arg(programs.join("host.mjs"))
        .args(["stop", "--for=upgrade"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for (name, _) in std::env::vars_os() {
        if is_host_setting(&name.to_string_lossy()) {
            command.env_remove(&name);
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    wait_for_exit_code(command, COMMAND_TIMEOUT)
}

fn wait_for_exit_code(mut command: Command, timeout: Duration) -> Option<i32> {
    let mut child = command.spawn().ok()?;
    let started = Instant::now();
    while started.elapsed() < timeout {
        match child.try_wait() {
            Ok(Some(status)) => return status.code(),
            Ok(None) => std::thread::sleep(COMMAND_POLL.min(timeout)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn clear(
        elevated: bool,
        before: bool,
        after: bool,
        code: Option<i32>,
    ) -> (Result<bool, &'static str>, bool) {
        let asked = Cell::new(false);
        let result = clear_running_host(
            elevated,
            || if asked.get() { after } else { before },
            || {
                asked.set(true);
                code
            },
        );
        (result, asked.get())
    }

    #[test]
    fn an_install_without_a_running_host_is_never_asked_to_stop() {
        assert_eq!(clear(false, false, false, None), (Ok(false), false));
        assert_eq!(clear(true, false, false, None), (Ok(false), false));
    }

    #[test]
    fn only_a_confirmed_stop_lets_the_update_continue() {
        assert_eq!(clear(false, true, false, Some(40)), (Ok(true), true));
        assert_eq!(clear(false, true, false, Some(41)), (Ok(true), true));
        assert_eq!(
            clear(false, true, true, Some(41)),
            (Err(RESTART_REQUIRED), true)
        );
        assert_eq!(
            clear(false, true, true, Some(42)),
            (Err(STILL_IN_USE), true)
        );
        for code in [None, Some(0), Some(1), Some(2), Some(43), Some(-1)] {
            assert_eq!(
                clear(false, true, false, code),
                (Err(RESTART_REQUIRED), true),
                "{code:?}"
            );
        }
    }

    #[test]
    fn the_elevated_copy_never_asks_another_account_to_stop_its_host() {
        assert_eq!(
            clear(true, true, true, Some(40)),
            (Err(STILL_IN_USE), false)
        );
    }

    #[test]
    fn settings_of_the_closed_desktop_do_not_reach_the_stop_command() {
        for name in [
            "CINDY_HOST_DATA_DIR",
            "cindy_host_region",
            "XDT_USER_DATA_DIR",
            "Node_Options",
            "NODE_PATH",
            "ELECTRON_RUN_AS_NODE",
        ] {
            assert!(is_host_setting(name), "{name}");
        }
        for name in ["APPDATA", "USERPROFILE", "PATH", "CINDY_LOG"] {
            assert!(!is_host_setting(name), "{name}");
        }
    }

    #[test]
    fn helpers_started_with_the_same_program_are_not_mistaken_for_the_host() {
        let command = |arguments: &[&str]| arguments.iter().map(OsString::from).collect::<Vec<_>>();
        let entry = Path::new("cindy-host").join("bin").join("host.mjs");
        assert!(is_host_command(&command(&[
            "node.exe",
            entry.to_str().unwrap(),
            "serve"
        ])));
        assert!(is_host_command(&[]));
        assert!(!is_host_command(&command(&["node.exe", "-e", "scan()"])));
    }

    #[test]
    fn a_host_program_that_cannot_be_written_counts_as_locked() {
        let app = std::env::temp_dir().join(format!("cindy-host-program-{}", std::process::id()));
        let program = host_program_dir(&app).join("node.exe");
        assert!(!program_locked(&app));
        std::fs::create_dir_all(program.parent().unwrap()).unwrap();
        std::fs::write(&program, b"node").unwrap();
        assert!(!program_locked(&app));
        assert_eq!(std::fs::read(&program).unwrap(), b"node");
        std::fs::remove_file(&program).unwrap();
        std::fs::create_dir(&program).unwrap();
        assert!(program_locked(&app));
        std::fs::remove_dir_all(&app).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_missing_or_hanging_command_is_not_a_confirmed_stop() {
        assert_eq!(request_stop(Path::new("/nonexistent-cindy")), None);
        let mut finished = Command::new("sh");
        finished.args(["-c", "exit 40"]);
        assert_eq!(
            wait_for_exit_code(finished, Duration::from_secs(30)),
            Some(40)
        );
        let mut hanging = Command::new("sleep");
        hanging.arg("60");
        assert_eq!(wait_for_exit_code(hanging, Duration::from_millis(50)), None);
    }
}

use std::fs::{self, File};
use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use crate::args::{CliArgs, ThemeArg};
use crate::{host_stop, logger, pid_wait};

#[cfg(test)]
#[path = "retry_tests.rs"]
mod retry_tests;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Waiting,
    RequestingElevation,
    BackingUp,
    Extracting,
    Replacing,
    Launching,
    RollingBack,
    Done,
    Failed,
}

pub enum InstallerEvent {
    Phase(Phase, String),
    Progress(Phase, String, i32),
    Done,
    Failed {
        error: String,
        can_retry: bool,
        relaunch_on_close: bool,
    },
}

const PID_WAIT_TIMEOUT: Duration = Duration::from_secs(60);
const FS_SETTLE_DELAY: Duration = Duration::from_secs(2);
const APPDIR_PROCESS_GRACE: Duration = Duration::from_secs(5);
const APPDIR_PROCESS_KILL_WAIT: Duration = Duration::from_secs(3);
const APPDIR_PROCESS_POLL: Duration = Duration::from_millis(500);
const LAUNCH_VERIFY_TIMEOUT: Duration = Duration::from_secs(3);
const LAUNCH_VERIFY_POLL: Duration = Duration::from_millis(100);

pub fn run<F: FnMut(InstallerEvent)>(args: CliArgs, mut emit: F) {
    let mut attempt = AttemptState::default();
    match run_inner(&args, &mut attempt, &mut emit) {
        Ok(()) => emit(InstallerEvent::Done),
        Err(err) => {
            logger::error(format!("[installer] FAILED: {err}"));
            let can_retry = finish_failed_attempt(&args, &attempt);
            if attempt.lock_written {
                let _ = fs::remove_file(&args.lock);
            }
            emit(InstallerEvent::Failed {
                error: err.to_string(),
                can_retry,
                relaunch_on_close: attempt.app_stopped && !attempt.rollback_failed,
            });
        }
    }
}

#[derive(Default)]
struct AttemptState {
    app_stopped: bool,
    rollback_failed: bool,
    invalid_archive: bool,
    host_unconfirmed: bool,
    lock_written: bool,
}

pub(crate) fn retry_archive(args: &CliArgs) -> std::path::PathBuf {
    args.workdir.join("retry.zip")
}

pub(crate) fn retry_available(zip: &Path) -> bool {
    File::open(zip)
        .and_then(|file| file.metadata())
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
}

pub(crate) fn retry_args(args: &CliArgs) -> CliArgs {
    CliArgs {
        zip: retry_archive(args),
        pid: 0,
        ..args.clone()
    }
}

pub(crate) fn ensure_retry_processes_closed(args: &CliArgs) -> Result<(), String> {
    let mut sys = System::new();
    let mut processes = collect_appdir_processes(&mut sys, &args.app_dir, std::process::id());
    ensure_no_other_updater(args, &sys)?;
    if background_host_running(&args.app_dir) {
        let host = collect_appdir_processes(
            &mut sys,
            &host_stop::host_root(&args.app_dir),
            std::process::id(),
        );
        processes.retain(|process| !host.contains(process));
    }
    if processes.is_empty() {
        Ok(())
    } else {
        Err("processes_running".into())
    }
}

fn ensure_no_other_updater(args: &CliArgs, sys: &System) -> Result<(), String> {
    let current_exe = std::env::current_exe().ok();
    let another_updater = sys.processes().iter().any(|(pid, process)| {
        pid.as_u32() != std::process::id()
            && is_other_updater(
                &process.name().to_string_lossy(),
                process.exe(),
                current_exe.as_deref(),
            )
    });
    if args.lock.exists() || another_updater {
        Err("updater_busy".into())
    } else {
        Ok(())
    }
}

fn is_other_updater(name: &str, exe: Option<&Path>, current_exe: Option<&Path>) -> bool {
    if let (Some(exe), Some(current)) = (exe, current_exe) {
        if path_is_within(exe, current) {
            return false;
        }
    }
    let name = name.to_ascii_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    ["cindy-updater", "xdt-updater"].iter().any(|prefix| {
        name == *prefix
            || name.strip_prefix(prefix).is_some_and(|suffix| {
                suffix.strip_prefix('-').is_some_and(|timestamp| {
                    !timestamp.is_empty() && timestamp.bytes().all(|byte| byte.is_ascii_digit())
                })
            })
    })
}

fn staging_dirs(args: &CliArgs) -> (std::path::PathBuf, std::path::PathBuf) {
    let ts = workdir_ts(&args.workdir);
    (
        args.workdir.join(format!("cindy-update-extract-{ts}")),
        args.workdir.join(format!("cindy-update-rollback-{ts}")),
    )
}

fn prepare_retry_archive(args: &CliArgs) -> io::Result<()> {
    let target = retry_archive(args);
    if args.zip == target {
        return Ok(());
    }
    if target.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "retry archive exists",
        ));
    }
    match fs::rename(&args.zip, &target) {
        Ok(()) => Ok(()),
        Err(error) if error.raw_os_error() == Some(if cfg!(windows) { 17 } else { 18 }) => {
            let mut source = File::open(&args.zip)?;
            let mut dest = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)?;
            let result = io::copy(&mut source, &mut dest).and_then(|_| dest.sync_all());
            drop(dest);
            drop(source);
            let result = result.and_then(|_| fs::remove_file(&args.zip));
            if result.is_err() {
                let _ = fs::remove_file(&target);
            }
            result
        }
        Err(error) => Err(error),
    }
}

fn finish_failed_attempt(args: &CliArgs, attempt: &AttemptState) -> bool {
    let (extract_dir, backup_dir) = staging_dirs(args);
    let _ = fs::remove_dir_all(&extract_dir);
    if !attempt.rollback_failed {
        let _ = fs::remove_dir_all(&backup_dir);
    }
    if !attempt.rollback_failed && !attempt.invalid_archive && !attempt.host_unconfirmed {
        match prepare_retry_archive(args) {
            Ok(()) if retry_available(&retry_archive(args)) => return true,
            Ok(()) => {}
            Err(error) => logger::warn(format!("[retry] could not retain archive: {error}")),
        }
    }
    let _ = fs::remove_file(&args.zip);
    let _ = fs::remove_file(retry_archive(args));
    false
}

pub(crate) fn abandon_retry(args: &CliArgs, relaunch: bool) {
    if let Err(error) = abandon_retry_with(args, relaunch, launch_detached) {
        logger::warn(format!("[installer] relaunch of old exe failed: {error}"));
    }
}

fn abandon_retry_with(
    args: &CliArgs,
    relaunch: bool,
    launch: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let _ = fs::remove_file(retry_archive(args));
    if relaunch {
        let mut sys = System::new();
        let processes = collect_appdir_processes(&mut sys, &args.app_dir, std::process::id());
        if ensure_no_other_updater(args, &sys).is_err() {
            return Ok(());
        }
        let app_running = processes
            .iter()
            .any(|(_, name)| name.eq_ignore_ascii_case(&args.exe_name));
        let exe = args.app_dir.join(&args.exe_name);
        if !app_running && exe.exists() {
            launch(&exe)?;
        }
    }
    Ok(())
}

fn write_update_lock(args: &CliArgs, attempt: &mut AttemptState) -> io::Result<()> {
    if let Some(parent) = args.lock.parent() {
        let _ = fs::create_dir_all(parent);
    }
    write_lock_holder(&args.lock, std::process::id())?;
    attempt.lock_written = true;
    Ok(())
}

fn write_lock_holder(lock: &Path, pid: u32) -> io::Result<()> {
    fs::write(lock, format!("updating {pid}"))
}

fn hand_lock_to_elevated_copy(
    args: &CliArgs,
    attempt: &AttemptState,
    elevate: impl FnOnce(&CliArgs) -> Result<Option<u32>, ElevateError>,
) -> Result<(), ElevateError> {
    let elevated_pid = elevate(args)?;
    if let (true, Some(pid)) = (attempt.lock_written, elevated_pid) {
        if let Err(error) = write_lock_holder(&args.lock, pid) {
            logger::warn(format!("[elevate] update lock not handed over: {error}"));
        }
    }
    Ok(())
}

fn take_over_update_lock(args: &CliArgs, attempt: &mut AttemptState) -> io::Result<()> {
    if args.elevated && args.zip != retry_archive(args) && args.lock.exists() {
        write_update_lock(args, attempt)?;
    }
    Ok(())
}

fn stage_update<F: FnMut(InstallerEvent)>(
    args: &CliArgs,
    attempt: &mut AttemptState,
    emit: &mut F,
) -> anyhow::Result<(std::path::PathBuf, std::path::PathBuf)> {
    let (extract_dir, backup_dir) = staging_dirs(args);
    remove_staging_dir(&extract_dir)?;
    remove_staging_dir(&backup_dir)?;
    fs::create_dir_all(&extract_dir)?;
    logger::info(format!("[installer] extract_dir={}", extract_dir.display()));
    extract_zip(&args.zip, &extract_dir, |done, total| {
        let pct = if total == 0 {
            -1
        } else {
            (done * 100 / total).min(100) as i32
        };
        emit(InstallerEvent::Progress(
            Phase::Extracting,
            format!("解压中 {}/{}", done, total),
            pct,
        ));
    })
    .map_err(|error| {
        attempt.invalid_archive = matches!(
            error.downcast_ref::<zip::result::ZipError>(),
            Some(
                zip::result::ZipError::InvalidArchive(_)
                    | zip::result::ZipError::UnsupportedArchive(_)
            )
        );
        error
    })?;

    emit(InstallerEvent::Phase(
        Phase::BackingUp,
        "备份当前版本…".into(),
    ));
    fs::create_dir_all(&backup_dir)?;
    logger::info(format!("[installer] backup_dir={}", backup_dir.display()));
    snapshot_overwritten_files(&extract_dir, &args.app_dir, &backup_dir, |done, total| {
        let pct = if total == 0 {
            -1
        } else {
            (done * 100 / total).min(100) as i32
        };
        emit(InstallerEvent::Progress(
            Phase::BackingUp,
            format!("备份 {}/{}", done, total),
            pct,
        ));
    })?;
    Ok((extract_dir, backup_dir))
}

fn run_inner<F: FnMut(InstallerEvent)>(
    args: &CliArgs,
    attempt: &mut AttemptState,
    emit: &mut F,
) -> anyhow::Result<()> {
    logger::info(format!(
        "[installer] zip={} app_dir={} exe_name={} pid={}",
        args.zip.display(),
        args.app_dir.display(),
        args.exe_name,
        args.pid
    ));

    take_over_update_lock(args, attempt)?;
    emit(InstallerEvent::Phase(
        Phase::Waiting,
        format!("等待 PID {} 退出…", args.pid),
    ));
    let is_retry = args.zip == retry_archive(args);
    let exited = is_retry || pid_wait::wait_for_exit(args.pid, PID_WAIT_TIMEOUT);
    if !exited {
        anyhow::bail!("主程序在 60 秒内没有退出，更新中止");
    }
    attempt.app_stopped = true;
    std::thread::sleep(FS_SETTLE_DELAY);

    if is_retry {
        if let Err(error) = ensure_retry_processes_closed(args) {
            attempt.app_stopped = false;
            return Err(anyhow::Error::msg(error));
        }
    }
    let mut staged = None;
    if !args.elevated && background_host_running(&args.app_dir) {
        write_update_lock(args, attempt)?;
        staged = Some(stage_update(args, attempt, emit)?);
    }
    let host_stopped = stop_background_host(args, attempt, emit)?;
    if !is_retry || host_stopped {
        terminate_appdir_processes(&args.app_dir, emit)?;
    }

    match needs_elevation(&args.app_dir) {
        Ok(true) if !args.elevated => {
            logger::info(format!(
                "[elevate] app_dir {} not user-writable, requesting UAC elevation",
                args.app_dir.display()
            ));
            emit(InstallerEvent::Phase(
                Phase::RequestingElevation,
                "需要管理员权限，请在弹出的 UAC 提示中点击「是」…".into(),
            ));
            match hand_lock_to_elevated_copy(args, attempt, self_elevate) {
                Ok(()) => {
                    logger::info("[elevate] elevated child spawned, exiting original updater");
                    std::process::exit(0);
                }
                Err(ElevateError::UserCancelled) => {
                    anyhow::bail!("用户取消了管理员授权，更新已取消");
                }
                Err(ElevateError::Other(e)) => {
                    anyhow::bail!("请求管理员权限失败：{}", e);
                }
            }
        }
        Ok(true) => {
            anyhow::bail!(
                "无法写入安装目录 {} (已使用管理员权限)。可能被杀软或其他进程锁定，请将该目录加入杀软白名单后重试",
                args.app_dir.display()
            );
        }
        Ok(false) => {
        }
        Err(e) => {
            logger::warn(format!(
                "[elevate] probe inconclusive ({}); proceeding without elevation",
                e
            ));
        }
    }

    write_update_lock(args, attempt)?;
    let (extract_dir, backup_dir) = match staged {
        Some(directories) => directories,
        None => stage_update(args, attempt, emit)?,
    };

    replace_and_launch(args, &extract_dir, &backup_dir, attempt, emit, |exe_path| {
        launch_detached(exe_path)?;
        if !poll_until_process_running(&args.exe_name, LAUNCH_VERIFY_TIMEOUT) {
            anyhow::bail!(
                "新进程 {} 在启动 {} 秒后未出现，可能被杀软拦截或新可执行文件损坏",
                args.exe_name,
                LAUNCH_VERIFY_TIMEOUT.as_secs()
            );
        }
        Ok(())
    })
}

fn replace_and_launch<F, L>(
    args: &CliArgs,
    extract_dir: &Path,
    backup_dir: &Path,
    attempt: &mut AttemptState,
    emit: &mut F,
    launch: L,
) -> anyhow::Result<()>
where
    F: FnMut(InstallerEvent),
    L: FnOnce(&Path) -> anyhow::Result<()>,
{
    if background_host_running(&args.app_dir) || host_stop::program_locked(&args.app_dir) {
        anyhow::bail!(host_stop::STILL_IN_USE);
    }
    let install_result: anyhow::Result<()> = (|| {
        copy_tree(&extract_dir, &args.app_dir, |done, total| {
            let pct = if total == 0 {
                -1
            } else {
                (done * 100 / total).min(100) as i32
            };
            emit(InstallerEvent::Progress(
                Phase::Replacing,
                format!("替换 {}/{}", done, total),
                pct,
            ));
        })?;

        let _ = fs::remove_file(&args.lock);

        let exe_path = args.app_dir.join(&args.exe_name);
        if !exe_path.exists() {
            anyhow::bail!("新版本主程序缺失：{} 在替换后不存在", exe_path.display());
        }
        emit(InstallerEvent::Phase(
            Phase::Launching,
            "启动新版本…".into(),
        ));
        launch(&exe_path)?;
        Ok(())
    })();

    match install_result {
        Ok(()) => {
            logger::info(format!(
                "[installer] LAUNCH VERIFIED: {} is running",
                args.exe_name
            ));
            if let Some(key) = installation_version_key(args) {
                crate::installation_version::sync(&args.app_dir.join(&args.exe_name), &key);
            }
            let _ = fs::remove_dir_all(&backup_dir);
            let _ = fs::remove_dir_all(&extract_dir);
            let _ = fs::remove_file(&args.zip);
            Ok(())
        }
        Err(install_err) => {
            logger::error(format!("[installer] install failed: {install_err}"));
            emit(InstallerEvent::Phase(
                Phase::RollingBack,
                "更新失败，正在回滚到旧版本…".into(),
            ));
            match rollback(&backup_dir, &args.app_dir, |done, total| {
                let pct = if total == 0 {
                    -1
                } else {
                    (done * 100 / total).min(100) as i32
                };
                emit(InstallerEvent::Progress(
                    Phase::RollingBack,
                    format!("回滚 {}/{}", done, total),
                    pct,
                ));
            }) {
                Ok(()) => {
                    logger::info("[installer] rollback succeeded");
                    anyhow::bail!("{} (已回滚到旧版本)", install_err)
                }
                Err(rb_err) => {
                    logger::error(format!(
                        "[installer] ROLLBACK ALSO FAILED: {rb_err} — appDir is now in an inconsistent state, see {}",
                        backup_dir.display()
                    ));
                    attempt.rollback_failed = true;
                    anyhow::bail!(
                        "{} (回滚也失败：{}；备份保留在 {} 供手动恢复)",
                        install_err,
                        rb_err,
                        backup_dir.display()
                    )
                }
            }
        }
    }
}

fn remove_staging_dir(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub fn sweep_stale_temp_dirs() {
    const MAX_AGE_SECS: u64 = 7 * 24 * 60 * 60;
    let prefixes = ["cindy-update", "xdt-update"];
    let now = std::time::SystemTime::now();
    let temp = std::env::temp_dir();
    let entries = match fs::read_dir(&temp) {
        Ok(it) => it,
        Err(_) => return,
    };
    let mut swept = 0u32;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !prefixes.iter().any(|p| name_str.starts_with(p)) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let modified = match meta.modified() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let age_secs = now
            .duration_since(modified)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if age_secs < MAX_AGE_SECS {
            continue;
        }
        let path = entry.path();
        let removed = if meta.is_dir() {
            fs::remove_dir_all(&path).is_ok()
        } else {
            fs::remove_file(&path).is_ok()
        };
        if removed {
            swept += 1;
            logger::info(format!(
                "[sweep] removed stale {} (age {}d)",
                path.display(),
                age_secs / (24 * 60 * 60),
            ));
        }
    }
    if swept > 0 {
        logger::info(format!("[sweep] cleaned {} stale temp entries", swept));
    }
}

fn workdir_ts(workdir: &Path) -> String {
    workdir
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| {
            n.strip_prefix("cindy-update-")
                .or_else(|| n.strip_prefix("xdt-update-"))
        })
        .map(|s| s.to_string())
        .unwrap_or_else(|| chrono::Local::now().timestamp_millis().to_string())
}

fn extract_zip<F: FnMut(u64, u64)>(
    zip_path: &Path,
    dest: &Path,
    mut on_progress: F,
) -> anyhow::Result<()> {
    let file = File::open(zip_path)?;
    let mut archive = zip::ZipArchive::new(file)?;
    let total = archive.len() as u64;
    on_progress(0, total);

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let outpath = match entry.enclosed_name() {
            Some(p) => dest.join(p),
            None => continue,
        };
        if entry.is_dir() {
            fs::create_dir_all(&outpath)?;
        } else {
            if let Some(parent) = outpath.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut out = File::create(&outpath)?;
            io::copy(&mut entry, &mut out)?;
        }
        on_progress((i as u64) + 1, total);
    }
    Ok(())
}

fn snapshot_overwritten_files<F: FnMut(u64, u64)>(
    extract_dir: &Path,
    app_dir: &Path,
    backup_dir: &Path,
    mut on_progress: F,
) -> anyhow::Result<()> {
    let entries: Vec<_> = walkdir::WalkDir::new(extract_dir)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .collect();
    let total = entries.len() as u64;
    on_progress(0, total);

    for (idx, entry) in entries.iter().enumerate() {
        let rel = entry.path().strip_prefix(extract_dir)?;
        let appfile = app_dir.join(rel);
        if appfile.exists() {
            let backup_path = backup_dir.join(rel);
            if let Some(parent) = backup_path.parent() {
                fs::create_dir_all(parent)?;
            }
            copy_with_retry(&appfile, &backup_path)?;
        }
        on_progress((idx as u64) + 1, total);
    }
    Ok(())
}

fn rollback<F: FnMut(u64, u64)>(
    backup_dir: &Path,
    app_dir: &Path,
    mut on_progress: F,
) -> anyhow::Result<()> {
    let mut entries = Vec::new();
    for entry in walkdir::WalkDir::new(backup_dir) {
        let entry = entry?;
        if entry.file_type().is_file() {
            entries.push(entry);
        }
    }
    let total = entries.len() as u64;
    on_progress(0, total);

    for (idx, entry) in entries.iter().enumerate() {
        let rel = entry.path().strip_prefix(backup_dir)?;
        let target = app_dir.join(rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        copy_with_retry(entry.path(), &target)?;
        on_progress((idx as u64) + 1, total);
    }
    Ok(())
}

fn copy_tree<F: FnMut(u64, u64)>(src: &Path, dst: &Path, mut on_progress: F) -> anyhow::Result<()> {
    let entries: Vec<_> = walkdir::WalkDir::new(src)
        .into_iter()
        .filter_map(Result::ok)
        .collect();
    let total = entries.len() as u64;
    on_progress(0, total);

    for (idx, entry) in entries.iter().enumerate() {
        let rel = entry.path().strip_prefix(src)?;
        let target = dst.join(rel);
        if entry.file_type().is_dir() {
            fs::create_dir_all(&target)?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            copy_with_retry(entry.path(), &target)?;
        }
        on_progress((idx as u64) + 1, total);
    }
    Ok(())
}

fn copy_with_retry(src: &Path, dst: &Path) -> io::Result<()> {
    const ATTEMPTS: u32 = 5;
    let mut last_err: Option<io::Error> = None;
    for attempt in 0..ATTEMPTS {
        match fs::copy(src, dst) {
            Ok(_) => return Ok(()),
            Err(e) => {
                logger::warn(format!(
                    "[copy] attempt {} failed for {}: {}",
                    attempt + 1,
                    dst.display(),
                    e
                ));
                last_err = Some(e);
                std::thread::sleep(Duration::from_millis(200 * (attempt + 1) as u64));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::other("copy_with_retry exhausted")))
}

fn launch_detached(exe: &Path) -> io::Result<()> {
    use std::process::Command;
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const FLAGS: u32 = 0x00000008 | 0x00000200;
        Command::new(exe).creation_flags(FLAGS).spawn()?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Command::new(exe).spawn()?;
    }
    Ok(())
}

fn is_process_running_by_name(name: &str) -> bool {
    let mut sys = System::new_all();
    sys.refresh_all();
    let target = name.to_lowercase();
    sys.processes()
        .values()
        .any(|p| p.name().to_string_lossy().to_lowercase().contains(&target))
}

fn poll_until_process_running(name: &str, timeout: Duration) -> bool {
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        if is_process_running_by_name(name) {
            logger::info(format!(
                "[installer] new process detected after {:?}",
                start.elapsed()
            ));
            return true;
        }
        std::thread::sleep(LAUNCH_VERIFY_POLL);
    }
    false
}

fn collect_appdir_processes(sys: &mut System, app_dir: &Path, self_pid: u32) -> Vec<(u32, String)> {
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    sys.processes()
        .iter()
        .filter_map(|(pid, p)| {
            let pid_u32 = pid.as_u32();
            if pid_u32 == self_pid {
                return None;
            }
            let exe = p.exe()?;
            if path_is_within(exe, app_dir) {
                Some((pid_u32, p.name().to_string_lossy().into_owned()))
            } else {
                None
            }
        })
        .collect()
}

fn background_host_running(app_dir: &Path) -> bool {
    let mut sys = System::new();
    let programs = host_stop::host_program_dir(app_dir);
    let pids: Vec<_> = collect_appdir_processes(&mut sys, &programs, std::process::id())
        .into_iter()
        .map(|(pid, _)| Pid::from_u32(pid))
        .collect();
    if pids.is_empty() {
        return false;
    }
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids),
        true,
        ProcessRefreshKind::new().with_cmd(UpdateKind::Always),
    );
    pids.iter()
        .filter_map(|pid| sys.process(*pid))
        .any(|process| host_stop::is_host_command(process.cmd()))
}

fn stop_background_host<F: FnMut(InstallerEvent)>(
    args: &CliArgs,
    attempt: &mut AttemptState,
    emit: &mut F,
) -> anyhow::Result<bool> {
    host_stop::clear_running_host(
        args.elevated,
        || background_host_running(&args.app_dir),
        || {
            emit(InstallerEvent::Phase(Phase::Waiting, "stopHost".into()));
            let code = host_stop::request_stop(&args.app_dir);
            logger::info(format!("[host-stop] stop command finished: {code:?}"));
            code
        },
    )
    .map_err(|code| {
        attempt.host_unconfirmed = code == host_stop::RESTART_REQUIRED;
        anyhow::Error::msg(code)
    })
}

fn terminate_appdir_processes<F: FnMut(InstallerEvent)>(
    app_dir: &Path,
    emit: &mut F,
) -> anyhow::Result<()> {
    let self_pid = std::process::id();
    let mut sys = System::new();

    let mut lingering = collect_appdir_processes(&mut sys, app_dir, self_pid);
    if lingering.is_empty() {
        return Ok(());
    }
    logger::warn(format!(
        "[proc-sweep] {} process(es) still running from app_dir: {:?}",
        lingering.len(),
        lingering
    ));
    emit(InstallerEvent::Phase(
        Phase::Waiting,
        "waitProcesses".into(),
    ));

    let grace_start = Instant::now();
    while !lingering.is_empty() && grace_start.elapsed() < APPDIR_PROCESS_GRACE {
        std::thread::sleep(APPDIR_PROCESS_POLL);
        lingering = collect_appdir_processes(&mut sys, app_dir, self_pid);
    }
    if lingering.is_empty() {
        logger::info("[proc-sweep] all lingering processes exited voluntarily");
        return Ok(());
    }

    if background_host_running(app_dir) {
        anyhow::bail!(host_stop::STILL_IN_USE);
    }
    emit(InstallerEvent::Phase(
        Phase::Waiting,
        "stopProcesses".into(),
    ));
    for (pid, name) in &lingering {
        if let Some(p) = sys.process(sysinfo::Pid::from_u32(*pid)) {
            let killed = p.kill();
            logger::warn(format!(
                "[proc-sweep] kill {} (pid {}) → {}",
                name, pid, killed
            ));
        }
    }

    let kill_start = Instant::now();
    loop {
        lingering = collect_appdir_processes(&mut sys, app_dir, self_pid);
        if lingering.is_empty() {
            logger::info("[proc-sweep] all lingering processes gone after kill");
            return Ok(());
        }
        if kill_start.elapsed() >= APPDIR_PROCESS_KILL_WAIT {
            break;
        }
        std::thread::sleep(APPDIR_PROCESS_POLL);
    }

    let names: Vec<_> = lingering
        .iter()
        .map(|(pid, name)| format!("{} (pid {})", name, pid))
        .collect();
    anyhow::bail!(
        "安装目录下仍有进程无法终止: {}。可能被杀软或系统保护，请手动结束后重试更新",
        names.join(", ")
    );
}

fn path_is_within(child: &Path, parent: &Path) -> bool {
    if parent.as_os_str().is_empty() {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        let child = std::path::PathBuf::from(child.to_string_lossy().to_lowercase());
        let parent = std::path::PathBuf::from(parent.to_string_lossy().to_lowercase());
        child.starts_with(&parent)
    }
    #[cfg(not(target_os = "windows"))]
    {
        child.starts_with(parent)
    }
}

#[cfg(test)]
mod tests {
    use super::path_is_within;
    use std::path::Path;

    #[cfg(target_os = "windows")]
    #[test]
    fn within_is_case_insensitive_on_windows() {
        assert!(path_is_within(
            Path::new(r"c:\users\u\appdata\local\XDT-Maker\resources\tools\adb.exe"),
            Path::new(r"C:\Users\u\AppData\Local\xdt-maker"),
        ));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn sibling_dir_with_common_prefix_is_not_within() {
        assert!(!path_is_within(
            Path::new(r"C:\a\xdt-maker2\foo.exe"),
            Path::new(r"C:\a\xdt-maker"),
        ));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn unrelated_path_is_not_within() {
        assert!(!path_is_within(
            Path::new(r"C:\Windows\System32\svchost.exe"),
            Path::new(r"C:\Users\u\AppData\Local\xdt-maker"),
        ));
    }

    #[test]
    fn empty_parent_never_matches() {
        assert!(!path_is_within(Path::new("/anything"), Path::new("")));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn unix_within_and_boundary() {
        assert!(path_is_within(
            Path::new("/opt/xdt-maker/resources/adb"),
            Path::new("/opt/xdt-maker"),
        ));
        assert!(!path_is_within(
            Path::new("/opt/xdt-maker2/adb"),
            Path::new("/opt/xdt-maker"),
        ));
    }
}

fn needs_elevation(app_dir: &Path) -> io::Result<bool> {
    let probe = app_dir.join(format!(".cindy-update-write-probe-{}", std::process::id()));
    match fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            Ok(false)
        }
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => Ok(true),
        Err(e) => {
            logger::warn(format!(
                "[probe] unexpected error writing to {}: {}",
                probe.display(),
                e
            ));
            Err(e)
        }
    }
}

#[derive(Debug)]
enum ElevateError {
    UserCancelled,
    Other(String),
}

impl std::fmt::Display for ElevateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ElevateError::UserCancelled => f.write_str("用户取消"),
            ElevateError::Other(s) => f.write_str(s),
        }
    }
}

#[cfg(target_os = "windows")]
fn self_elevate(args: &CliArgs) -> Result<Option<u32>, ElevateError> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError};
    use windows_sys::Win32::System::Threading::GetProcessId;
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    const ERROR_CANCELLED: u32 = 1223;

    let exe = std::env::current_exe()
        .map_err(|e| ElevateError::Other(format!("current_exe failed: {}", e)))?;
    let arg_string = build_elevation_arg_string(args);

    logger::info(format!(
        "[elevate] ShellExecuteExW runas exe={} args={}",
        exe.display(),
        arg_string
    ));

    let exe_w: Vec<u16> = exe
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let verb_w: Vec<u16> = OsStr::new("runas")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let params_w: Vec<u16> = OsStr::new(&arg_string)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
    info.lpVerb = verb_w.as_ptr();
    info.lpFile = exe_w.as_ptr();
    info.lpParameters = params_w.as_ptr();
    info.nShow = SW_SHOWNORMAL as i32;

    let ok = unsafe { ShellExecuteExW(&mut info) };
    if ok != 0 {
        if info.hProcess.is_null() {
            return Ok(None);
        }
        let pid = unsafe { GetProcessId(info.hProcess) };
        unsafe { CloseHandle(info.hProcess) };
        Ok((pid != 0).then_some(pid))
    } else {
        let err = unsafe { GetLastError() };
        if err == ERROR_CANCELLED {
            Err(ElevateError::UserCancelled)
        } else {
            Err(ElevateError::Other(format!(
                "ShellExecuteExW failed, error code {}",
                err
            )))
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn self_elevate(_args: &CliArgs) -> Result<Option<u32>, ElevateError> {
    Err(ElevateError::Other(
        "self-elevation is only supported on Windows".into(),
    ))
}

fn build_elevation_arg_string(args: &CliArgs) -> String {
    let theme_str = match args.theme {
        ThemeArg::Light => "light",
        ThemeArg::Dark => "dark",
        ThemeArg::Auto => "auto",
    };
    let pairs: [(&str, String); 8] = [
        ("--zip", args.zip.to_string_lossy().into_owned()),
        ("--app-dir", args.app_dir.to_string_lossy().into_owned()),
        ("--exe-name", args.exe_name.clone()),
        ("--pid", args.pid.to_string()),
        ("--log", args.log.to_string_lossy().into_owned()),
        ("--lock", args.lock.to_string_lossy().into_owned()),
        ("--workdir", args.workdir.to_string_lossy().into_owned()),
        ("--theme", theme_str.to_string()),
    ];
    let mut out = String::new();
    for (k, v) in &pairs {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(k);
        out.push(' ');
        out.push_str(&quote_cmdline_arg(v));
    }
    if let Some(key) = installation_version_key(args) {
        out.push_str(" --install-key ");
        out.push_str(&quote_cmdline_arg(&key));
    }
    out.push_str(" --elevated");
    out
}

fn installation_version_key(args: &CliArgs) -> Option<String> {
    args.install_key
        .clone()
        .or_else(|| std::env::var("CINDY_VERSION_SYNC_KEY").ok())
}

#[cfg(test)]
mod version_metadata_args_tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn legacy_launchers_work_and_elevation_preserves_optional_install_key() {
        let mut args = CliArgs::try_parse_from([
            "updater",
            "--zip",
            "patch.zip",
            "--app-dir",
            "app",
            "--exe-name",
            "Cindy.exe",
            "--pid",
            "123",
            "--log",
            "update.log",
            "--lock",
            "lock",
            "--workdir",
            "temp",
        ])
        .unwrap();
        assert!(args.install_key.is_none());
        args.install_key = Some("5a59f1e9-8f21-5646-8eed-e6da4126bb5c".into());
        assert!(build_elevation_arg_string(&args)
            .ends_with("--install-key 5a59f1e9-8f21-5646-8eed-e6da4126bb5c --elevated"));
    }
}

fn quote_cmdline_arg(s: &str) -> String {
    if !s.is_empty()
        && !s.contains(' ')
        && !s.contains('\t')
        && !s.contains('"')
        && !s.contains('\\')
    {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    let mut backslashes: usize = 0;
    for c in s.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..=backslashes {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                out.push(c);
                backslashes = 0;
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

use super::*;
use std::io::Write;
use std::path::PathBuf;

struct Fixture {
    root: PathBuf,
    args: CliArgs,
}

static FIXTURE_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

impl Fixture {
    fn new() -> Self {
        let unique = FIXTURE_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("cindy-retry-test-{}-{unique}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let args = CliArgs {
            zip: root.join("update.zip"),
            app_dir: root.join("app"),
            exe_name: "Cindy.exe".into(),
            install_key: None,
            pid: std::process::id(),
            log: root.join("update.log"),
            lock: root.join(".updating"),
            workdir: root.join("cindy-update-123"),
            theme: ThemeArg::Dark,
            elevated: false,
        };
        fs::create_dir(&args.workdir).unwrap();
        fs::create_dir(&args.app_dir).unwrap();
        fs::write(args.app_dir.join("Cindy.exe"), b"old exe").unwrap();
        fs::create_dir(args.app_dir.join("resources")).unwrap();
        fs::write(args.app_dir.join("resources/app.asar"), b"old app").unwrap();
        let mut zip = zip::ZipWriter::new(File::create(&args.zip).unwrap());
        for (name, data) in [("Cindy.exe", "new exe"), ("resources/app.asar", "new app")] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(data.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        Self { root, args }
    }

    fn prepare(&self, args: &CliArgs) -> (PathBuf, PathBuf) {
        let (extract, backup) = staging_dirs(args);
        remove_staging_dir(&extract).unwrap();
        remove_staging_dir(&backup).unwrap();
        fs::create_dir(&extract).unwrap();
        fs::create_dir(&backup).unwrap();
        extract_zip(&args.zip, &extract, |_, _| {}).unwrap();
        snapshot_overwritten_files(&extract, &args.app_dir, &backup, |_, _| {}).unwrap();
        fs::write(&args.lock, b"updating").unwrap();
        (extract, backup)
    }

    fn assert_old_app(&self) {
        assert_eq!(
            fs::read(self.args.app_dir.join("Cindy.exe")).unwrap(),
            b"old exe"
        );
        assert_eq!(
            fs::read(self.args.app_dir.join("resources/app.asar")).unwrap(),
            b"old app"
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn launch_failure_rolls_back_and_same_package_succeeds_on_manual_retry() {
    let fixture = Fixture::new();
    let args = &fixture.args;
    let original_zip = fs::read(&args.zip).unwrap();
    let (extract, backup) = fixture.prepare(args);
    let mut attempt = AttemptState {
        app_stopped: true,
        ..Default::default()
    };
    let error = replace_and_launch(args, &extract, &backup, &mut attempt, &mut |_| {}, |exe| {
        assert_eq!(fs::read(exe).unwrap(), b"new exe");
        assert!(!args.lock.exists());
        anyhow::bail!("simulated launch failure")
    })
    .unwrap_err();
    assert!(error.to_string().contains("已回滚到旧版本"));
    fixture.assert_old_app();
    assert!(finish_failed_attempt(args, &attempt));
    assert!(!args.zip.exists());
    assert!(!extract.exists());
    assert!(!backup.exists());
    assert_eq!(fs::read(retry_archive(args)).unwrap(), original_zip);

    let retry = retry_args(args);
    let (extract, backup) = fixture.prepare(&retry);
    replace_and_launch(
        &retry,
        &extract,
        &backup,
        &mut attempt,
        &mut |_| {},
        |exe| {
            assert_eq!(fs::read(exe).unwrap(), b"new exe");
            assert_eq!(
                fs::read(args.app_dir.join("resources/app.asar")).unwrap(),
                b"new app"
            );
            assert!(!args.lock.exists());
            Ok(())
        },
    )
    .unwrap();
    assert!(!retry.zip.exists());
    assert!(!extract.exists());
    assert!(!backup.exists());
}

#[test]
fn rollback_failure_disables_retry_and_keeps_original_backup() {
    let fixture = Fixture::new();
    let args = &fixture.args;
    let (extract, backup) = fixture.prepare(args);
    let mut attempt = AttemptState {
        app_stopped: true,
        ..Default::default()
    };
    let error = replace_and_launch(args, &extract, &backup, &mut attempt, &mut |_| {}, |exe| {
        fs::remove_file(exe).unwrap();
        fs::create_dir(exe).unwrap();
        anyhow::bail!("simulated failed launch and blocked restore")
    })
    .unwrap_err();
    assert!(error.to_string().contains("回滚也失败"));
    assert!(attempt.rollback_failed);
    assert!(!finish_failed_attempt(args, &attempt));
    assert_eq!(fs::read(backup.join("Cindy.exe")).unwrap(), b"old exe");
    assert!(!args.zip.exists());
    assert!(!retry_archive(args).exists());
    assert!(!extract.exists());
}

#[test]
fn missing_backup_is_not_reported_as_a_successful_rollback() {
    let fixture = Fixture::new();
    let args = &fixture.args;
    let (extract, backup) = fixture.prepare(args);
    let moved_backup = backup.with_extension("preserved");
    let mut attempt = AttemptState {
        app_stopped: true,
        ..Default::default()
    };
    let error = replace_and_launch(args, &extract, &backup, &mut attempt, &mut |_| {}, |_| {
        fs::rename(&backup, &moved_backup).unwrap();
        anyhow::bail!("simulated failed launch and missing backup")
    })
    .unwrap_err();
    assert!(error.to_string().contains("回滚也失败"));
    assert!(attempt.rollback_failed);
    assert!(!finish_failed_attempt(args, &attempt));
    assert_eq!(
        fs::read(moved_backup.join("Cindy.exe")).unwrap(),
        b"old exe"
    );
}

struct RunningHost(std::process::Child);

impl RunningHost {
    fn start(fixture: &Fixture) -> Self {
        let programs = host_stop::host_program_dir(&fixture.args.app_dir);
        fs::create_dir_all(&programs).unwrap();
        let node = programs.join("node.exe");
        fs::copy(std::env::current_exe().unwrap(), &node).unwrap();
        let host = Self(
            std::process::Command::new(&node)
                .arg(programs.join("host.mjs"))
                .args([
                    "--exact",
                    "installer::retry_tests::retry_process_fixture",
                    "--ignored",
                ])
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !background_host_running(&fixture.args.app_dir) {
            assert!(std::time::Instant::now() < deadline, "host did not appear");
            std::thread::sleep(Duration::from_millis(50));
        }
        host
    }

    fn alive(&mut self) -> bool {
        self.0.try_wait().unwrap().is_none()
    }

    fn end(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for RunningHost {
    fn drop(&mut self) {
        self.end();
    }
}

#[test]
fn a_background_host_without_a_confirmed_stop_is_neither_killed_nor_replaced() {
    let fixture = Fixture::new();
    let mut host = RunningHost::start(&fixture);
    let retry = retry_args(&fixture.args);
    let mut elevated = retry_args(&fixture.args);
    elevated.zip = fixture.args.zip.clone();
    elevated.elevated = true;
    for (args, code, can_retry) in [
        (&elevated, host_stop::STILL_IN_USE, true),
        (&retry, host_stop::RESTART_REQUIRED, false),
    ] {
        let mut attempt = AttemptState::default();
        let error = stop_background_host(args, &mut attempt, &mut |_| {}).unwrap_err();
        assert_eq!(error.to_string(), code);
        assert_eq!(!attempt.host_unconfirmed, can_retry);
        assert_eq!(finish_failed_attempt(args, &attempt), can_retry);
        assert_eq!(retry.zip.exists(), can_retry);
    }
    assert!(ensure_retry_processes_closed(&fixture.args).is_ok());
    let error = terminate_appdir_processes(&fixture.args.app_dir, &mut |_| {}).unwrap_err();
    assert_eq!(error.to_string(), host_stop::STILL_IN_USE);
    assert!(host.alive());

    host.end();
    let mut attempt = AttemptState::default();
    assert!(!stop_background_host(&fixture.args, &mut attempt, &mut |_| {}).unwrap());
}

#[test]
fn a_host_that_appears_after_the_stop_keeps_every_installed_file() {
    let fixture = Fixture::new();
    let (extract, backup) = fixture.prepare(&fixture.args);
    let mut host = RunningHost::start(&fixture);
    let mut attempt = AttemptState::default();
    let replace = |attempt: &mut AttemptState| {
        replace_and_launch(
            &fixture.args,
            &extract,
            &backup,
            attempt,
            &mut |_| {},
            |_| Ok(()),
        )
    };
    let error = replace(&mut attempt).unwrap_err();
    assert_eq!(error.to_string(), host_stop::STILL_IN_USE);
    assert!(!attempt.rollback_failed);
    assert!(host.alive());
    fixture.assert_old_app();

    host.end();
    replace(&mut attempt).unwrap();
    assert_eq!(
        fs::read(fixture.args.app_dir.join("Cindy.exe")).unwrap(),
        b"new exe"
    );
}

#[test]
fn an_update_that_cannot_be_prepared_fails_before_the_host_is_asked_to_stop() {
    for (broken, expected_retry) in [(true, false), (false, false)] {
        let fixture = Fixture::new();
        let retry = retry_args(&fixture.args);
        fs::rename(&fixture.args.zip, &retry.zip).unwrap();
        if broken {
            fs::write(&retry.zip, b"broken archive").unwrap();
        }
        let mut host = RunningHost::start(&fixture);
        let mut asked = false;
        let mut locks = Vec::new();
        let mut failure = None;
        let lock = retry.lock.clone();
        run(retry, |event| match event {
            InstallerEvent::Phase(Phase::Waiting, message) if message == "stopHost" => {
                asked = true;
                locks.push(fs::read_to_string(&lock).unwrap());
            }
            InstallerEvent::Failed {
                error, can_retry, ..
            } => failure = Some((error, can_retry)),
            _ => {}
        });
        let (error, can_retry) = failure.unwrap();
        assert_eq!(asked, !broken);
        assert_eq!(error == host_stop::RESTART_REQUIRED, !broken, "{error}");
        assert_eq!(can_retry, expected_retry);
        assert!(locks
            .iter()
            .all(|lock| *lock == format!("updating {}", std::process::id())));
        assert!(!lock.exists());
        assert!(host.alive());
        fixture.assert_old_app();
    }
}

#[test]
fn retry_rejects_running_processes_without_terminating_them() {
    let fixture = Fixture::new();
    let executable = fixture.args.app_dir.join("retry-process-fixture.exe");
    fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
    struct Child(std::process::Child);
    impl Drop for Child {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut child = Child(
        std::process::Command::new(&executable)
            .args([
                "--exact",
                "installer::retry_tests::retry_process_fixture",
                "--ignored",
            ])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while ensure_retry_processes_closed(&fixture.args).is_ok() {
        assert!(
            std::time::Instant::now() < deadline,
            "fixture did not appear"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(
        ensure_retry_processes_closed(&fixture.args),
        Err("processes_running".into())
    );
    assert!(
        child.0.try_wait().unwrap().is_none(),
        "retry must not kill the process"
    );
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    assert!(ensure_retry_processes_closed(&fixture.args).is_ok());
}

#[test]
fn updater_detection_includes_temp_processes_and_the_uac_handoff() {
    let fixture = Fixture::new();
    let updater = fixture.args.workdir.join("cindy-updater-999.exe");
    assert!(!fixture.args.lock.exists());
    let current = fixture.args.workdir.join("cindy-updater-123.exe");
    assert!(is_other_updater(
        "cindy-updater-999.exe",
        Some(&updater),
        Some(&current)
    ));
    assert!(is_other_updater("Cindy-Updater.exe", None, Some(&current)));
    assert!(is_other_updater(
        "xdt-updater-999.exe",
        Some(&updater),
        Some(&current)
    ));
    assert!(!is_other_updater(
        "cindy-updater-123.exe",
        Some(&current),
        Some(&current)
    ));
    assert!(!is_other_updater("Cindy.exe", None, Some(&current)));
    assert!(!is_other_updater(
        "cindy-updater-helper.exe",
        None,
        Some(&current)
    ));
}

#[test]
fn active_update_blocks_retry_and_close_without_deleting_its_lock() {
    let fixture = Fixture::new();
    let args = &fixture.args;
    prepare_retry_archive(args).unwrap();
    fs::write(&args.lock, b"other updater owns this").unwrap();
    assert_eq!(
        ensure_retry_processes_closed(args),
        Err("updater_busy".into())
    );
    let mut failure = None;
    run(retry_args(args), |event| {
        if let InstallerEvent::Failed {
            error,
            can_retry,
            relaunch_on_close,
        } = event
        {
            failure = Some((error, can_retry, relaunch_on_close));
        }
    });
    assert_eq!(failure, Some(("updater_busy".into(), true, false)));
    assert_eq!(fs::read(&args.lock).unwrap(), b"other updater owns this");
    assert!(retry_available(&retry_archive(args)));
    abandon_retry_with(args, true, |_| {
        panic!("Close must not launch during another update")
    })
    .unwrap();
    assert_eq!(fs::read(&args.lock).unwrap(), b"other updater owns this");
    assert!(!retry_archive(args).exists());
    fixture.assert_old_app();
}

#[test]
#[ignore = "child process fixture, invoked only by the retry process test"]
fn retry_process_fixture() {
    std::thread::sleep(Duration::from_secs(30));
}

#[test]
fn retry_skips_original_pid_and_rejects_malformed_zip_without_touching_app() {
    let fixture = Fixture::new();
    prepare_retry_archive(&fixture.args).unwrap();
    let mut retry = retry_args(&fixture.args);
    retry.pid = std::process::id();
    fs::write(&retry.zip, b"not a zip").unwrap();
    let mut failure = None;
    run(retry.clone(), |event| {
        if let InstallerEvent::Failed {
            can_retry,
            relaunch_on_close,
            ..
        } = event
        {
            failure = Some((can_retry, relaunch_on_close));
        }
    });
    assert_eq!(failure, Some((false, true)));
    fixture.assert_old_app();
    assert!(!retry.zip.exists());
    assert!(!retry.lock.exists());
}

#[test]
fn close_discards_only_its_retry_package_and_keeps_failed_rollback_backup() {
    let fixture = Fixture::new();
    let args = &fixture.args;
    prepare_retry_archive(args).unwrap();
    fs::write(&args.zip, b"later update").unwrap();
    let (_, backup) = staging_dirs(args);
    fs::create_dir(&backup).unwrap();
    fs::write(backup.join("Cindy.exe"), b"recovery").unwrap();
    abandon_retry(args, false);
    abandon_retry(args, false);
    assert!(!retry_archive(args).exists());
    assert_eq!(fs::read(&args.zip).unwrap(), b"later update");
    assert_eq!(fs::read(backup.join("Cindy.exe")).unwrap(), b"recovery");
}

#[test]
fn close_starts_the_restored_app_after_removing_the_retry_package() {
    let fixture = Fixture::new();
    let args = &fixture.args;
    prepare_retry_archive(args).unwrap();
    let mut launched = false;
    abandon_retry_with(args, true, |exe| {
        assert_eq!(exe, args.app_dir.join(&args.exe_name));
        assert_eq!(fs::read(exe).unwrap(), b"old exe");
        assert!(!retry_archive(args).exists());
        launched = true;
        Ok(())
    })
    .unwrap();
    assert!(launched);
}

#[test]
fn pre_install_failure_retains_package_and_discards_partial_snapshots() {
    let fixture = Fixture::new();
    let (extract, backup) = fixture.prepare(&fixture.args);
    assert!(finish_failed_attempt(
        &fixture.args,
        &AttemptState::default()
    ));
    assert!(!extract.exists());
    assert!(!backup.exists());
    fixture.assert_old_app();
    assert!(retry_available(&retry_archive(&fixture.args)));
}

#[test]
fn retry_preserves_install_arguments_for_both_elevation_states() {
    let fixture = Fixture::new();
    let mut args = fixture.args.clone();
    args.install_key = Some("installation-key".into());
    for elevated in [false, true] {
        args.elevated = elevated;
        let retry = retry_args(&args);
        assert_eq!(retry.zip, retry_archive(&args));
        assert_eq!(retry.pid, 0);
        assert_eq!(retry.app_dir, args.app_dir);
        assert_eq!(retry.exe_name, args.exe_name);
        assert_eq!(retry.workdir, args.workdir);
        assert_eq!(retry.log, args.log);
        assert_eq!(retry.lock, args.lock);
        assert_eq!(retry.install_key, args.install_key);
        assert_eq!(retry.elevated, elevated);
        assert!(matches!(retry.theme, ThemeArg::Dark));
    }
}

#[test]
fn missing_archive_and_existing_retry_are_not_silently_reused() {
    let fixture = Fixture::new();
    let args = &fixture.args;
    let retry = retry_archive(args);
    fs::write(&retry, b"existing retry").unwrap();
    assert!(prepare_retry_archive(args).is_err());
    assert_eq!(fs::read(&retry).unwrap(), b"existing retry");
    fs::remove_file(&args.zip).unwrap();
    fs::remove_file(&retry).unwrap();
    assert!(!retry_available(&retry));
    assert!(!finish_failed_attempt(args, &AttemptState::default()));
    fs::create_dir(&retry).unwrap();
    assert!(!retry_available(&retry));
}

#[test]
fn the_update_lock_stays_held_until_it_names_the_elevated_copy() {
    let fixture = Fixture::new();
    let mut attempt = AttemptState::default();
    write_update_lock(&fixture.args, &mut attempt).unwrap();
    let current = || fs::read_to_string(&fixture.args.lock).unwrap();
    hand_lock_to_elevated_copy(&fixture.args, &attempt, |_| {
        assert_eq!(current(), lock_holder(std::process::id()));
        Ok(Some(4242))
    })
    .unwrap();
    assert_eq!(current(), lock_holder(4242));
    assert!(!holds_update_lock(&fixture.args));

    hand_lock_to_elevated_copy(&fixture.args, &attempt, |_| Ok(None)).unwrap();
    assert!(!fixture.args.lock.exists());
}

#[test]
fn a_refused_elevation_leaves_the_lock_to_the_updater_that_wrote_it() {
    let fixture = Fixture::new();
    let mut attempt = AttemptState::default();
    write_update_lock(&fixture.args, &mut attempt).unwrap();
    assert!(hand_lock_to_elevated_copy(&fixture.args, &attempt, |_| Err(
        ElevateError::UserCancelled
    ))
    .is_err());
    assert_eq!(
        fs::read_to_string(&fixture.args.lock).unwrap(),
        format!("updating {}", std::process::id())
    );
    assert!(attempt.lock_written);
}

#[test]
fn elevation_without_a_stopped_host_writes_no_lock() {
    let fixture = Fixture::new();
    let attempt = AttemptState::default();
    hand_lock_to_elevated_copy(&fixture.args, &attempt, |_| Ok(Some(4242))).unwrap();
    assert!(!fixture.args.lock.exists());
}

#[test]
fn a_retry_that_needs_elevation_continues_with_the_lock_it_was_given() {
    let fixture = Fixture::new();
    let elevated_retry = CliArgs {
        elevated: true,
        ..retry_args(&fixture.args)
    };
    fs::rename(&fixture.args.zip, &elevated_retry.zip).unwrap();
    let mut attempt = AttemptState::default();
    write_update_lock(&fixture.args, &mut attempt).unwrap();
    hand_lock_to_elevated_copy(&fixture.args, &attempt, |_| Ok(Some(std::process::id()))).unwrap();

    let mut replaced = false;
    let mut failure = None;
    run(elevated_retry.clone(), |event| match event {
        InstallerEvent::Phase(Phase::Launching, _) => replaced = true,
        InstallerEvent::Failed {
            error, can_retry, ..
        } => failure = Some((error, can_retry)),
        _ => {}
    });
    let (error, can_retry) = failure.unwrap();
    assert!(replaced, "{error}");
    assert!(can_retry);
    assert!(!fixture.args.lock.exists());
    assert_eq!(ensure_retry_processes_closed(&elevated_retry), Ok(()));
    fixture.assert_old_app();
}

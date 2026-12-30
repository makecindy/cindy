mod capture;
mod capture_protocol;
mod consent;
mod cursor;
mod identity;
mod naming;
mod pipe;
mod security;
mod service;
mod staging;
mod win;
use naming::Installation;
use sha2::{Digest, Sha256};
use std::path::Path;
use win::*;

fn legacy_service_name_for(path: &Path) -> Result<String> {
    let path = path.canonicalize()?.to_string_lossy().to_lowercase();
    Ok(format!("CindyRemoteDesktop-{:x}", Sha256::digest(path.as_bytes()))[..35].to_string())
}

fn legacy_service_name() -> Result<String> {
    legacy_service_name_for(&std::env::current_exe()?)
}

fn uninstall_before_install(installation: &Installation, bundled: &Path) -> Staged<()> {
    service::uninstall(&installation.service())?;
    if let Ok(legacy) = legacy_service_name_for(bundled) {
        if legacy != installation.service() {
            service::uninstall(&legacy)?;
        }
    }
    Ok(())
}

fn bundled() -> Staged<Installation> {
    bundled_from(&std::env::current_exe().stage(Step::ProtectedOpen)?)
}

fn bundled_from(path: &Path) -> Staged<Installation> {
    if !path
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case(naming::HOST_EXE))
    {
        return refuse(Step::ProtectedOpen);
    }
    Installation::of_bundled(path)
}

fn run() -> Staged<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--service") => service::run().stage(Step::Service),
        Some("--worker") if args.len() == 2 => service::worker(&args[1]).stage(Step::Worker),
        Some("--install") if args.len() == 2 || args.len() == 3 => {
            let pid = args[1]
                .parse::<u32>()
                .map_err(|_| Failure::new(Step::Args, 0))?;
            let development = args.get(2).is_some_and(|arg| arg == "--development");
            if args.len() == 3 && !development {
                return refuse(Step::Args);
            }
            let installation = if development {
                bundled()?.for_development()
            } else {
                bundled()?
            };
            let bundled = std::env::current_exe().stage(Step::ProtectedOpen)?;
            uninstall_before_install(&installation, &bundled)?;
            service::install(&installation)?;
            service::authorize(&installation, pid)
        }
        Some("--install-from") if args.len() == 5 || args.len() == 6 => {
            let source = std::path::PathBuf::from(&args[1]);
            let expected_host_hash = &args[2];
            let expected_input_hash = &args[3];
            let pid = args[4]
                .parse::<u32>()
                .map_err(|_| Failure::new(Step::Args, 0))?;
            let development = args.get(5).is_some_and(|arg| arg == "--development");
            let persistent = args.get(5).is_some_and(|arg| arg == "--persistent");
            if args.len() == 6 && !development && !persistent
                || expected_host_hash.len() != 64
                || expected_input_hash.len() != 64
                || !expected_host_hash.bytes().all(|b| b.is_ascii_hexdigit())
                || !expected_input_hash.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return refuse(Step::Args);
            }
            let mut installation = bundled_from(&source)?;
            if development {
                installation = installation.for_development();
            } else if persistent {
                let grant = identity::enroll(&installation, pid).stage(Step::ClientIdentity)?;
                installation.consent = consent::Consent::Installed(grant);
            }
            uninstall_before_install(&installation, &source)?;
            staging::stage_from_verified(
                &installation,
                &source,
                Some(expected_host_hash),
                Some(expected_input_hash),
            )?;
            let result = service::install_staged(&installation)
                .and_then(|()| service::authorize(&installation, pid));
            if result.is_err() && persistent {
                service::uninstall(&installation.service())?;
            }
            result
        }
        Some("--uninstall-from") if args.len() == 2 => {
            let source = std::path::PathBuf::from(&args[1]);
            let installation = bundled_from(&source)?;
            service::uninstall(&installation.service())?;
            if let Ok(legacy) = legacy_service_name_for(&source) {
                service::uninstall(&legacy)?;
            }
            Ok(())
        }
        Some("--uninstall") => {
            let installation = bundled()?;
            service::uninstall(&installation.service())?;
            if let Ok(legacy) = legacy_service_name() {
                service::uninstall(&legacy)?;
            }
            staging::unstage(&installation)
        }
        Some("--elevate-install") if args.len() == 2 || args.len() == 3 => {
            let pid = args[1]
                .parse::<u32>()
                .map_err(|_| Failure::new(Step::Args, 0))?;
            let development = args.get(2).is_some_and(|arg| arg == "--development");
            if args.len() == 3 && !development && args[2] != "--persistent" {
                return refuse(Step::Args);
            }
            let installation = if development {
                bundled()?.for_development()
            } else {
                bundled()?
            };
            let (main, _) = security::authorize_client(pid, &installation.install, development)
                .stage(Step::ClientIdentity)?;
            let trusted_main = if development {
                None
            } else {
                Some(image(main.0).stage(Step::ClientIdentity)?)
            };
            let mut child = vec!["--install-from".to_owned(), pid.to_string()];
            child.extend(args.get(2).cloned());
            service::elevate(&installation, &child, trusted_main.as_deref())
        }
        Some("--elevate-uninstall") => {
            let installation = bundled()?;
            service::elevate(&installation, &["--uninstall-from".to_owned()], None)
        }
        Some("--can-preserve-on-update") if args.len() == 1 => {
            service::preserve_on_update(&bundled()?)
        }
        Some("--status") => {
            let status = match bundled() {
                Ok(installation) => service::registration(&installation)
                    .unwrap_or("unavailable")
                    .to_string(),
                Err(failure) => format!("installRequired {}", failure.detail()),
            };
            println!("{status}");
            Ok(())
        }
        _ => refuse(Step::Args),
    }
}
fn main() {
    if let Err(failure) = run() {
        println!("{}", failure.line());
        std::process::exit(failure.exit_code() as i32);
    }
}

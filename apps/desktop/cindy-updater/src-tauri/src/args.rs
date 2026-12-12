use std::path::PathBuf;

use clap::Parser;

#[derive(Parser, Debug, Clone)]
#[command(
    name = "cindy-updater",
    version,
    about = "CLI args delivered by the main Electron process when it spawns the updater. Spec: see `executeUpdateWindows` in `apps/desktop/src/main/updateService.ts`."
)]
pub struct CliArgs {
    #[arg(long, help = "Path to the downloaded zip patch.")]
    pub zip: PathBuf,

    #[arg(long = "app-dir", help = "Application install directory (where the running exe lives).")]
    pub app_dir: PathBuf,

    #[arg(long = "exe-name", help = "File name of the main exe inside `app_dir`, e.g. `xdt-maker.exe`.")]
    pub exe_name: String,

    #[arg(
        long = "install-key",
        help = "Metadata identity forwarded only when this updater elevates itself. Electron uses an environment variable so old updater binaries still work."
    )]
    pub install_key: Option<String>,

    #[arg(long, help = "PID of the main Electron process to wait for before swapping files.")]
    pub pid: u32,

    #[arg(long, help = "Append-only log file path (shared with the legacy .cmd flow).")]
    pub log: PathBuf,

    #[arg(long, help = "Lock file path. Created before file swap, deleted after.")]
    pub lock: PathBuf,

    #[arg(
        long,
        help = "Working directory pre-created by the Electron main process. Houses the updater binary, the extract staging dir, and the rollback backup dir — keeping a single timestamped folder per update attempt rather than three siblings under %TEMP%."
    )]
    pub workdir: PathBuf,

    #[arg(
        long,
        value_enum,
        default_value_t = ThemeArg::Auto,
        help = "Color theme to render the UI in. The Electron main process passes the user's current xdt-maker theme so the updater window matches whatever the user is looking at — without this, the WebView would default to the OS preference, which can disagree with an in-app theme override."
    )]
    pub theme: ThemeArg,

    #[arg(
        long,
        default_value_t = false,
        help = "Re-entry marker: set by the updater itself when it relaunches as administrator via ShellExecuteExW(runas). Prevents an infinite UAC loop — if the elevated child STILL can't write to app_dir (e.g. AV holding a file open), it bails with a clear error instead of asking the user to authorize again. Never set by the Electron main process; only by the updater itself during self-elevation."
    )]
    pub elevated: bool,
}

#[derive(Copy, Clone, Debug, clap::ValueEnum)]
pub enum ThemeArg {
    Light,
    Dark,
    Auto,
}

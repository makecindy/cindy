use std::{
    io::{self, Read, Write},
    ptr,
    time::Duration,
};
use windows::Win32::{
    Media::Audio::{
        eConsole, eRender, Endpoints::IAudioEndpointVolume, IMMDeviceEnumerator, MMDeviceEnumerator,
    },
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    },
};

pub fn run() -> bool {
    unsafe {
        if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
            return false;
        }
        let result = default_output().is_ok_and(|volume| {
            hold(
                io::stdin().lock(),
                io::stdout().lock(),
                || volume.GetMute().ok().map(|value| value.as_bool()),
                |muted| volume.SetMute(muted, ptr::null()).is_ok(),
            )
        });
        CoUninitialize();
        result
    }
}

unsafe fn default_output() -> windows::core::Result<IAudioEndpointVolume> {
    let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    device.Activate(CLSCTX_ALL, None)
}

fn hold(
    mut input: impl Read,
    mut output: impl Write,
    read: impl Fn() -> Option<bool>,
    mut set: impl FnMut(bool) -> bool,
) -> bool {
    if read().is_none() || !super::write_line_to(&mut output, "host-mute-v1") {
        return false;
    }
    let mut command = [0u8];
    match input.read(&mut command) {
        Ok(0) => return true,
        Ok(1) if command == [b'M'] => (),
        _ => return false,
    }
    let Some(already_muted) = read() else {
        return false;
    };
    if !already_muted && !set(true) {
        return false;
    }
    if super::write_line_to(&mut output, "muted") {
        let _ = input.read(&mut command);
    }
    if already_muted {
        return true;
    }
    for delay in [0, 50, 200] {
        std::thread::sleep(Duration::from_millis(delay));
        if set(false) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probes_and_unknown_commands_never_change_output() {
        for command in [b"".as_slice(), b"X"] {
            let mut output = Vec::new();
            assert_eq!(
                hold(command, &mut output, || Some(false), |_| panic!()),
                command.is_empty()
            );
            assert_eq!(output, b"host-mute-v1\n");
        }
    }

    #[test]
    fn eof_restores_only_the_mute_this_process_applied() {
        for initial in [true, false] {
            let mut writes = Vec::new();
            let mut output = Vec::new();
            assert!(hold(b"M".as_slice(), &mut output, || Some(initial), |v| {
                writes.push(v);
                true
            }));
            assert!(output.ends_with(b"muted\n"));
            assert_eq!(writes, if initial { vec![] } else { vec![true, false] });
        }
    }

    #[test]
    fn failed_ack_still_restores_and_retries_transient_errors() {
        let mut writes = Vec::new();
        let mut output = [0u8; 15];
        assert!(hold(b"M".as_slice(), &mut output[..], || Some(false), |v| {
            writes.push(v);
            writes.len() != 2
        }));
        assert_eq!(writes, [true, false, false]);
    }
}

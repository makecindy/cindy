use crate::Apartment;
use napi_derive::napi;
use std::ptr;
use windows::{
    core::{Error as WinError, HRESULT},
    Win32::{
        Foundation::{BOOL, ERROR_NOT_FOUND},
        Media::Audio::{
            eConsole, eRender, Endpoints::IAudioEndpointVolume, IMMDeviceEnumerator,
            MMDeviceEnumerator, AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_E_ENDPOINT_CREATE_FAILED,
            AUDCLNT_E_SERVICE_NOT_RUNNING,
        },
        System::Com::{CoCreateInstance, CLSCTX_ALL},
    },
};

fn is_audio_unavailable(code: HRESULT) -> bool {
    code == ERROR_NOT_FOUND.to_hresult()
        || code == AUDCLNT_E_DEVICE_INVALIDATED
        || code == AUDCLNT_E_ENDPOINT_CREATE_FAILED
        || code == AUDCLNT_E_SERVICE_NOT_RUNNING
}

fn map_audio_error(error: WinError) -> napi::Error {
    if is_audio_unavailable(error.code()) {
        napi::Error::from_reason(format!("SYSTEM_AUDIO_UNAVAILABLE: {error}"))
    } else {
        napi::Error::from_reason(format!("Windows Core Audio: {error}"))
    }
}

fn with_default_endpoint_volume<T>(
    operation: impl FnOnce(&IAudioEndpointVolume) -> windows::core::Result<T>,
) -> napi::Result<T> {
    let _apartment = Apartment::enter().map_err(map_audio_error)?;
    let result = unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(map_audio_error)?;
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(map_audio_error)?;
        let volume: IAudioEndpointVolume =
            device.Activate(CLSCTX_ALL, None).map_err(map_audio_error)?;
        operation(&volume).map_err(map_audio_error)
    };
    result
}

#[napi]
pub fn get_system_output_muted() -> napi::Result<bool> {
    with_default_endpoint_volume(|volume| unsafe { volume.GetMute().map(BOOL::as_bool) })
}

#[napi]
pub fn set_system_output_muted(muted: bool) -> napi::Result<()> {
    with_default_endpoint_volume(|volume| unsafe { volume.SetMute(muted, ptr::null()) })
}

#[napi]
pub fn mute_system_output_and_read_previous() -> napi::Result<bool> {
    with_default_endpoint_volume(|volume| unsafe {
        let was_muted = volume.GetMute()?.as_bool();
        if !was_muted {
            volume.SetMute(true, ptr::null())?;
        }
        Ok(was_muted)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::E_ACCESSDENIED;

    #[test]
    fn classifies_unavailable_core_audio_hresults() {
        assert!(is_audio_unavailable(HRESULT(0x80070490_u32 as i32)));
        assert!(is_audio_unavailable(ERROR_NOT_FOUND.to_hresult()));
        assert!(is_audio_unavailable(AUDCLNT_E_DEVICE_INVALIDATED));
        assert!(is_audio_unavailable(AUDCLNT_E_ENDPOINT_CREATE_FAILED));
        assert!(is_audio_unavailable(AUDCLNT_E_SERVICE_NOT_RUNNING));
        assert!(!is_audio_unavailable(E_ACCESSDENIED));
    }

    #[test]
    fn maps_unavailable_errors_to_system_audio_unavailable_reason() {
        let not_found = map_audio_error(WinError::from(ERROR_NOT_FOUND.to_hresult()));
        assert!(not_found.reason.contains("SYSTEM_AUDIO_UNAVAILABLE"));

        let invalidated = map_audio_error(WinError::from(AUDCLNT_E_DEVICE_INVALIDATED));
        assert!(invalidated.reason.contains("SYSTEM_AUDIO_UNAVAILABLE"));

        let denied = map_audio_error(WinError::from(E_ACCESSDENIED));
        assert!(denied.reason.starts_with("Windows Core Audio:"));
        assert!(!denied.reason.contains("SYSTEM_AUDIO_UNAVAILABLE"));
    }

    #[test]
    fn reads_default_output_mute_state_or_reports_unavailable_cleanly() {
        match get_system_output_muted() {
            Ok(_) => {}
            Err(error) => assert!(
                error.reason.contains("SYSTEM_AUDIO_UNAVAILABLE"),
                "unexpected Core Audio error: {}",
                error.reason
            ),
        }
    }

    #[test]
    fn apartment_tolerates_preinitialized_mta_thread() {
        use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

        let result = std::thread::spawn(|| unsafe {
            let mta = CoInitializeEx(None, COINIT_MULTITHREADED);
            assert!(mta.is_ok());
            let entered = Apartment::enter();
            assert!(entered.is_ok());
            let read_result = get_system_output_muted();
            drop(entered);
            CoUninitialize();
            read_result
        })
        .join()
        .expect("worker thread should not panic");

        match result {
            Ok(_) => {}
            Err(error) => assert!(
                error.reason.contains("SYSTEM_AUDIO_UNAVAILABLE"),
                "unexpected Core Audio error on MTA thread: {}",
                error.reason
            ),
        }
    }
}

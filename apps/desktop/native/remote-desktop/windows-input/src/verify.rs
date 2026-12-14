use windows::{
    core::{factory, HSTRING},
    Foundation::IAsyncOperation,
    Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier},
    Win32::{
        Foundation::HWND,
        System::WinRT::{IUserConsentVerifierInterop, RoInitialize, RO_INIT_SINGLETHREADED},
    },
};

pub fn verify(window: isize, reason: &str) -> Option<bool> {
    unsafe {
        let _ = RoInitialize(RO_INIT_SINGLETHREADED);
    }
    let interop = factory::<UserConsentVerifier, IUserConsentVerifierInterop>().ok()?;
    let operation: IAsyncOperation<UserConsentVerificationResult> = unsafe {
        interop
            .RequestVerificationForWindowAsync(HWND(window as *mut _), &HSTRING::from(reason))
            .ok()?
    };
    match operation.get().ok()? {
        UserConsentVerificationResult::Verified => Some(true),
        UserConsentVerificationResult::Canceled | UserConsentVerificationResult::RetriesExhausted => {
            Some(false)
        }
        _ => None,
    }
}

use std::{
    io::{self, Read, Write},
    mem::{size_of, size_of_val},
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

use windows_sys::Win32::{
    Foundation::{
        CloseHandle, GetLastError, LocalFree, SetLastError, ERROR_ALREADY_EXISTS,
        ERROR_FILE_NOT_FOUND, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Security::{
        Authorization::{
            ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
            ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo,
            SE_KERNEL_OBJECT,
        },
        Cryptography::{BCryptHash, BCRYPT_SHA256_ALG_HANDLE},
        GetTokenInformation, TokenUser, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
        SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    },
    System::Threading::{
        CreateEventExW, CreateMutexExW, GetCurrentProcess, OpenEventW, OpenProcessToken,
        ReleaseMutex, WaitForSingleObject, CREATE_EVENT_INITIAL_SET, CREATE_EVENT_MANUAL_RESET,
        CREATE_MUTEX_INITIAL_OWNER, MUTEX_MODIFY_STATE, SYNCHRONIZATION_READ_CONTROL,
        SYNCHRONIZATION_SYNCHRONIZE,
    },
};

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

struct LocalMemory(*mut std::ffi::c_void);
impl Drop for LocalMemory {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

fn user_sid() -> Option<String> {
    unsafe {
        let mut token = ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let token = Handle(token);
        let mut storage = [0usize; 128];
        let mut length = 0;
        if GetTokenInformation(
            token.0,
            TokenUser,
            storage.as_mut_ptr().cast(),
            size_of_val(&storage) as u32,
            &mut length,
        ) == 0
        {
            return None;
        }
        let mut sid = ptr::null_mut();
        if ConvertSidToStringSidW((*storage.as_ptr().cast::<TOKEN_USER>()).User.Sid, &mut sid) == 0
        {
            return None;
        }
        let _allocation = LocalMemory(sid.cast());
        windows::core::PWSTR(sid).to_string().ok()
    }
}

const SECURITY: u32 = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
const READ_AND_WAIT: u32 = SYNCHRONIZATION_READ_CONTROL | SYNCHRONIZATION_SYNCHRONIZE;
const MUTEX_ACCESS: u32 = READ_AND_WAIT | MUTEX_MODIFY_STATE;

impl LocalMemory {
    fn security_string(&self) -> Option<String> {
        unsafe {
            let mut sddl = ptr::null_mut();
            if ConvertSecurityDescriptorToStringSecurityDescriptorW(
                self.0,
                1,
                SECURITY,
                &mut sddl,
                ptr::null_mut(),
            ) == 0
            {
                return None;
            }
            let _allocation = LocalMemory(sddl.cast());
            windows::core::PWSTR(sddl).to_string().ok()
        }
    }
}

struct Scope {
    sid: String,
    gate: Vec<u16>,
    owners: Vec<u16>,
}

impl Scope {
    fn new(endpoint: &[u16]) -> Option<Self> {
        let sid = user_sid()?;
        let input: Vec<u8> = wide(&sid)
            .into_iter()
            .chain(endpoint.iter().copied())
            .flat_map(u16::to_le_bytes)
            .collect();
        let mut hash = [0u8; 32];
        if unsafe {
            BCryptHash(
                BCRYPT_SHA256_ALG_HANDLE,
                ptr::null(),
                0,
                input.as_ptr(),
                input.len().try_into().ok()?,
                hash.as_mut_ptr(),
                32,
            )
        } != 0
        {
            return None;
        }
        let name = format!("Local\\Cindy.HostMute.v2.{hash:02x?}");
        Some(Self {
            sid,
            gate: wide(&format!("{name}.gate")),
            owners: wide(&format!("{name}.owners")),
        })
    }

    fn create(
        &self,
        access: u32,
        create: impl FnOnce(&SECURITY_ATTRIBUTES) -> HANDLE,
    ) -> Option<(Handle, bool)> {
        unsafe {
            let sddl = wide(&format!("O:{0}D:P(A;;0x{access:08x};;;{0})", self.sid));
            let mut descriptor = ptr::null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor,
                ptr::null_mut(),
            ) == 0
            {
                return None;
            }
            let expected = LocalMemory(descriptor);
            let attrs = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            SetLastError(0);
            let handle = create(&attrs);
            let exists = GetLastError() == ERROR_ALREADY_EXISTS;
            if handle.is_null() {
                return None;
            }
            let handle = Handle(handle);
            if exists {
                let mut actual = ptr::null_mut();
                if GetSecurityInfo(
                    handle.0,
                    SE_KERNEL_OBJECT,
                    SECURITY,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    &mut actual,
                ) != 0
                {
                    return None;
                }
                if LocalMemory(actual).security_string()? != expected.security_string()? {
                    return None;
                }
            }
            Some((handle, exists))
        }
    }

    fn acquire(
        &self,
        read: impl Fn() -> Option<bool>,
        set: &mut impl FnMut(bool) -> bool,
    ) -> Option<Lease<'_>> {
        let (gate, existing_gate) = self.create(MUTEX_ACCESS, |attrs| unsafe {
            CreateMutexExW(
                attrs,
                self.gate.as_ptr(),
                CREATE_MUTEX_INITIAL_OWNER,
                MUTEX_ACCESS,
            )
        })?;
        let lock = if existing_gate {
            Lock::wait(&gate)?
        } else {
            Lock(&gate)
        };
        let muted = read()?;
        let flags = CREATE_EVENT_MANUAL_RESET | if muted { 0 } else { CREATE_EVENT_INITIAL_SET };
        let (owners, existing) = self.create(READ_AND_WAIT, |attrs| unsafe {
            CreateEventExW(attrs, self.owners.as_ptr(), flags, READ_AND_WAIT)
        })?;
        if existing && (!existing_gate || !muted) {
            return None;
        }
        let restore = match unsafe { WaitForSingleObject(owners.0, 0) } {
            WAIT_OBJECT_0 => true,
            WAIT_TIMEOUT => false,
            _ => return None,
        };
        if !muted && !set(true) {
            return None;
        }
        drop(lock);
        Some(Lease {
            name: &self.owners,
            gate,
            owners,
            restore,
        })
    }
}

struct Lock<'a>(&'a Handle);
impl<'a> Lock<'a> {
    fn wait(gate: &'a Handle) -> Option<Self> {
        match unsafe { WaitForSingleObject(gate.0, 1000) } {
            WAIT_OBJECT_0 => Some(Self(gate)),
            WAIT_ABANDONED => {
                drop(Self(gate));
                None
            }
            _ => None,
        }
    }
}
impl Drop for Lock<'_> {
    fn drop(&mut self) {
        unsafe {
            let Self(gate) = self;
            ReleaseMutex(gate.0);
        }
    }
}

struct Lease<'a> {
    name: &'a [u16],
    gate: Handle,
    owners: Handle,
    restore: bool,
}

impl Lease<'_> {
    fn release(self, mut set: impl FnMut(bool) -> bool) -> bool {
        let Some(_lock) = Lock::wait(&self.gate) else {
            return false;
        };
        drop(self.owners);
        if !self.restore {
            return true;
        }
        unsafe {
            let other = OpenEventW(SYNCHRONIZATION_SYNCHRONIZE, 0, self.name.as_ptr());
            if !other.is_null() {
                drop(Handle(other));
                return true;
            }
            if GetLastError() != ERROR_FILE_NOT_FOUND {
                return false;
            }
        }
        for delay in [0, 50, 200] {
            std::thread::sleep(Duration::from_millis(delay));
            if set(false) {
                return true;
            }
        }
        false
    }
}

pub fn run() -> bool {
    unsafe {
        if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
            return false;
        }
        let result = default_output().is_ok_and(|(volume, endpoint)| {
            hold(
                io::stdin().lock(),
                io::stdout().lock(),
                &endpoint,
                || volume.GetMute().ok().map(|value| value.as_bool()),
                |muted| volume.SetMute(muted, ptr::null()).is_ok(),
            )
        });
        CoUninitialize();
        result
    }
}

unsafe fn default_output() -> windows::core::Result<(IAudioEndpointVolume, Vec<u16>)> {
    let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let id = device.GetId()?;
    let endpoint = id.as_wide().to_vec();
    windows::Win32::System::Com::CoTaskMemFree(Some(id.0.cast()));
    Ok((device.Activate(CLSCTX_ALL, None)?, endpoint))
}

fn hold(
    mut input: impl Read,
    mut output: impl Write,
    endpoint: &[u16],
    read: impl Fn() -> Option<bool>,
    mut set: impl FnMut(bool) -> bool,
) -> bool {
    if read().is_none() || !super::write_line_to(&mut output, "host-mute-v2") {
        return false;
    }
    let mut command = [0u8];
    match input.read(&mut command) {
        Ok(0) => return true,
        Ok(1) if command == [b'M'] => (),
        _ => return false,
    }
    let Some(scope) = Scope::new(endpoint) else {
        return false;
    };
    let Some(lease) = scope.acquire(read, &mut set) else {
        return false;
    };
    if super::write_line_to(&mut output, "muted") {
        let _ = input.read(&mut command);
    }
    lease.release(set)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probes_and_unknown_commands_never_change_output() {
        for command in [b"".as_slice(), b"X"] {
            let mut output = Vec::new();
            assert_eq!(
                hold(
                    command,
                    &mut output,
                    &wide("test:initial"),
                    || Some(false),
                    |_| panic!()
                ),
                command.is_empty()
            );
            assert_eq!(output, b"host-mute-v2\n");
        }
    }

    #[test]
    fn eof_restores_only_the_mute_this_process_applied() {
        for initial in [true, false] {
            let mut writes = Vec::new();
            let mut output = Vec::new();
            assert!(hold(
                b"M".as_slice(),
                &mut output,
                &wide("test:initial"),
                || Some(initial),
                |v| {
                    writes.push(v);
                    true
                }
            ));
            assert!(output.ends_with(b"muted\n"));
            assert_eq!(writes, if initial { vec![] } else { vec![true, false] });
        }
    }

    #[test]
    fn failed_ack_still_restores_and_retries_transient_errors() {
        let mut writes = Vec::new();
        let mut output = [0u8; 15];
        assert!(hold(
            b"M".as_slice(),
            &mut output[..],
            &wide("test:ack"),
            || Some(false),
            |v| {
                writes.push(v);
                writes.len() != 2
            }
        ));
        assert_eq!(writes, [true, false, false]);
    }

    fn scope(tag: &str) -> Scope {
        Scope::new(&wide(&format!("test:{}:{tag}", std::process::id()))).unwrap()
    }

    #[test]
    fn first_snapshot_survives_either_release_order() {
        for initial in [true, false] {
            for reverse in [true, false] {
                let a = scope("order");
                let b = scope("order");
                let mut writes = Vec::new();
                let mut set = |v| {
                    writes.push(v);
                    true
                };
                let first = a.acquire(|| Some(initial), &mut set).unwrap();
                let second = b.acquire(|| Some(true), &mut set).unwrap();
                let (early, late) = if reverse {
                    (second, first)
                } else {
                    (first, second)
                };
                assert!(early.release(|_| panic!()));
                assert!(late.release(set));
                assert_eq!(writes, if initial { vec![] } else { vec![true, false] });
            }
        }
    }

    #[test]
    fn collisions_and_inconsistent_state_cannot_write_audio() {
        let a = scope("collision");
        let foreign = unsafe {
            CreateEventExW(
                ptr::null(),
                a.gate.as_ptr(),
                CREATE_EVENT_MANUAL_RESET,
                READ_AND_WAIT,
            )
        };
        assert!(!foreign.is_null());
        let conflict = Handle(foreign);
        assert!(a.acquire(|| Some(false), &mut |_| panic!()).is_none());
        drop(conflict);
        let foreign = unsafe {
            CreateEventExW(
                ptr::null(),
                a.owners.as_ptr(),
                CREATE_EVENT_MANUAL_RESET,
                READ_AND_WAIT,
            )
        };
        assert!(!foreign.is_null());
        let conflict = Handle(foreign);
        assert!(a.acquire(|| Some(true), &mut |_| panic!()).is_none());
        drop(conflict);
        let lease = a.acquire(|| Some(false), &mut |v| v).unwrap();
        assert!(a.acquire(|| Some(false), &mut |_| panic!()).is_none());
        assert!(lease.release(|v| !v));
    }

    #[test]
    fn mismatched_gate_permissions_are_rejected() {
        let a = scope("wrong-acl");
        let access = MUTEX_ACCESS | windows_sys::Win32::System::Threading::SYNCHRONIZATION_DELETE;
        let (_gate, _) = a
            .create(access, |attrs| unsafe {
                CreateMutexExW(attrs, a.gate.as_ptr(), 0, access)
            })
            .unwrap();
        assert!(a.acquire(|| Some(false), &mut |_| panic!()).is_none());
    }

    #[test]
    fn peer_loss_and_unrelated_endpoints_do_not_change_the_snapshot() {
        let a = scope("A");
        let b = scope("B");
        let first = a.acquire(|| Some(false), &mut |v| v).unwrap();
        let peer = a.acquire(|| Some(true), &mut |_| panic!()).unwrap();
        let other = b.acquire(|| Some(true), &mut |_| panic!()).unwrap();
        drop(first);
        let mut writes = Vec::new();
        assert!(peer.release(|v| {
            writes.push(v);
            true
        }));
        assert_eq!(writes, [false]);
        assert!(other.release(|_| panic!()));
    }

    #[test]
    fn abandoned_gate_blocks_restoration() {
        let a = scope("abandoned");
        let lease = a.acquire(|| Some(false), &mut |v| v).unwrap();
        std::thread::spawn(|| {
            let scope = scope("abandoned");
            let (gate, existing) = scope
                .create(MUTEX_ACCESS, |attrs| unsafe {
                    CreateMutexExW(attrs, scope.gate.as_ptr(), 0, MUTEX_ACCESS)
                })
                .unwrap();
            assert!(existing);
            assert_eq!(unsafe { WaitForSingleObject(gate.0, 500) }, WAIT_OBJECT_0);
        })
        .join()
        .unwrap();
        assert!(!lease.release(|_| panic!()));
    }

    #[test]
    fn timeout_never_consumes_another_lease() {
        let a = scope("timeout");
        let lease = a.acquire(|| Some(false), &mut |v| v).unwrap();
        let lock = Lock::wait(&lease.gate).unwrap();
        std::thread::spawn(|| {
            let b = scope("timeout");
            assert!(b.acquire(|| Some(true), &mut |_| panic!()).is_none());
        })
        .join()
        .unwrap();
        drop(lock);
        assert!(lease.release(|v| !v));
    }
}

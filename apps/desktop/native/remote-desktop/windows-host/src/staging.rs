use crate::naming::*;
use crate::security;
use crate::win::*;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
use std::{mem, ptr};
use windows_sys::Win32::{
    Foundation::*, Security::Authorization::*, Security::*, Storage::FileSystem::*,
};

const DIRECTORY_RIGHTS: &str = "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";
const FILE_RIGHTS: &str = "O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;BU)";
const MAX_HELPER_BYTES: u64 = 64 * 1024 * 1024;

struct Descriptor(PSECURITY_DESCRIPTOR);
impl Drop for Descriptor {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}
impl Descriptor {
    fn parse(sddl: &str) -> Staged<Self> {
        let mut raw = ptr::null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide(sddl).as_ptr(),
                1,
                &mut raw,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(Failure::new(Step::StagePrepare, last_error()));
        }
        Ok(Self(raw))
    }
    fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.0,
            bInheritHandle: 0,
        }
    }
    fn apply(&self, path: &Path) -> Staged<()> {
        let mut owner = ptr::null_mut();
        let mut defaulted = 0;
        let mut acl = ptr::null_mut();
        let mut present = 0;
        if unsafe { GetSecurityDescriptorOwner(self.0, &mut owner, &mut defaulted) } == 0
            || unsafe { GetSecurityDescriptorDacl(self.0, &mut present, &mut acl, &mut defaulted) }
                == 0
            || present == 0
        {
            return Err(Failure::new(Step::StagePrepare, last_error()));
        }
        let code = unsafe {
            SetNamedSecurityInfoW(
                wide(&path.to_string_lossy()).as_ptr().cast_mut(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION
                    | DACL_SECURITY_INFORMATION
                    | PROTECTED_DACL_SECURITY_INFORMATION,
                owner,
                ptr::null_mut(),
                acl,
                ptr::null_mut(),
            )
        };
        if code != ERROR_SUCCESS {
            return Err(Failure::new(Step::StagePrepare, code as i32));
        }
        Ok(())
    }
}

fn last_error() -> i32 {
    unsafe { GetLastError() as i32 }
}

fn read_exclusively(path: &Path) -> Staged<Vec<u8>> {
    let handle = Handle::new(unsafe {
        CreateFileW(
            wide(&path.to_string_lossy()).as_ptr(),
            FILE_GENERIC_READ,
            FILE_SHARE_READ,
            ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    })
    .stage(Step::StageRead)?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0 {
        return Err(Failure::new(Step::StageRead, last_error()));
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return refuse(Step::StageRead);
    }
    let mut file = unsafe { std::fs::File::from_raw_handle(handle.0.cast()) };
    mem::forget(handle);
    let length = file.metadata().stage(Step::StageRead)?.len();
    if length == 0 || length > MAX_HELPER_BYTES {
        return refuse(Step::StageRead);
    }
    let mut bytes = Vec::with_capacity(length as usize);
    file.read_to_end(&mut bytes).stage(Step::StageRead)?;
    if bytes.len() as u64 != length {
        return refuse(Step::StageRead);
    }
    Ok(bytes)
}

fn write_protected(path: &Path, bytes: &[u8], rights: &Descriptor) -> Staged<()> {
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(Failure::new(
                Step::StageWrite,
                e.raw_os_error().unwrap_or(0),
            ))
        }
    }
    let attributes = rights.attributes();
    let handle = Handle::new(unsafe {
        CreateFileW(
            wide(&path.to_string_lossy()).as_ptr(),
            FILE_GENERIC_WRITE,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            ptr::null_mut(),
        )
    })
    .stage(Step::StageWrite)?;
    let mut file = unsafe { std::fs::File::from_raw_handle(handle.0.cast()) };
    mem::forget(handle);
    file.write_all(bytes).stage(Step::StageWrite)?;
    file.sync_all().stage(Step::StageWrite)
}

pub fn stage(installation: &Installation) -> Staged<PathBuf> {
    let bundled = std::env::current_exe().stage(Step::StageRead)?;
    stage_from(installation, &bundled)
}

pub fn stage_from(installation: &Installation, bundled: &Path) -> Staged<PathBuf> {
    stage_from_verified(installation, bundled, None, None)
}

pub fn stage_from_verified(
    installation: &Installation,
    bundled: &Path,
    expected_host_hash: Option<&str>,
    expected_input_hash: Option<&str>,
) -> Staged<PathBuf> {
    let host = read_exclusively(bundled)?;
    let input = read_exclusively(&bundled.with_file_name(INPUT_EXE))?;
    if expected_host_hash.is_some_and(|expected| {
        !format!("{:x}", Sha256::digest(&host)).eq_ignore_ascii_case(expected)
    }) || expected_input_hash.is_some_and(|expected| {
        !format!("{:x}", Sha256::digest(&input)).eq_ignore_ascii_case(expected)
    }) {
        return refuse(Step::StageRead);
    }

    let directory_rights = Descriptor::parse(DIRECTORY_RIGHTS)?;
    let attributes = directory_rights.attributes();
    for directory in [
        installation.staged.parent().unwrap_or(&installation.staged),
        &installation.staged,
    ] {
        if unsafe { CreateDirectoryW(wide(&directory.to_string_lossy()).as_ptr(), &attributes) }
            == 0
        {
            let code = unsafe { GetLastError() };
            if code != ERROR_ALREADY_EXISTS {
                return Err(Failure::new(Step::StagePrepare, code as i32));
            }
            directory_rights.apply(directory)?;
        }
    }

    let file_rights = Descriptor::parse(FILE_RIGHTS)?;
    write_protected(&installation.host(), &host, &file_rights)?;
    write_protected(&installation.staged.join(INPUT_EXE), &input, &file_rights)?;
    write_protected(
        &installation.staged.join(INSTALL_RECORD),
        format!(
            "{}{}",
            installation.install.to_string_lossy(),
            if installation.development {
                "\ndevelopment"
            } else {
                ""
            }
        )
        .as_bytes(),
        &file_rights,
    )?;

    drop(security::protected_staging(&installation.staged)?);
    Ok(installation.host())
}

pub fn unstage(installation: &Installation) -> Staged<()> {
    match std::fs::remove_dir_all(&installation.staged) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(Failure::new(
                Step::StageRemove,
                e.raw_os_error().unwrap_or(0),
            ))
        }
    }
    if let Some(root) = installation.staged.parent() {
        let _ = std::fs::remove_dir(root);
    }
    Ok(())
}

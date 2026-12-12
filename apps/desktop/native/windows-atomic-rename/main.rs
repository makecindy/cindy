#![cfg(windows)]

use std::{
    env,
    ffi::{c_void, OsStr, OsString},
    io,
    mem::{align_of, size_of},
    os::windows::ffi::OsStrExt,
    path::{Component, Path, PathBuf, Prefix},
    ptr,
};

type Handle = *mut c_void;

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(
        file_name: *const u16,
        desired_access: u32,
        share_mode: u32,
        security_attributes: *mut c_void,
        creation_disposition: u32,
        flags_and_attributes: u32,
        template_file: Handle,
    ) -> Handle;
    fn SetFileInformationByHandle(
        file: Handle,
        information_class: i32,
        information: *const c_void,
        buffer_size: u32,
    ) -> i32;
    fn CloseHandle(object: Handle) -> i32;
}

const DELETE: u32 = 0x0001_0000;
const FILE_SHARE_READ: u32 = 0x0000_0001;
const FILE_SHARE_WRITE: u32 = 0x0000_0002;
const FILE_SHARE_DELETE: u32 = 0x0000_0004;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_RENAME_INFO_EX: i32 = 22;
const FILE_RENAME_REPLACE_IF_EXISTS: u32 = 0x0000_0001;
const FILE_RENAME_POSIX_SEMANTICS: u32 = 0x0000_0002;

struct OwnedHandle(Handle);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn align_up(value: usize, alignment: usize) -> usize {
    (value + alignment - 1) & !(alignment - 1)
}

fn wide_null(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

fn push_normalized_segments(target: &mut OsString, segments: &[&OsStr]) {
    for (index, segment) in segments.iter().enumerate() {
        if index > 0 {
            target.push("\\");
        }
        target.push(segment);
    }
}

fn to_extended_length_path(path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "paths must be absolute",
        ));
    }

    let mut components = path.components();
    let prefix = match components.next() {
        Some(Component::Prefix(prefix)) => prefix,
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "paths must be absolute",
            ));
        }
    };

    let mut extended = OsString::new();
    match prefix.kind() {
        Prefix::Verbatim(_) | Prefix::DeviceNS(_) => return Ok(path.to_path_buf()),
        Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => {
            extended.push(r"\\?\");
            let drive_root = [drive.to_ascii_uppercase(), b':', b'\\'];
            extended.push(std::str::from_utf8(&drive_root).unwrap());
        }
        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
            extended.push(r"\\?\UNC\");
            extended.push(server);
            extended.push("\\");
            extended.push(share);
            extended.push("\\");
        }
    }

    let mut segments: Vec<&OsStr> = Vec::new();
    for component in components {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::ParentDir => {
                segments.pop();
            }
            Component::Normal(seg) => segments.push(seg),
            Component::Prefix(_) => {}
        }
    }
    push_normalized_segments(&mut extended, &segments);
    Ok(PathBuf::from(extended))
}

fn absolute_same_parent(source: &Path, destination: &Path) -> io::Result<(PathBuf, PathBuf)> {
    let source = to_extended_length_path(source)?;
    let destination = to_extended_length_path(destination)?;
    if source == destination
        || source.parent().is_none()
        || source.parent() != destination.parent()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "source and destination must be distinct siblings",
        ));
    }
    Ok((source, destination))
}

fn atomic_replace(source: &Path, destination: &Path) -> io::Result<()> {
    let (source_extended, destination_extended) = absolute_same_parent(source, destination)?;
    let source_wide = wide_null(&source_extended);
    let handle = unsafe {
        CreateFileW(
            source_wide.as_ptr(),
            DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            ptr::null_mut(),
        )
    };
    if handle as isize == -1 {
        return Err(io::Error::last_os_error());
    }
    let _handle = OwnedHandle(handle);

    let destination_wide: Vec<u16> = destination_extended.as_os_str().encode_wide().collect();
    let root_offset = align_up(size_of::<u32>(), align_of::<Handle>());
    let length_offset = root_offset + size_of::<Handle>();
    let name_offset = length_offset + size_of::<u32>();
    let name_bytes = destination_wide
        .len()
        .checked_mul(size_of::<u16>())
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "destination path is too long")
        })?;
    let buffer_size = name_offset
        .checked_add(name_bytes)
        .and_then(|length| length.checked_add(size_of::<u16>()))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "rename buffer is too large"))?;
    let buffer_size_u32 = u32::try_from(buffer_size)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "rename buffer is too large"))?;
    let name_bytes_u32 = u32::try_from(name_bytes)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "destination path is too long"))?;

    let mut buffer = vec![0u8; buffer_size];
    buffer[..4].copy_from_slice(
        &(FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS).to_ne_bytes(),
    );
    buffer[length_offset..length_offset + 4].copy_from_slice(&name_bytes_u32.to_ne_bytes());
    for (index, code_unit) in destination_wide.iter().enumerate() {
        let offset = name_offset + index * 2;
        buffer[offset..offset + 2].copy_from_slice(&code_unit.to_ne_bytes());
    }

    let succeeded = unsafe {
        SetFileInformationByHandle(
            handle,
            FILE_RENAME_INFO_EX,
            buffer.as_ptr().cast(),
            buffer_size_u32,
        )
    };
    if succeeded == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn main() {
    let mut args = env::args_os().skip(1);
    let source = args.next().map(PathBuf::from);
    let destination = args.next().map(PathBuf::from);
    if source.is_none() || destination.is_none() || args.next().is_some() {
        eprintln!("usage: cindy-windows-atomic-rename <source> <destination>");
        std::process::exit(2);
    }
    if let Err(error) = atomic_replace(&source.unwrap(), &destination.unwrap()) {
        eprintln!("atomic directory entry replacement failed: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn adds_extended_prefix_and_normalizes_drive_paths() {
        assert_eq!(
            to_extended_length_path(Path::new(r"C:\foo\bar\file.txt")).unwrap(),
            PathBuf::from(r"\\?\C:\foo\bar\file.txt")
        );
        assert_eq!(
            to_extended_length_path(Path::new("c:/foo/./baz/../bar/file.txt")).unwrap(),
            PathBuf::from(r"\\?\C:\foo\bar\file.txt")
        );
        assert_eq!(
            to_extended_length_path(Path::new(r"C:\..\..\foo\bar")).unwrap(),
            PathBuf::from(r"\\?\C:\foo\bar")
        );
    }

    #[test]
    fn converts_unc_paths_to_extended_unc_prefix() {
        assert_eq!(
            to_extended_length_path(Path::new(r"\\server\share\dir\file.txt")).unwrap(),
            PathBuf::from(r"\\?\UNC\server\share\dir\file.txt")
        );
        assert_eq!(
            to_extended_length_path(Path::new("//server/share/a/../b/./file.txt")).unwrap(),
            PathBuf::from(r"\\?\UNC\server\share\b\file.txt")
        );
    }

    #[test]
    fn does_not_duplicate_existing_extended_or_device_prefixes() {
        assert_eq!(
            to_extended_length_path(Path::new(r"\\?\C:\foo\bar")).unwrap(),
            PathBuf::from(r"\\?\C:\foo\bar")
        );
        assert_eq!(
            to_extended_length_path(Path::new(r"\\?\UNC\server\share\dir\file.txt")).unwrap(),
            PathBuf::from(r"\\?\UNC\server\share\dir\file.txt")
        );
        assert_eq!(
            to_extended_length_path(Path::new(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\dir")).unwrap(),
            PathBuf::from(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\dir")
        );
        assert_eq!(
            to_extended_length_path(Path::new(r"\\.\C:\foo\bar")).unwrap(),
            PathBuf::from(r"\\.\C:\foo\bar")
        );
    }

    #[test]
    fn rejects_relative_paths_and_non_sibling_pairs() {
        for relative in [r"foo\bar", r".\foo", r"..\foo", r"C:foo\bar", r"\foo\bar"] {
            let err = to_extended_length_path(Path::new(relative)).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
            assert_eq!(err.to_string(), "paths must be absolute");
        }

        let same = absolute_same_parent(
            Path::new(r"C:\dir\sub\..\file"),
            Path::new(r"C:\dir\.\file"),
        )
        .unwrap_err();
        assert_eq!(same.to_string(), "source and destination must be distinct siblings");

        let diff_parent = absolute_same_parent(
            Path::new(r"C:\dir\a\file"),
            Path::new(r"C:\dir\b\file"),
        )
        .unwrap_err();
        assert_eq!(diff_parent.to_string(), "source and destination must be distinct siblings");

        let roots = absolute_same_parent(Path::new(r"C:\"), Path::new(r"D:\")).unwrap_err();
        assert_eq!(roots.to_string(), "source and destination must be distinct siblings");
    }

    #[test]
    fn accepts_mixed_prefixed_and_unprefixed_siblings() {
        let (src, dst) = absolute_same_parent(
            Path::new(r"\\?\C:\dir\a.next"),
            Path::new("c:/dir/sub/../a"),
        )
        .unwrap();
        assert_eq!(src, PathBuf::from(r"\\?\C:\dir\a.next"));
        assert_eq!(dst, PathBuf::from(r"\\?\C:\dir\a"));
    }

    #[test]
    fn replaces_files_beyond_max_path_without_pre_prefixed_arguments() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = env::temp_dir().join(format!("cindy-rs-longpath-{}-{stamp}", std::process::id()));
        let mut deep = root.clone();
        for idx in 0..7 {
            deep = deep.join(format!("seg_{idx:02}_{}", "a".repeat(36)));
        }
        let deep_ext = to_extended_length_path(&deep).unwrap();
        fs::create_dir_all(&deep_ext).unwrap();

        let src_raw = deep.join("replacement.txt");
        let dst_raw = deep.join("active.txt");
        assert!(src_raw.as_os_str().len() > 280);

        let src_ext = to_extended_length_path(&src_raw).unwrap();
        let dst_ext = to_extended_length_path(&dst_raw).unwrap();
        fs::write(&src_ext, b"updated").unwrap();
        fs::write(&dst_ext, b"initial").unwrap();

        let replace_result = atomic_replace(&src_raw, &dst_raw);
        let replaced_bytes = fs::read(&dst_ext);
        let src_still_exists = src_ext.exists();

        let root_ext = to_extended_length_path(&root).unwrap();
        let _ = fs::remove_dir_all(&root_ext);

        replace_result.unwrap();
        assert_eq!(replaced_bytes.unwrap(), b"updated");
        assert!(!src_still_exists);
    }
}

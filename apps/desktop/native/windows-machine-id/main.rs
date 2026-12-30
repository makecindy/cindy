use std::ffi::c_void;
use std::io::{self, Write};

const HKEY_LOCAL_MACHINE: isize = 0x80000002u32 as i32 as isize;
const RRF_RT_REG_SZ: u32 = 0x00000002;
const RRF_SUBKEY_WOW6464KEY: u32 = 0x00010000;

#[link(name = "advapi32")]
extern "system" {
    fn RegGetValueW(
        key: isize,
        subkey: *const u16,
        value: *const u16,
        flags: u32,
        kind: *mut u32,
        data: *mut c_void,
        bytes: *mut u32,
    ) -> i32;
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

fn read_machine_guid() -> Result<String, String> {
    let key = wide(r"SOFTWARE\Microsoft\Cryptography");
    let value = wide("MachineGuid");
    let mut data = [0u16; 128];
    let mut length = (data.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            std::ptr::null_mut(),
            data.as_mut_ptr().cast(),
            &mut length,
        )
    };
    if status != 0 {
        return Err(format!("RegGetValueW: {status}"));
    }
    let value = data.get(..length as usize / 2).and_then(|text| text.strip_suffix(&[0]));
    match value {
        Some(text) if length % 2 == 0 && !text.is_empty() && !text.contains(&0) =>
            String::from_utf16(text).map_err(|_| "Invalid MachineGuid".into()),
        _ => Err("Invalid MachineGuid".into()),
    }
}

fn main() {
    match read_machine_guid().and_then(|guid| {
        io::stdout().lock().write_all(guid.as_bytes()).map_err(|_| "Cannot write identifier".into())
    }) {
        Ok(()) => {}
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}

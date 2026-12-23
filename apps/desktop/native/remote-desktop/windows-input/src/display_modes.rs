use serde_json::{json, Value};
use std::{collections::BTreeMap, mem, ptr};
use windows_sys::Win32::{
    Graphics::Gdi::{
        ChangeDisplaySettingsExW, EnumDisplayDevicesW, EnumDisplaySettingsExW, CDS_TEST,
        DEVMODEW, DISPLAY_DEVICEW, DISPLAY_DEVICE_ATTACHED_TO_DESKTOP, DISP_CHANGE_SUCCESSFUL,
        DM_BITSPERPEL, DM_DISPLAYFIXEDOUTPUT, DM_DISPLAYFLAGS, DM_DISPLAYFREQUENCY,
        DM_DISPLAYORIENTATION, DM_PELSHEIGHT, DM_PELSWIDTH, DM_POSITION, ENUM_CURRENT_SETTINGS,
        ENUM_REGISTRY_SETTINGS,
    },
    UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
};

type Device = [u16; 32];

const MIN_WIDTH: u32 = 320;
const MIN_HEIGHT: u32 = 240;
const MAX_DIMENSION: u32 = 16_384;
const MODE_ID_STRIDE: u64 = 100_000;
const MAX_MODES: usize = 256;
const DISPLAY_DEVICE_MIRRORING_DRIVER_FLAG: u32 = 0x0000_0008;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ModeRead {
    End,
    Unsupported,
    Mode(ModeInfo),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModeInfo {
    pub width: u32,
    pub height: u32,
    pub hz: Option<u32>,
    pub bpp: Option<u32>,
    pub orientation: Option<u32>,
    pub flags: Option<u32>,
    pub fixed_output: Option<u32>,
    pub position: Option<[i32; 2]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RestoreSpec {
    pub width: u32,
    pub height: u32,
    pub hz: Option<u32>,
    pub bpp: Option<u32>,
    pub orientation: Option<u32>,
    pub flags: Option<u32>,
    pub fixed_output: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisplayEntry {
    pub name: String,
    pub device: Device,
    pub current: ModeInfo,
    pub registry: Option<ModeInfo>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DisplaySnapshot {
    displays: Vec<DisplayEntry>,
    unavailable_names: Vec<String>,
    invalid_devices: Vec<Device>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListedMode {
    pub id: String,
    pub width: u32,
    pub height: u32,
    pub current: bool,
    pub native: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RankedCandidate {
    index: usize,
    info: ModeInfo,
}

fn enable_dpi_awareness() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

pub fn encode_mode_id(width: u32, height: u32) -> Option<String> {
    if !(MIN_WIDTH..=MAX_DIMENSION).contains(&width)
        || !(MIN_HEIGHT..=MAX_DIMENSION).contains(&height)
    {
        return None;
    }
    Some((u64::from(width) * MODE_ID_STRIDE + u64::from(height)).to_string())
}

pub fn decode_mode_id(raw: &str) -> Option<(u32, u32)> {
    if raw.is_empty() || raw.len() > 10 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let packed: u64 = raw.parse().ok()?;
    let width = u32::try_from(packed / MODE_ID_STRIDE).ok()?;
    let height = u32::try_from(packed % MODE_ID_STRIDE).ok()?;
    if !(MIN_WIDTH..=MAX_DIMENSION).contains(&width)
        || !(MIN_HEIGHT..=MAX_DIMENSION).contains(&height)
    {
        return None;
    }
    Some((width, height))
}

pub fn valid_device_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() >= 5
        && bytes.len() <= 31
        && name.starts_with(r"\\.\")
        && bytes[4..].iter().all(|b| {
            b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'-' | b'.')
        })
}

fn decode_device_name(device: &Device) -> Option<String> {
    let end = device.iter().position(|&c| c == 0)?;
    if end == 0 {
        return None;
    }
    let name = String::from_utf16(&device[..end]).ok()?;
    valid_device_name(&name).then_some(name)
}

fn decode_devmode(dm: &DEVMODEW) -> Option<ModeInfo> {
    let has = |mask| dm.dmFields & mask == mask;
    if !has(DM_PELSWIDTH | DM_PELSHEIGHT)
        || !(MIN_WIDTH..=MAX_DIMENSION).contains(&dm.dmPelsWidth)
        || !(MIN_HEIGHT..=MAX_DIMENSION).contains(&dm.dmPelsHeight)
    {
        return None;
    }
    let display = unsafe { dm.Anonymous1.Anonymous2 };
    Some(ModeInfo {
        width: dm.dmPelsWidth,
        height: dm.dmPelsHeight,
        hz: (has(DM_DISPLAYFREQUENCY) && dm.dmDisplayFrequency > 1)
            .then_some(dm.dmDisplayFrequency),
        bpp: has(DM_BITSPERPEL).then_some(dm.dmBitsPerPel),
        orientation: has(DM_DISPLAYORIENTATION).then_some(display.dmDisplayOrientation),
        flags: has(DM_DISPLAYFLAGS).then_some(unsafe { dm.Anonymous2.dmDisplayFlags }),
        fixed_output: has(DM_DISPLAYFIXEDOUTPUT).then_some(display.dmDisplayFixedOutput),
        position: has(DM_POSITION).then_some([display.dmPosition.x, display.dmPosition.y]),
    })
}

fn device_at(index: u32) -> Option<DISPLAY_DEVICEW> {
    let mut entry: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
    entry.cb = mem::size_of::<DISPLAY_DEVICEW>() as u32;
    let found = unsafe { EnumDisplayDevicesW(ptr::null(), index, &mut entry, 0) };
    (found != 0).then_some(entry)
}

fn read_raw_devmode(device: &Device, index: u32) -> Option<DEVMODEW> {
    let mut dm: DEVMODEW = unsafe { mem::zeroed() };
    dm.dmSize = mem::size_of::<DEVMODEW>() as u16;
    if unsafe { EnumDisplaySettingsExW(device.as_ptr(), index, &mut dm, 0) } == 0 {
        return None;
    }
    Some(dm)
}

fn read_mode(device: &Device, index: u32) -> Option<ModeInfo> {
    let dm = read_raw_devmode(device, index)?;
    decode_devmode(&dm)
}

fn read_mode_entry(device: &Device, index: u32) -> ModeRead {
    let Some(dm) = read_raw_devmode(device, index) else {
        return ModeRead::End;
    };
    match decode_devmode(&dm) {
        Some(mode) => ModeRead::Mode(mode),
        None => ModeRead::Unsupported,
    }
}

fn snapshot_displays_with_failures(
    device_at_fn: impl Fn(u32) -> Option<DISPLAY_DEVICEW>,
    read_fn: &mut impl FnMut(&Device, u32) -> Option<ModeInfo>,
) -> Result<DisplaySnapshot, &'static str> {
    let mut displays = Vec::new();
    let mut unavailable_names = Vec::new();
    let mut invalid_devices = Vec::new();
    let mut attached_displays = 0;
    for index in 0..128 {
        let Some(entry) = device_at_fn(index) else {
            if attached_displays == 0 {
                return Err("no attached displays");
            }
            if displays.is_empty() {
                return Err("no healthy displays");
            }
            return Ok(DisplaySnapshot { displays, unavailable_names, invalid_devices });
        };
        if entry.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP == 0
            || entry.StateFlags & DISPLAY_DEVICE_MIRRORING_DRIVER_FLAG != 0
        {
            continue;
        }
        attached_displays += 1;
        let device = entry.DeviceName;
        let Some(name) = decode_device_name(&device) else {
            invalid_devices.push(device);
            continue;
        };
        let Some(current) = read_fn(&device, ENUM_CURRENT_SETTINGS) else {
            unavailable_names.push(name);
            continue;
        };
        let registry = read_fn(&device, ENUM_REGISTRY_SETTINGS);
        displays.push(DisplayEntry {
            name,
            device,
            current,
            registry,
        });
    }
    Err("unbounded display list")
}

fn snapshot_displays(
    device_at_fn: impl Fn(u32) -> Option<DISPLAY_DEVICEW>,
    read_fn: &mut impl FnMut(&Device, u32) -> Option<ModeInfo>,
) -> Result<Vec<DisplayEntry>, &'static str> {
    Ok(snapshot_displays_with_failures(device_at_fn, read_fn)?.displays)
}

fn find_display_by_name<'a>(
    snapshot: &'a DisplaySnapshot,
    device_name: &str,
) -> Result<&'a DisplayEntry, &'static str> {
    if snapshot
        .unavailable_names
        .iter()
        .any(|name| name.eq_ignore_ascii_case(device_name))
    {
        return Err("display unavailable");
    }
    let matches: Vec<&DisplayEntry> = snapshot
        .displays
        .iter()
        .filter(|display| display.name.eq_ignore_ascii_case(device_name))
        .collect();
    match matches.as_slice() {
        [display] => Ok(display),
        [] => Err("display not found"),
        _ => Err("ambiguous display name"),
    }
}

fn enumerate_standard_modes(
    device: &Device,
    mut read_fn: impl FnMut(&Device, u32) -> ModeRead,
) -> Result<Vec<ModeInfo>, &'static str> {
    let mut modes = Vec::new();
    for index in 0..4096 {
        match read_fn(device, index) {
            ModeRead::End => {
                if modes.is_empty() {
                    return Err("empty display mode list");
                }
                return Ok(modes);
            }
            ModeRead::Unsupported => continue,
            ModeRead::Mode(mode) => modes.push(mode),
        }
    }
    Err("unbounded display mode list")
}

fn attributes_conflict(a: Option<u32>, b: Option<u32>) -> bool {
    matches!((a, b), (Some(x), Some(y)) if x != y)
}

fn compatible_with_current(current: ModeInfo, candidate: ModeInfo) -> bool {
    if let Some(bpp) = current.bpp {
        if candidate.bpp != Some(bpp) {
            return false;
        }
    }
    if let Some(orientation) = current.orientation {
        let matches = match candidate.orientation {
            Some(cand) => cand == orientation,
            None => orientation == 0,
        };
        if !matches {
            return false;
        }
    }
    if attributes_conflict(current.flags, candidate.flags) {
        return false;
    }
    true
}

fn matches_without_conflict(target: RestoreSpec, candidate: ModeInfo) -> bool {
    candidate.width == target.width
        && candidate.height == target.height
        && !attributes_conflict(target.hz, candidate.hz)
        && !attributes_conflict(target.bpp, candidate.bpp)
        && !attributes_conflict(target.orientation, candidate.orientation)
        && !attributes_conflict(target.flags, candidate.flags)
        && !attributes_conflict(target.fixed_output, candidate.fixed_output)
}

fn restore_score(target: RestoreSpec, candidate: ModeInfo) -> (u8, u8, u8, u8, u8, u32) {
    let eq = |a: Option<u32>, b: Option<u32>| -> u8 {
        match (a, b) {
            (Some(x), Some(y)) if x == y => 2,
            (None, _) | (_, None) => 1,
            _ => 0,
        }
    };
    (
        eq(target.hz, candidate.hz),
        eq(target.bpp, candidate.bpp),
        eq(target.orientation, candidate.orientation),
        eq(target.flags, candidate.flags),
        eq(target.fixed_output, candidate.fixed_output),
        candidate.hz.unwrap_or(0),
    )
}

fn switch_rank(current: ModeInfo, candidate: ModeInfo) -> (u8, u8, u32, u8, u8) {
    let exact_hz = u8::from(matches!((current.hz, candidate.hz), (Some(a), Some(b)) if a == b));
    let within_hz = u8::from(match (current.hz, candidate.hz) {
        (Some(cur), Some(cand)) => cand <= cur,
        _ => false,
    });
    let hz_value = candidate.hz.unwrap_or(0);
    let exact_fixed = u8::from(matches!(
        (current.fixed_output, candidate.fixed_output),
        (Some(a), Some(b)) if a == b
    ));
    let default_fixed = u8::from(candidate.fixed_output == Some(0));
    (exact_hz, within_hz, hz_value, exact_fixed, default_fixed)
}

pub fn restore_spec_of(mode: ModeInfo) -> RestoreSpec {
    RestoreSpec {
        width: mode.width,
        height: mode.height,
        hz: mode.hz,
        bpp: mode.bpp,
        orientation: mode.orientation,
        flags: mode.flags,
        fixed_output: mode.fixed_output,
    }
}

pub fn select_modes(
    current: ModeInfo,
    registry: Option<ModeInfo>,
    standard: &[ModeInfo],
) -> Result<Vec<ListedMode>, &'static str> {
    let current_spec = restore_spec_of(current);
    let current_restorable = standard
        .iter()
        .any(|&candidate| matches_without_conflict(current_spec, candidate));
    if !current_restorable {
        return Err("current mode not restorable from standard modes");
    }

    let mut chosen: BTreeMap<(u32, u32), RankedCandidate> = BTreeMap::new();
    for (index, &candidate) in standard.iter().enumerate() {
        if !compatible_with_current(current, candidate) {
            continue;
        }
        let key = (candidate.width, candidate.height);
        let is_current_size = candidate.width == current.width && candidate.height == current.height;
        if is_current_size && !matches_without_conflict(current_spec, candidate) {
            continue;
        }
        let replace = match chosen.get(&key) {
            None => true,
            Some(prior) => {
                if is_current_size {
                    restore_score(current_spec, candidate) > restore_score(current_spec, prior.info)
                } else {
                    switch_rank(current, candidate) > switch_rank(current, prior.info)
                }
            }
        };
        if replace {
            chosen.insert(key, RankedCandidate { index, info: candidate });
        }
    }

    if chosen.len() < 2 || chosen.len() > MAX_MODES {
        return Err("insufficient or excessive display modes");
    }
    if !chosen.contains_key(&(current.width, current.height)) {
        return Err("current mode missing after filtering");
    }

    let max_area = chosen
        .keys()
        .map(|&(w, h)| u64::from(w) * u64::from(h))
        .max()
        .unwrap_or(0);
    let largest: Vec<(u32, u32)> = chosen
        .keys()
        .copied()
        .filter(|&(w, h)| u64::from(w) * u64::from(h) == max_area)
        .collect();
    let native_size = if largest.len() == 1 {
        Some(largest[0])
    } else if let Some(reg) = registry {
        largest
            .into_iter()
            .find(|&(w, h)| w == reg.width && h == reg.height)
    } else {
        None
    };

    let mut result = Vec::with_capacity(chosen.len());
    for ((width, height), _) in chosen {
        let Some(id) = encode_mode_id(width, height) else {
            return Err("invalid mode id");
        };
        result.push(ListedMode {
            id,
            width,
            height,
            current: width == current.width && height == current.height,
            native: native_size == Some((width, height)),
        });
    }
    Ok(result)
}

pub fn match_display_by_rect<'a>(
    displays: &'a [DisplayEntry],
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Option<&'a DisplayEntry> {
    let exact: Vec<&DisplayEntry> = displays
        .iter()
        .filter(|d| {
            d.current.position == Some([x, y])
                && d.current.width == width
                && d.current.height == height
        })
        .collect();
    if exact.len() == 1 {
        return Some(exact[0]);
    }
    if !exact.is_empty() {
        return None;
    }
    let approx: Vec<&DisplayEntry> = displays
        .iter()
        .filter(|d| {
            let Some([dx, dy]) = d.current.position else {
                return false;
            };
            (i64::from(dx) - i64::from(x)).abs() <= 2
                && (i64::from(dy) - i64::from(y)).abs() <= 2
                && (i64::from(d.current.width) - i64::from(width)).abs() <= 2
                && (i64::from(d.current.height) - i64::from(height)).abs() <= 2
        })
        .collect();
    if approx.len() == 1 {
        Some(approx[0])
    } else {
        None
    }
}

pub fn pick_target_index(
    current: ModeInfo,
    standard: &[ModeInfo],
    width: u32,
    height: u32,
) -> Option<usize> {
    let mut best: Option<RankedCandidate> = None;
    for (index, &candidate) in standard.iter().enumerate() {
        if candidate.width != width || candidate.height != height {
            continue;
        }
        if !compatible_with_current(current, candidate) {
            continue;
        }
        if best.map_or(true, |prior| {
            switch_rank(current, candidate) > switch_rank(current, prior.info)
        }) {
            best = Some(RankedCandidate { index, info: candidate });
        }
    }
    best.map(|entry| entry.index)
}

pub fn pick_restore_index(target: RestoreSpec, standard: &[ModeInfo]) -> Option<usize> {
    let mut best: Option<RankedCandidate> = None;
    for (index, &candidate) in standard.iter().enumerate() {
        if !matches_without_conflict(target, candidate) {
            continue;
        }
        if best.map_or(true, |prior| {
            restore_score(target, candidate) > restore_score(target, prior.info)
        }) {
            best = Some(RankedCandidate { index, info: candidate });
        }
    }
    best.map(|entry| entry.index)
}

fn prepare_apply_devmode(mut dm: DEVMODEW) -> DEVMODEW {
    dm.dmFields &= !DM_POSITION;
    dm
}

fn test_devmode(device: &Device, dm: &DEVMODEW) -> bool {
    let prepared = prepare_apply_devmode(*dm);
    unsafe {
        ChangeDisplaySettingsExW(device.as_ptr(), &prepared, ptr::null_mut(), CDS_TEST, ptr::null())
            == DISP_CHANGE_SUCCESSFUL
    }
}

fn apply_devmode(device: &Device, dm: &DEVMODEW) -> bool {
    let prepared = prepare_apply_devmode(*dm);
    if unsafe {
        ChangeDisplaySettingsExW(device.as_ptr(), &prepared, ptr::null_mut(), CDS_TEST, ptr::null())
    } != DISP_CHANGE_SUCCESSFUL
    {
        return false;
    }
    unsafe {
        ChangeDisplaySettingsExW(device.as_ptr(), &prepared, ptr::null_mut(), 0, ptr::null())
            == DISP_CHANGE_SUCCESSFUL
    }
}

fn enumerate_raw_modes(device: &Device) -> Result<Vec<(DEVMODEW, ModeInfo)>, &'static str> {
    let mut modes = Vec::new();
    for index in 0..4096 {
        let Some(dm) = read_raw_devmode(device, index) else {
            if modes.is_empty() {
                return Err("empty display mode list");
            }
            return Ok(modes);
        };
        if let Some(info) = decode_devmode(&dm) {
            modes.push((dm, info));
        }
    }
    Err("unbounded display mode list")
}

fn format_modes_payload(display: &DisplayEntry, modes: &[ListedMode]) -> Value {
    let restore = restore_spec_of(display.current);
    let list: Vec<Value> = modes
        .iter()
        .map(|mode| {
            let mut item = json!({
                "id": mode.id,
                "width": mode.width,
                "height": mode.height,
                "current": mode.current,
            });
            if mode.native {
                item["native"] = Value::Bool(true);
            }
            item
        })
        .collect();
    json!({
        "device": display.name,
        "restore": {
            "width": restore.width,
            "height": restore.height,
            "hz": restore.hz,
            "bpp": restore.bpp,
            "orientation": restore.orientation,
            "displayFlags": restore.flags,
            "fixedOutput": restore.fixed_output,
        },
        "modes": list,
    })
}

fn parse_optional_u32(raw: &str) -> Option<Option<u32>> {
    if raw == "-" {
        return Some(None);
    }
    if raw.is_empty() || raw.len() > 10 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u32>().ok().map(Some)
}

pub fn check_available() -> bool {
    enable_dpi_awareness();
    let Ok(snapshot) = snapshot_displays_with_failures(device_at, &mut read_mode) else {
        return false;
    };
    for display in &snapshot.displays {
        let Ok(standard) = enumerate_standard_modes(&display.device, read_mode_entry) else {
            continue;
        };
        let Ok(modes) = select_modes(display.current, display.registry, &standard) else {
            continue;
        };
        let Some(current_dm) = read_raw_devmode(&display.device, ENUM_CURRENT_SETTINGS) else {
            continue;
        };
        if !modes.is_empty() && test_devmode(&display.device, &current_dm) {
            return true;
        }
    }
    false
}

pub fn list_modes_for_rect(args: &[String]) -> Result<String, &'static str> {
    if args.len() != 4 {
        return Err("invalid arguments");
    }
    let x = args[0].parse::<i32>().map_err(|_| "invalid x")?;
    let y = args[1].parse::<i32>().map_err(|_| "invalid y")?;
    let width = args[2].parse::<u32>().map_err(|_| "invalid width")?;
    let height = args[3].parse::<u32>().map_err(|_| "invalid height")?;
    if !(MIN_WIDTH..=MAX_DIMENSION).contains(&width)
        || !(MIN_HEIGHT..=MAX_DIMENSION).contains(&height)
    {
        return Err("invalid dimensions");
    }
    enable_dpi_awareness();
    let before = snapshot_displays_with_failures(device_at, &mut read_mode)?;
    let display = match_display_by_rect(&before.displays, x, y, width, height)
        .ok_or("display not found")?;
    let standard = enumerate_standard_modes(&display.device, read_mode_entry)?;
    let after = snapshot_displays_with_failures(device_at, &mut read_mode)?;
    if before != after {
        return Err("display configuration changed");
    }
    let current_dm =
        read_raw_devmode(&display.device, ENUM_CURRENT_SETTINGS).ok_or("missing current mode")?;
    if !test_devmode(&display.device, &current_dm) {
        return Err("current mode failed CDS_TEST");
    }
    let modes = select_modes(display.current, display.registry, &standard)?;
    Ok(format_modes_payload(display, &modes).to_string())
}

pub fn apply_mode_args(args: &[String]) -> Result<(), &'static str> {
    if args.len() != 2 {
        return Err("invalid arguments");
    }
    let device_name = &args[0];
    if !valid_device_name(device_name) {
        return Err("invalid device name");
    }
    let (width, height) = decode_mode_id(&args[1]).ok_or("invalid mode id")?;
    enable_dpi_awareness();
    let snapshot = snapshot_displays_with_failures(device_at, &mut read_mode)?;
    let display = find_display_by_name(&snapshot, device_name)?;
    if display.current.width == width && display.current.height == height {
        return Ok(());
    }
    let raw_modes = enumerate_raw_modes(&display.device)?;
    let infos: Vec<ModeInfo> = raw_modes.iter().map(|(_, info)| *info).collect();
    let target_index =
        pick_target_index(display.current, &infos, width, height).ok_or("mode missing")?;
    let (target_dm, _) = raw_modes[target_index];
    if !apply_devmode(&display.device, &target_dm) {
        return Err("mode change rejected");
    }
    let after = read_mode(&display.device, ENUM_CURRENT_SETTINGS).ok_or("missing updated mode")?;
    if after.width != width || after.height != height {
        return Err("mode change not applied");
    }
    Ok(())
}

pub fn restore_mode_args(args: &[String]) -> Result<(), &'static str> {
    if args.len() != 8 {
        return Err("invalid arguments");
    }
    let device_name = &args[0];
    if !valid_device_name(device_name) {
        return Err("invalid device name");
    }
    let width = args[1].parse::<u32>().map_err(|_| "invalid width")?;
    let height = args[2].parse::<u32>().map_err(|_| "invalid height")?;
    if !(MIN_WIDTH..=MAX_DIMENSION).contains(&width)
        || !(MIN_HEIGHT..=MAX_DIMENSION).contains(&height)
    {
        return Err("invalid dimensions");
    }
    let spec = RestoreSpec {
        width,
        height,
        hz: parse_optional_u32(&args[3]).ok_or("invalid hz")?,
        bpp: parse_optional_u32(&args[4]).ok_or("invalid bpp")?,
        orientation: parse_optional_u32(&args[5]).ok_or("invalid orientation")?,
        flags: parse_optional_u32(&args[6]).ok_or("invalid flags")?,
        fixed_output: parse_optional_u32(&args[7]).ok_or("invalid fixed_output")?,
    };
    enable_dpi_awareness();
    let snapshot = snapshot_displays_with_failures(device_at, &mut read_mode)?;
    let display = find_display_by_name(&snapshot, device_name)?;
    if matches_without_conflict(spec, display.current) {
        return Ok(());
    }
    let raw_modes = enumerate_raw_modes(&display.device)?;
    let infos: Vec<ModeInfo> = raw_modes.iter().map(|(_, info)| *info).collect();
    let target_index = pick_restore_index(spec, &infos).ok_or("restore mode missing")?;
    let (target_dm, _) = raw_modes[target_index];
    if !apply_devmode(&display.device, &target_dm) {
        return Err("restore change rejected");
    }
    let after =
        read_mode(&display.device, ENUM_CURRENT_SETTINGS).ok_or("missing restored mode")?;
    if after.width != width || after.height != height {
        return Err("restore change not applied");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(width: u32, height: u32, hz: u32) -> ModeInfo {
        ModeInfo {
            width,
            height,
            hz: Some(hz),
            bpp: Some(32),
            orientation: Some(0),
            flags: Some(0),
            fixed_output: Some(0),
            position: Some([0, 0]),
        }
    }

    fn device_named(name: &str) -> Device {
        let mut out = [0u16; 32];
        for (slot, unit) in out.iter_mut().zip(name.encode_utf16()) {
            *slot = unit;
        }
        out
    }

    #[test]
    fn encodes_and_decodes_mode_ids_within_protocol_bounds() {
        let id = encode_mode_id(3840, 2160).unwrap();
        assert_eq!(id, "384002160");
        assert!(id.len() <= 10);
        assert_eq!(decode_mode_id(&id), Some((3840, 2160)));
        assert_eq!(decode_mode_id("0"), None);
        assert_eq!(decode_mode_id("31900240"), None);
        assert_eq!(decode_mode_id("12345678901"), None);
        assert_eq!(decode_mode_id("1920x1080"), None);
    }

    #[test]
    fn validates_windows_display_device_names() {
        assert!(valid_device_name(r"\\.\DISPLAY1"));
        assert!(valid_device_name(r"\\.\DISPLAY12"));
        assert!(!valid_device_name("DISPLAY1"));
        assert!(!valid_device_name(r"\\.\"));
        assert!(!valid_device_name(r"\\.\DISPLAY 1"));
    }

    #[test]
    fn deduplicates_filters_incompatible_and_marks_current_and_native() {
        let current = mode(2560, 1440, 144);
        let standard = vec![
            ModeInfo { bpp: Some(16), ..mode(1920, 1080, 144) },
            ModeInfo { orientation: Some(1), ..mode(1080, 1920, 144) },
            mode(1920, 1080, 60),
            mode(1920, 1080, 144),
            mode(2560, 1440, 60),
            mode(2560, 1440, 144),
            mode(3840, 2160, 60),
        ];
        let listed = select_modes(current, Some(mode(3840, 2160, 60)), &standard).unwrap();
        assert_eq!(
            listed,
            vec![
                ListedMode {
                    id: "192001080".into(),
                    width: 1920,
                    height: 1080,
                    current: false,
                    native: false,
                },
                ListedMode {
                    id: "256001440".into(),
                    width: 2560,
                    height: 1440,
                    current: true,
                    native: false,
                },
                ListedMode {
                    id: "384002160".into(),
                    width: 3840,
                    height: 2160,
                    current: false,
                    native: true,
                },
            ]
        );
        assert_eq!(pick_target_index(current, &standard, 1920, 1080), Some(3));
        assert_eq!(pick_restore_index(restore_spec_of(current), &standard), Some(5));
    }

    #[test]
    fn refuses_switching_when_current_mode_is_missing_from_standard_list() {
        let current = mode(2560, 1440, 165);
        let standard = vec![mode(1920, 1080, 60), mode(2560, 1440, 60)];
        assert!(select_modes(current, None, &standard).is_err());
    }

    #[test]
    fn matches_display_with_fractional_dpi_rounding_tolerance_and_rejects_ambiguity() {
        let displays = vec![
            DisplayEntry {
                name: r"\\.\DISPLAY1".into(),
                device: device_named(r"\\.\DISPLAY1"),
                current: mode(2560, 1440, 60),
                registry: None,
            },
            DisplayEntry {
                name: r"\\.\DISPLAY2".into(),
                device: device_named(r"\\.\DISPLAY2"),
                current: ModeInfo { position: Some([2560, 0]), ..mode(1920, 1080, 60) },
                registry: None,
            },
        ];
        assert_eq!(
            match_display_by_rect(&displays, 0, 0, 2561, 1440).map(|d| d.name.as_str()),
            Some(r"\\.\DISPLAY1")
        );
        assert_eq!(
            match_display_by_rect(&displays, 2561, 0, 1920, 1080).map(|d| d.name.as_str()),
            Some(r"\\.\DISPLAY2")
        );
        assert!(match_display_by_rect(&displays, 0, 0, 1280, 720).is_none());
    }

    #[test]
    fn prepare_apply_strips_position_flag() {
        let mut dm: DEVMODEW = unsafe { mem::zeroed() };
        dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_POSITION | DM_DISPLAYFREQUENCY;
        let prepared = prepare_apply_devmode(dm);
        assert_eq!(prepared.dmFields & DM_POSITION, 0);
        assert_ne!(prepared.dmFields & DM_PELSWIDTH, 0);
        assert_ne!(prepared.dmFields & DM_DISPLAYFREQUENCY, 0);
    }

    #[test]
    fn enumerate_standard_modes_skips_unsupported_entries_without_truncating() {
        let dev = device_named(r"\\.\DISPLAY1");
        let entries = [
            ModeRead::Unsupported,
            ModeRead::Mode(mode(1920, 1080, 60)),
            ModeRead::Unsupported,
            ModeRead::Mode(mode(3840, 2160, 60)),
        ];
        let modes = enumerate_standard_modes(&dev, |_, idx| {
            entries.get(idx as usize).copied().unwrap_or(ModeRead::End)
        })
        .unwrap();
        assert_eq!(modes.len(), 2);
        assert_eq!(modes[0].width, 1920);
        assert_eq!(modes[1].width, 3840);
    }

    #[test]
    fn snapshot_displays_skips_mirroring_driver_entries() {
        let mut mirror: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
        mirror.StateFlags =
            DISPLAY_DEVICE_ATTACHED_TO_DESKTOP | DISPLAY_DEVICE_MIRRORING_DRIVER_FLAG;
        mirror.DeviceName = device_named(r"\\.\DISPLAYV1");

        let mut physical: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
        physical.StateFlags = DISPLAY_DEVICE_ATTACHED_TO_DESKTOP;
        physical.DeviceName = device_named(r"\\.\DISPLAY1");

        let mut reader = |_: &Device, idx: u32| {
            (idx == ENUM_CURRENT_SETTINGS).then_some(mode(2560, 1440, 60))
        };
        let list = snapshot_displays(
            |idx| match idx {
                0 => Some(mirror),
                1 => Some(physical),
                _ => None,
            },
            &mut reader,
        )
        .unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, r"\\.\DISPLAY1");
    }

    #[test]
    fn snapshot_displays_keeps_healthy_entries_when_other_attached_entries_fail() {
        let mut invalid_name: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
        invalid_name.StateFlags = DISPLAY_DEVICE_ATTACHED_TO_DESKTOP;
        invalid_name.DeviceName = device_named("BROKEN");

        let mut missing_current: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
        missing_current.StateFlags = DISPLAY_DEVICE_ATTACHED_TO_DESKTOP;
        missing_current.DeviceName = device_named(r"\\.\DISPLAY2");

        let mut healthy: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
        healthy.StateFlags = DISPLAY_DEVICE_ATTACHED_TO_DESKTOP;
        healthy.DeviceName = device_named(r"\\.\DISPLAY1");

        let entries = [invalid_name, missing_current, healthy];
        let missing_device = missing_current.DeviceName;
        let mut reader = |device: &Device, index: u32| {
            if index == ENUM_CURRENT_SETTINGS && *device != missing_device {
                Some(mode(1920, 1080, 60))
            } else {
                None
            }
        };
        let snapshot = snapshot_displays_with_failures(
            |index| entries.get(index as usize).copied(),
            &mut reader,
        )
        .unwrap();

        assert_eq!(snapshot.displays.len(), 1);
        assert_eq!(snapshot.displays[0].name, r"\\.\DISPLAY1");
        assert_eq!(snapshot.unavailable_names, vec![r"\\.\DISPLAY2"]);
        assert_eq!(snapshot.invalid_devices, vec![invalid_name.DeviceName]);
    }

    #[test]
    fn snapshot_displays_detects_invalid_device_identity_changes() {
        let healthy = DisplayEntry {
            name: r"\\.\DISPLAY1".into(),
            device: device_named(r"\\.\DISPLAY1"),
            current: mode(1920, 1080, 60),
            registry: None,
        };
        let before = DisplaySnapshot {
            displays: vec![healthy.clone()],
            unavailable_names: Vec::new(),
            invalid_devices: vec![device_named("BROKEN-A")],
        };
        let after = DisplaySnapshot {
            displays: vec![healthy],
            unavailable_names: Vec::new(),
            invalid_devices: vec![device_named("BROKEN-B")],
        };

        assert_ne!(before, after);
    }

    #[test]
    fn snapshot_displays_rejects_when_all_attached_entries_fail() {
        let mut invalid_name: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
        invalid_name.StateFlags = DISPLAY_DEVICE_ATTACHED_TO_DESKTOP;
        invalid_name.DeviceName = device_named("BROKEN");

        let mut reader = |_: &Device, _: u32| None;
        let result = snapshot_displays_with_failures(
            |index| (index == 0).then_some(invalid_name),
            &mut reader,
        );

        assert_eq!(result, Err("no healthy displays"));
    }

    #[test]
    fn find_display_by_name_rejects_unavailable_and_ambiguous_targets() {
        let entry = |name: &str| DisplayEntry {
            name: name.into(),
            device: device_named(name),
            current: mode(1920, 1080, 60),
            registry: None,
        };
        let unavailable = DisplaySnapshot {
            displays: vec![entry(r"\\.\DISPLAY1")],
            unavailable_names: vec![r"\\.\DISPLAY1".into()],
            invalid_devices: Vec::new(),
        };
        assert_eq!(
            find_display_by_name(&unavailable, r"\\.\display1"),
            Err("display unavailable")
        );

        let ambiguous = DisplaySnapshot {
            displays: vec![entry(r"\\.\DISPLAY1"), entry(r"\\.\DISPLAY1")],
            unavailable_names: Vec::new(),
            invalid_devices: Vec::new(),
        };
        assert_eq!(
            find_display_by_name(&ambiguous, r"\\.\DISPLAY1"),
            Err("ambiguous display name")
        );
    }

    #[test]
    fn compatible_with_current_allows_unspecified_orientation_for_landscape_only() {
        let landscape = mode(2560, 1440, 60);
        let portrait = ModeInfo { orientation: Some(1), ..mode(1440, 2560, 60) };
        let unspecified = ModeInfo { orientation: None, ..mode(1920, 1080, 60) };
        assert!(compatible_with_current(landscape, unspecified));
        assert!(!compatible_with_current(portrait, unspecified));
    }
}

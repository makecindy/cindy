use serde_json::{json, Value};
use std::{mem, ptr};
use windows_sys::Win32::Graphics::Gdi::{
    EnumDisplayDevicesW, EnumDisplaySettingsExW, DEVMODEW, DISPLAY_DEVICEW,
    DISPLAY_DEVICE_ATTACHED_TO_DESKTOP, DM_BITSPERPEL, DM_DISPLAYFIXEDOUTPUT, DM_DISPLAYFLAGS,
    DM_DISPLAYFREQUENCY, DM_DISPLAYORIENTATION, DM_PELSHEIGHT, DM_PELSWIDTH, DM_POSITION,
    EDS_RAWMODE, ENUM_CURRENT_SETTINGS, ENUM_REGISTRY_SETTINGS,
};

type Result<T> = std::result::Result<T, &'static str>;
type Device = [u16; 32];

#[derive(Clone, Copy, PartialEq, Eq)]
struct Mode {
    size: [u32; 2],
    hz: Option<u32>,
    bpp: Option<u32>,
    orientation: Option<u32>,
    flags: Option<u32>,
    fixed_output: Option<u32>,
    position: Option<[i32; 2]>,
}

fn decode(dm: &DEVMODEW) -> Result<Mode> {
    let has = |mask| dm.dmFields & mask == mask;
    if !has(DM_PELSWIDTH | DM_PELSHEIGHT) || dm.dmPelsWidth == 0 || dm.dmPelsHeight == 0 {
        return Err("Missing display dimensions");
    }
    let display = unsafe { dm.Anonymous1.Anonymous2 };
    Ok(Mode {
        size: [dm.dmPelsWidth, dm.dmPelsHeight],
        hz: (has(DM_DISPLAYFREQUENCY) && dm.dmDisplayFrequency > 1)
            .then_some(dm.dmDisplayFrequency),
        bpp: has(DM_BITSPERPEL).then_some(dm.dmBitsPerPel),
        orientation: has(DM_DISPLAYORIENTATION).then_some(display.dmDisplayOrientation),
        flags: has(DM_DISPLAYFLAGS).then_some(unsafe { dm.Anonymous2.dmDisplayFlags }),
        fixed_output: has(DM_DISPLAYFIXEDOUTPUT).then_some(display.dmDisplayFixedOutput),
        position: has(DM_POSITION).then_some([display.dmPosition.x, display.dmPosition.y]),
    })
}

impl Mode {
    fn summary(self) -> Value {
        json!({
            "size": self.size, "hz": self.hz, "bpp": self.bpp,
            "orientation": self.orientation, "displayFlags": self.flags,
            "fixedOutput": self.fixed_output,
        })
    }

    fn attributes(self) -> [Option<u32>; 5] {
        [
            self.hz,
            self.bpp,
            self.orientation,
            self.flags,
            self.fixed_output,
        ]
    }
}

fn scan(current: Mode, mut read: impl FnMut(u32) -> Result<Option<Mode>>) -> Result<Value> {
    let mut same_size = 0;
    let mut complete = 0;
    let mut incomplete = 0;
    for index in 0..4096 {
        let Some(candidate) = read(index)? else {
            if index == 0 {
                return Err("Empty or unreadable display mode list");
            }
            return Ok(json!({
                "count": index, "sameSize": same_size,
                "allAttributesMatch": complete, "missingAttributesWithoutConflict": incomplete,
            }));
        };
        if candidate.size != current.size {
            continue;
        }
        same_size += 1;
        let mut pairs = current.attributes().into_iter().zip(candidate.attributes());
        if pairs
            .clone()
            .any(|(a, b)| matches!((a, b), (Some(x), Some(y)) if x != y))
        {
            continue;
        }
        if pairs.all(|(a, b)| a.is_some() && b.is_some()) {
            complete += 1;
        } else {
            incomplete += 1;
        }
    }
    Err("Display mode enumeration did not terminate")
}

fn read_mode(device: &Device, index: u32, flags: u32) -> Result<Option<Mode>> {
    let mut dm: DEVMODEW = unsafe { mem::zeroed() };
    dm.dmSize = mem::size_of::<DEVMODEW>() as u16;
    if unsafe { EnumDisplaySettingsExW(device.as_ptr(), index, &mut dm, flags) } == 0 {
        return Ok(None);
    }
    decode(&dm).map(Some)
}

#[derive(PartialEq, Eq)]
struct Display {
    device: Device,
    current: Mode,
    registry: Option<Mode>,
}

fn device_at(index: u32) -> Option<DISPLAY_DEVICEW> {
    let mut entry: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
    entry.cb = mem::size_of::<DISPLAY_DEVICEW>() as u32;
    let found = unsafe { EnumDisplayDevicesW(ptr::null(), index, &mut entry, 0) };
    (found != 0).then_some(entry)
}

fn snapshot(
    device_at: impl Fn(u32) -> Option<DISPLAY_DEVICEW>,
    read: &mut impl FnMut(&Device, u32, u32) -> Result<Option<Mode>>,
) -> Result<Vec<Display>> {
    let mut displays = Vec::new();
    for index in 0..128 {
        let Some(entry) = device_at(index) else {
            if index == 0 {
                return Err("Display device enumeration returned no entries");
            }
            if displays.is_empty() {
                return Err("All enumerated devices lack the attached-to-desktop flag");
            }
            return Ok(displays);
        };
        if entry.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP == 0 {
            continue;
        }
        let device = entry.DeviceName;
        if device[0] == 0 || !device.contains(&0) {
            return Err("Invalid display device name");
        }
        let current = read(&device, ENUM_CURRENT_SETTINGS, 0)?.ok_or("Missing current mode")?;
        let registry = read(&device, ENUM_REGISTRY_SETTINGS, 0)?;
        displays.push(Display {
            device,
            current,
            registry,
        });
    }
    Err("Display device enumeration did not terminate")
}

fn inspect(
    device_at: impl Fn(u32) -> Option<DISPLAY_DEVICEW>,
    mut read: impl FnMut(&Device, u32, u32) -> Result<Option<Mode>>,
) -> Result<Value> {
    let before = snapshot(&device_at, &mut read)?;
    let mut displays = Vec::new();
    for display in &before {
        let mut list = |flags| scan(display.current, |index| read(&display.device, index, flags));
        let standard = list(0)?;
        let raw = list(EDS_RAWMODE)?;
        displays.push(json!({
            "current": display.current.summary(),
            "registry": display.registry.map(Mode::summary),
            "standard": standard, "raw": raw,
        }));
    }
    if before != snapshot(&device_at, &mut read)? {
        return Err("Display configuration changed during enumeration");
    }
    Ok(json!({ "restoreVerified": false, "displays": displays }))
}

fn main() -> Result<()> {
    let report = inspect(device_at, read_mode)?;
    println!("{report:#}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(fields: u32) -> Mode {
        let mut dm: DEVMODEW = unsafe { mem::zeroed() };
        dm.dmFields = fields;
        dm.dmPelsWidth = 3840;
        dm.dmPelsHeight = 2160;
        dm.dmBitsPerPel = 32;
        dm.dmDisplayFrequency = 60;
        decode(&dm).unwrap()
    }

    #[test]
    fn native_structure_sizes_match_windows() {
        assert_eq!(mem::size_of::<DISPLAY_DEVICEW>(), 840);
        assert_eq!(mem::size_of::<DEVMODEW>(), 220);
        assert_eq!(mem::offset_of!(DISPLAY_DEVICEW, StateFlags), 324);
        assert_eq!(mem::offset_of!(DEVMODEW, dmFields), 72);
    }

    #[test]
    fn raw_zero_without_fixed_output_flag_is_unknown() {
        let current = sample(0x207c00a0);
        let raw = sample(0x7c0080);
        assert_eq!(current.fixed_output, Some(0));
        assert_eq!(raw.fixed_output, None);
        assert_eq!(current.position, Some([0, 0]));
        assert_eq!(raw.position, None);
    }

    fn attached(index: u32) -> DISPLAY_DEVICEW {
        let mut entry: DISPLAY_DEVICEW = unsafe { mem::zeroed() };
        entry.DeviceName[0] = (index + 1) as u16;
        entry.StateFlags = DISPLAY_DEVICE_ATTACHED_TO_DESKTOP;
        entry
    }

    #[test]
    fn detached_devices_do_not_trigger_mode_reads() {
        let result = inspect(
            |i| (i == 0).then(|| unsafe { mem::zeroed() }),
            |_, _, _| panic!("detached device"),
        );
        assert_eq!(
            result.unwrap_err(),
            "All enumerated devices lack the attached-to-desktop flag"
        );
    }

    #[test]
    fn raw_only_size_never_proves_restore() {
        let current = sample(0x207c00a0);
        let fallback = Mode {
            size: [1024, 768],
            ..current
        };
        let report = inspect(
            |i| (i == 0).then(|| attached(i)),
            |device, index, flags| {
                assert_eq!(device[0], 1);
                Ok(match (index, flags) {
                    (ENUM_CURRENT_SETTINGS, 0) => Some(current),
                    (ENUM_REGISTRY_SETTINGS | 0, 0) => Some(fallback),
                    (0, EDS_RAWMODE) => Some(sample(0x7c0080)),
                    (1, _) => None,
                    _ => panic!("unexpected query"),
                })
            },
        )
        .unwrap();
        let row = &report["displays"][0];
        assert_eq!(row["registry"]["size"], json!([1024, 768]));
        assert_eq!(row["standard"]["sameSize"], 0);
        assert_eq!(row["raw"]["sameSize"], 1);
        assert_eq!(row["raw"]["allAttributesMatch"], 0);
        assert_eq!(row["raw"]["missingAttributesWithoutConflict"], 1);
        assert_eq!(report["restoreVerified"], false);
    }

    #[test]
    fn missing_registry_does_not_fall_back_to_current_or_imply_restore() {
        let report = inspect(
            |i| (i == 0).then(|| attached(i)),
            |_, index, _| {
                Ok(matches!(index, ENUM_CURRENT_SETTINGS | 0).then(|| sample(0x207c00a0)))
            },
        )
        .unwrap();
        let row = &report["displays"][0];
        assert_eq!(row.get("registry"), Some(&Value::Null));
        assert_eq!(row["standard"]["allAttributesMatch"], 1);
        assert_eq!(report["restoreVerified"], false);
    }

    #[test]
    fn separates_wrong_refresh_from_missing_attributes_and_match() {
        let current = sample(0x207c00a0);
        let mut modes = [
            Mode {
                hz: Some(30),
                fixed_output: None,
                ..current
            },
            Mode {
                orientation: None,
                ..current
            },
            Mode {
                position: None,
                ..current
            },
        ]
        .into_iter();
        let list = scan(current, |_| Ok(modes.next())).unwrap();
        assert_eq!(list["sameSize"], 3);
        assert_eq!(list["allAttributesMatch"], 1);
        assert_eq!(list["missingAttributesWithoutConflict"], 1);
    }

    #[test]
    fn rejects_changes_to_an_earlier_display() {
        let mut seen_second = false;
        let result = inspect(
            |i| (i < 2).then(|| attached(i)),
            |device, index, _| {
                let mut mode = sample(0x207c00a0);
                if device[0] == 2 {
                    seen_second = true;
                } else if seen_second && index == ENUM_CURRENT_SETTINGS {
                    mode.position = Some([-3840, 0]);
                }
                Ok((index == 0 || index == ENUM_CURRENT_SETTINGS).then_some(mode))
            },
        );
        assert_eq!(
            result.unwrap_err(),
            "Display configuration changed during enumeration"
        );
    }

    #[test]
    fn default_refresh_is_not_a_measured_frequency() {
        let mut dm: DEVMODEW = unsafe { mem::zeroed() };
        dm.dmFields = DM_DISPLAYFREQUENCY | DM_PELSWIDTH | DM_PELSHEIGHT;
        dm.dmPelsWidth = 3840;
        dm.dmPelsHeight = 2160;
        for hz in [0, 1] {
            dm.dmDisplayFrequency = hz;
            assert_eq!(decode(&dm).unwrap().hz, None);
        }
    }

    #[test]
    fn rejects_invalid_dimensions_empty_or_unbounded_lists() {
        let mut invalid: DEVMODEW = unsafe { mem::zeroed() };
        invalid.dmPelsWidth = 3840;
        invalid.dmPelsHeight = 2160;
        assert!(decode(&invalid).is_err());
        let current = sample(0x207c00a0);
        assert!(scan(current, |_| Ok(None)).is_err());
        assert!(scan(current, |_| Ok(Some(current))).is_err());
    }
}

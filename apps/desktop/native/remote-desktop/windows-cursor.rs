use std::{mem, ptr};
use windows_sys::Win32::{Graphics::Gdi::*, UI::WindowsAndMessaging::*};

struct Icon(ICONINFO);

impl Drop for Icon {
    fn drop(&mut self) {
        unsafe {
            if !self.0.hbmMask.is_null() {
                DeleteObject(self.0.hbmMask);
            }
            if !self.0.hbmColor.is_null() {
                DeleteObject(self.0.hbmColor);
            }
        }
    }
}

pub struct Geometry {
    pub width: i32,
    pub height: i32,
    pub hot_x: u32,
    pub hot_y: u32,
}

pub unsafe fn geometry(handle: HCURSOR) -> Option<Geometry> {
    let mut icon = Icon(mem::zeroed());
    if handle.is_null() || GetIconInfo(handle, &mut icon.0) == 0 {
        return None;
    }
    let monochrome = icon.0.hbmColor.is_null();
    let bitmap = if monochrome {
        icon.0.hbmMask
    } else {
        icon.0.hbmColor
    };
    let mut info: BITMAP = mem::zeroed();
    if GetObjectW(
        bitmap,
        mem::size_of::<BITMAP>() as i32,
        (&mut info as *mut BITMAP).cast(),
    ) == 0
    {
        return None;
    }
    let width = info.bmWidth;
    let height = if monochrome {
        info.bmHeight / 2
    } else {
        info.bmHeight
    };
    if width <= 0
        || height <= 0
        || icon.0.xHotspot >= width as u32
        || icon.0.yHotspot >= height as u32
    {
        return None;
    }
    Some(Geometry {
        width,
        height,
        hot_x: icon.0.xHotspot,
        hot_y: icon.0.yHotspot,
    })
}

fn relative_position(cursor: &CURSORINFO, [x, y, width, height]: [i32; 4]) -> Option<(i32, i32)> {
    if cursor.flags != CURSOR_SHOWING {
        return None;
    }
    let dx = cursor.ptScreenPos.x.checked_sub(x)?;
    let dy = cursor.ptScreenPos.y.checked_sub(y)?;
    ((0..width).contains(&dx) && (0..height).contains(&dy)).then_some((dx, dy))
}

fn axis(position: i32, source: i32, target: i32, size: i32, hotspot: u32) -> (i32, i32) {
    let pixel = i64::from(position) * i64::from(target) / i64::from(source);
    let scaled = (f64::from(size) * f64::from(target) / f64::from(source))
        .round()
        .max(1.0) as i32;
    let offset = i64::from(hotspot) * i64::from(scaled) / i64::from(size);
    ((pixel - offset) as i32, scaled)
}

pub unsafe fn draw(target: HDC, cursor: &CURSORINFO, rect: [i32; 4], size: (i32, i32)) {
    let Some((dx, dy)) = relative_position(cursor, rect) else {
        return;
    };
    let Some(icon) = geometry(cursor.hCursor) else {
        return;
    };
    let (left, width) = axis(dx, rect[2], size.0, icon.width, icon.hot_x);
    let (top, height) = axis(dy, rect[3], size.1, icon.height, icon.hot_y);
    DrawIconEx(
        target,
        left,
        top,
        cursor.hCursor,
        width,
        height,
        0,
        ptr::null_mut(),
        DI_NORMAL,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_visible_hotspots_inside_the_monitor_are_drawn() {
        let rect = [-1920, -100, 1920, 1080];
        let mut cursor: CURSORINFO = unsafe { mem::zeroed() };
        cursor.flags = CURSOR_SHOWING;
        for (x, y, expected) in [
            (-1920, -100, Some((0, 0))),
            (-1, 979, Some((1919, 1079))),
            (-1921, 0, None),
            (0, 0, None),
            (-1, -101, None),
            (-1, 980, None),
            (i32::MAX, 0, None),
        ] {
            cursor.ptScreenPos.x = x;
            cursor.ptScreenPos.y = y;
            assert_eq!(relative_position(&cursor, rect), expected);
        }
        cursor.ptScreenPos.x = -1;
        for flags in [0, CURSOR_SUPPRESSED] {
            cursor.flags = flags;
            assert_eq!(relative_position(&cursor, rect), None);
        }
    }

    #[test]
    fn hotspot_scales_with_the_actual_image_even_on_rounded_frame_edges() {
        assert_eq!(axis(320, 640, 640, 64, 31), (289, 64));
        assert_eq!(axis(1280, 2560, 1280, 64, 31), (625, 32));
        assert_eq!(axis(0, 1080, 540, 48, 22), (-11, 24));
        assert_eq!(axis(766, 767, 766, 32, 31), (734, 32));
        assert_eq!(axis(16383, 16384, 64, 16, 15), (63, 1));
    }
}

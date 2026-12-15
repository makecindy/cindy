use crate::win::*;
use base64::Engine;
use std::{mem, ptr};
use windows_sys::Win32::{
    Foundation::*,
    Graphics::Gdi::*,
    UI::{HiDpi::*, WindowsAndMessaging::*},
};
#[path = "../../windows-input/src/desktop.rs"]
mod desktop;
const OVERLAY_JPEG_LIMIT: usize = 1_000_000;
const LEGACY_JPEG_LIMIT: usize = 180_000;
const OVERLAY_MAX_EDGE: i32 = 4096;
const LEGACY_MAX_EDGE: i32 = 1280;
const OVERLAY_FALLBACK_EDGE: i32 = 1280;
const MONITOR_RECT_TOLERANCE: i32 = 8;

fn resolve_monitor_rect(requested: [i32; 4], monitor: RECT) -> Option<[i32; 4]> {
    let width = monitor.right.checked_sub(monitor.left)?;
    let height = monitor.bottom.checked_sub(monitor.top)?;
    if !(1..=16384).contains(&width) || !(1..=16384).contains(&height) {
        return None;
    }
    let [req_x, req_y, req_w, req_h] = requested;
    let req_right = req_x.checked_add(req_w)?;
    let req_bottom = req_y.checked_add(req_h)?;
    if (monitor.left - req_x).abs() > MONITOR_RECT_TOLERANCE
        || (monitor.top - req_y).abs() > MONITOR_RECT_TOLERANCE
        || (monitor.right - req_right).abs() > MONITOR_RECT_TOLERANCE
        || (monitor.bottom - req_bottom).abs() > MONITOR_RECT_TOLERANCE
    {
        return None;
    }
    Some([monitor.left, monitor.top, width, height])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct OverlayBudget {
    quality: u8,
    max_edge: i32,
}

impl OverlayBudget {
    fn new(quality: u8) -> Self {
        Self {
            quality,
            max_edge: OVERLAY_MAX_EDGE,
        }
    }

    fn keep_quality(&mut self, quality: u8) {
        self.quality = quality;
    }

    fn keep_fallback_edge(&mut self) {
        self.max_edge = OVERLAY_FALLBACK_EDGE;
        self.quality = 10;
    }
}

fn overlay_qualities(quality: u8) -> Vec<u8> {
    let mut qualities = Vec::new();
    for candidate in [quality, 45, 25, 10] {
        if candidate <= quality && !qualities.contains(&candidate) {
            qualities.push(candidate);
        }
    }
    qualities
}

fn scale_size(width: i32, height: i32, max_edge: i32) -> (i32, i32) {
    let scale = (max_edge as f64 / width.max(height) as f64).min(1.0);
    (
        (width as f64 * scale).round().max(1.0) as i32,
        (height as f64 * scale).round().max(1.0) as i32,
    )
}

fn resize_bgra(
    data: &[u8],
    width: usize,
    height: usize,
    next_width: usize,
    next_height: usize,
    resized: &mut Vec<u8>,
    columns: &mut Vec<usize>,
) {
    columns.clear();
    columns.extend((0..next_width).map(|x| (x * width / next_width) * 4));
    resized.resize(next_width * next_height * 4, 0);
    for (y, row) in resized.chunks_exact_mut(next_width * 4).enumerate() {
        let offset = (y * height / next_height) * width * 4;
        let source = &data[offset..offset + width * 4];
        for (dest, &column) in row.chunks_exact_mut(4).zip(columns.iter()) {
            dest.copy_from_slice(&source[column..column + 4]);
        }
    }
}

#[derive(Default)]
struct FrameEncoder {
    key: Option<(i32, i32, bool, OverlayBudget)>,
    previous: Vec<u8>,
    resized: Vec<u8>,
    columns: Vec<usize>,
    jpeg: Vec<u8>,
    line: Vec<u8>,
    jpeg_end: usize,
}

struct CaptureSurface {
    target: HDC,
    dib: HBITMAP,
    old: HGDIOBJ,
    pixels: ptr::NonNull<u8>,
    size: (i32, i32),
}

impl CaptureSurface {
    unsafe fn new(source: HDC, width: i32, height: i32) -> Result<Self> {
        let target = CreateCompatibleDC(source);
        if target.is_null() {
            return Err(error());
        }
        let mut info: BITMAPINFO = mem::zeroed();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..mem::zeroed()
        };
        let mut bits = ptr::null_mut();
        let dib = CreateDIBSection(source, &info, DIB_RGB_COLORS, &mut bits, ptr::null_mut(), 0);
        let pixels = ptr::NonNull::new(bits.cast::<u8>());
        if let Some(pixels) = pixels.filter(|_| !dib.is_null()) {
            let old = SelectObject(target, dib);
            if !old.is_null() && old as isize != -1 {
                SetStretchBltMode(target, HALFTONE);
                return Ok(Self {
                    target,
                    dib,
                    old,
                    pixels,
                    size: (width, height),
                });
            }
        }
        let failure = error();
        if !dib.is_null() {
            DeleteObject(dib);
        }
        DeleteDC(target);
        Err(failure)
    }
}

impl Drop for CaptureSurface {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.target, self.old);
            DeleteObject(self.dib);
            DeleteDC(self.target);
        }
    }
}

pub struct Capture {
    desktop: desktop::InputDesktop,
    rect: [i32; 4],
    overlay: bool,
    budget: OverlayBudget,
    encoder: FrameEncoder,
    cursor: crate::cursor::CursorCache,
    cursor_png: bool,
    monitor: HMONITOR,
    surface: Option<CaptureSurface>,
}
impl Capture {
    pub fn new(init: &serde_json::Value) -> Result<Self> {
        let rect = init["rect"]
            .as_array()
            .filter(|r| r.len() == 4)
            .ok_or_else(error)?;
        let mut values = [0; 4];
        for (i, v) in rect.iter().enumerate() {
            values[i] = v
                .as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .ok_or_else(error)?;
        }
        if !(1..=16384).contains(&values[2])
            || !(1..=16384).contains(&values[3])
            || values[0].unsigned_abs() > 65536
            || values[1].unsigned_abs() > 65536
        {
            return denied();
        }
        unsafe {
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
        Ok(Self {
            desktop: desktop::InputDesktop::new(),
            rect: values,
            overlay: init["cursorOverlay"] == true,
            encoder: FrameEncoder::default(),
            cursor: crate::cursor::CursorCache::default(),
            cursor_png: init["cursorPng"] == true,
            monitor: ptr::null_mut(),
            surface: None,
            budget: OverlayBudget::new(match init["bitrate"].as_u64() {
                Some(20_000_000) => 95,
                Some(8_000_000) => 80,
                _ => 65,
            }),
        })
    }
    pub fn frame(&mut self) -> Result<&[u8]> {
        if let Err(err) = self.capture_current() {
            self.clear_cache();
            return Err(err);
        }
        Ok(&self.encoder.line)
    }
    fn clear_cache(&mut self) {
        self.surface = None;
        self.encoder = FrameEncoder::default();
        self.cursor = crate::cursor::CursorCache::default();
    }

    fn capture_current(&mut self) -> Result<()> {
        if self
            .desktop
            .bind()
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::PermissionDenied))?
        {
            self.clear_cache();
        }
        let [req_x, req_y, req_w, req_h] = self.rect;
        let requested = RECT {
            left: req_x,
            top: req_y,
            right: req_x.saturating_add(req_w),
            bottom: req_y.saturating_add(req_h),
        };
        unsafe {
            let monitor = MonitorFromRect(&requested, MONITOR_DEFAULTTONULL);
            let mut info: MONITORINFO = mem::zeroed();
            info.cbSize = mem::size_of::<MONITORINFO>() as u32;
            let Some([x, y, width, height]) = (!monitor.is_null()
                && GetMonitorInfoW(monitor, &mut info) != 0)
                .then(|| resolve_monitor_rect(self.rect, info.rcMonitor))
                .flatten()
            else {
                return denied();
            };
            if self.monitor != monitor {
                self.clear_cache();
                self.monitor = monitor;
            }
            let (w, h) = scale_size(
                width,
                height,
                if self.overlay {
                    self.budget.max_edge
                } else {
                    LEGACY_MAX_EDGE
                },
            );
            let scale = w as f64 / width as f64;
            let source = GetDC(ptr::null_mut());
            if source.is_null() {
                return Err(error());
            }
            if self.surface.as_ref().map(|s| s.size) != Some((w, h)) {
                match CaptureSurface::new(source, w, h) {
                    Ok(surface) => self.surface = Some(surface),
                    Err(err) => {
                        ReleaseDC(ptr::null_mut(), source);
                        return Err(err);
                    }
                }
            }
            let surface = self.surface.as_ref().unwrap();
            let target = surface.target;
            let ok = StretchBlt(
                target,
                0,
                0,
                w,
                h,
                source,
                x,
                y,
                width,
                height,
                SRCCOPY | CAPTUREBLT,
            );
            ReleaseDC(ptr::null_mut(), source);
            let mut cursor: CURSORINFO = mem::zeroed();
            cursor.cbSize = mem::size_of::<CURSORINFO>() as u32;
            if !self.overlay
                && ok != 0
                && GetCursorInfo(&mut cursor) != 0
                && cursor.flags == CURSOR_SHOWING
            {
                let mut icon: ICONINFO = mem::zeroed();
                if GetIconInfo(cursor.hCursor, &mut icon) != 0 {
                    DrawIconEx(
                        target,
                        ((cursor.ptScreenPos.x - x - icon.xHotspot as i32) as f64 * scale) as i32,
                        ((cursor.ptScreenPos.y - y - icon.yHotspot as i32) as f64 * scale) as i32,
                        cursor.hCursor,
                        (GetSystemMetrics(SM_CXCURSOR) as f64 * scale) as i32,
                        (GetSystemMetrics(SM_CYCURSOR) as f64 * scale) as i32,
                        0,
                        ptr::null_mut(),
                        DI_NORMAL,
                    );
                    if !icon.hbmMask.is_null() {
                        DeleteObject(icon.hbmMask);
                    }
                    if !icon.hbmColor.is_null() {
                        DeleteObject(icon.hbmColor);
                    }
                }
            }
            if GdiFlush() == 0 || ok == 0 {
                return Err(error());
            }
            let data = std::slice::from_raw_parts(surface.pixels.as_ptr(), (w * h * 4) as usize);
            self.encoder
                .update(data, w, h, self.overlay, &mut self.budget)?;
            let cursor = if self.overlay {
                self.cursor.read([x, y, width, height], self.cursor_png)
            } else {
                None
            };
            self.encoder.finish(self.overlay, cursor)
        }
    }
}

fn fit_overlay_frame(
    width: i32,
    height: i32,
    budget: &mut OverlayBudget,
    mut fits: impl FnMut(i32, i32, u8) -> Result<bool>,
) -> Result<Option<(i32, i32, u8)>> {
    let qualities = overlay_qualities(budget.quality);
    let downscale = width.max(height) > OVERLAY_FALLBACK_EDGE;
    let full_res: Vec<u8> = if downscale {
        qualities
            .into_iter()
            .filter(|quality| *quality != 10)
            .collect()
    } else {
        qualities
    };
    for quality in full_res {
        if fits(width, height, quality)? {
            budget.keep_quality(quality);
            return Ok(Some((width, height, quality)));
        }
    }
    if downscale {
        let (next_width, next_height) = scale_size(width, height, OVERLAY_FALLBACK_EDGE);
        if fits(next_width, next_height, 10)? {
            budget.keep_fallback_edge();
            return Ok(Some((next_width, next_height, 10)));
        }
    }
    Ok(None)
}

impl FrameEncoder {
    fn update(
        &mut self,
        data: &[u8],
        width: i32,
        height: i32,
        overlay: bool,
        budget: &mut OverlayBudget,
    ) -> Result<()> {
        if self.key == Some((width, height, overlay, *budget)) && self.previous == data {
            return Ok(());
        }
        self.key = None;
        let mut attempt = |next_width: i32, next_height: i32, quality: u8| -> Result<bool> {
            let pixels = if (width, height) == (next_width, next_height) {
                data
            } else {
                resize_bgra(
                    data,
                    width as usize,
                    height as usize,
                    next_width as usize,
                    next_height as usize,
                    &mut self.resized,
                    &mut self.columns,
                );
                &self.resized
            };
            self.jpeg.clear();
            jpeg_encoder::Encoder::new(&mut self.jpeg, quality)
                .encode(
                    pixels,
                    next_width as u16,
                    next_height as u16,
                    jpeg_encoder::ColorType::Bgra,
                )
                .map_err(|_| std::io::ErrorKind::InvalidData)?;
            Ok(self.jpeg.len()
                <= if overlay {
                    OVERLAY_JPEG_LIMIT
                } else {
                    LEGACY_JPEG_LIMIT
                })
        };
        if overlay {
            fit_overlay_frame(width, height, budget, attempt)?
                .ok_or(std::io::ErrorKind::InvalidData)?;
        } else {
            let mut fits = false;
            for quality in [65, 45, 25, 10] {
                if attempt(width, height, quality)? {
                    fits = true;
                    break;
                }
            }
            if !fits {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
        }
        self.line.clear();
        if overlay {
            self.line.extend_from_slice(br#"{"jpeg":""#);
        }
        let start = self.line.len();
        self.jpeg_end = start + self.jpeg.len().div_ceil(3) * 4;
        self.line.resize(self.jpeg_end, 0);
        base64::engine::general_purpose::STANDARD
            .encode_slice(&self.jpeg, &mut self.line[start..])
            .map_err(|_| std::io::ErrorKind::InvalidData)?;
        self.previous.clear();
        self.previous.extend_from_slice(data);
        self.key = Some((width, height, overlay, *budget));
        Ok(())
    }

    fn finish(&mut self, overlay: bool, cursor: Option<&serde_json::Value>) -> Result<()> {
        self.line.truncate(self.jpeg_end);
        if overlay {
            self.line.extend_from_slice(br#"","cursor":"#);
            serde_json::to_writer(&mut self.line, &cursor)?;
            self.line.push(b'}');
        }
        self.line.push(b'\n');
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_video_keeps_cursor_updates_and_reencodes_changed_pixels_or_layout() {
        let mut encoder = FrameEncoder::default();
        let mut budget = OverlayBudget::new(95);
        let mut pixels: Vec<u8> = (0..16 * 16 * 4).map(|i| (i * 31) as u8).collect();
        let mut frame = |pixels: &[u8], w, h, quality, x| {
            budget.quality = quality;
            encoder.update(pixels, w, h, true, &mut budget).unwrap();
            encoder
                .finish(true, Some(&serde_json::json!({"x": x})))
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(&encoder.line).unwrap()
        };
        let first = frame(&pixels, 16, 16, 95, 0);
        let moved = frame(&pixels, 16, 16, 95, 1);
        assert_eq!(first["jpeg"], moved["jpeg"]);
        assert_eq!(moved["cursor"]["x"], 1);
        pixels[0] ^= 255;
        let changed = frame(&pixels, 16, 16, 95, 1);
        assert_ne!(first["jpeg"], changed["jpeg"]);
        let reshaped = frame(&pixels, 32, 8, 95, 1);
        assert_ne!(changed["jpeg"], reshaped["jpeg"]);
        let lower = frame(&pixels, 32, 8, 45, 1);
        assert_ne!(reshaped["jpeg"], lower["jpeg"]);

        encoder.update(&pixels, 32, 8, false, &mut budget).unwrap();
        encoder.finish(false, None).unwrap();
        let legacy = base64::engine::general_purpose::STANDARD
            .decode(encoder.line.strip_suffix(b"\n").unwrap())
            .unwrap();
        assert!(legacy.starts_with(&[0xff, 0xd8]) && legacy.ends_with(&[0xff, 0xd9]));
    }

    #[test]
    fn overlay_quality_ladder_drops_full_res_retries_after_first_overflow() {
        let mut budget = OverlayBudget::new(95);
        let mut attempts = Vec::new();
        let chosen = fit_overlay_frame(3840, 2160, &mut budget, |width, height, quality| {
            attempts.push((width, height, quality));
            Ok(quality == 45)
        })
        .unwrap();
        assert_eq!(chosen, Some((3840, 2160, 45)));
        assert_eq!(attempts, [(3840, 2160, 95), (3840, 2160, 45)]);
        assert_eq!(
            budget,
            OverlayBudget {
                quality: 45,
                max_edge: OVERLAY_MAX_EDGE
            }
        );

        attempts.clear();
        let chosen = fit_overlay_frame(3840, 2160, &mut budget, |width, height, quality| {
            attempts.push((width, height, quality));
            Ok(true)
        })
        .unwrap();
        assert_eq!(chosen, Some((3840, 2160, 45)));
        assert_eq!(attempts, [(3840, 2160, 45)]);
    }

    #[test]
    fn overlay_fallback_resolution_is_kept_for_the_connection() {
        let mut budget = OverlayBudget::new(80);
        let mut attempts = Vec::new();
        let chosen = fit_overlay_frame(3840, 2160, &mut budget, |width, height, quality| {
            attempts.push((width, height, quality));
            Ok(width.max(height) <= OVERLAY_FALLBACK_EDGE)
        })
        .unwrap();
        assert_eq!(chosen, Some((1280, 720, 10)));
        assert_eq!(
            attempts,
            [
                (3840, 2160, 80),
                (3840, 2160, 45),
                (3840, 2160, 25),
                (1280, 720, 10),
            ]
        );
        assert_eq!(
            budget,
            OverlayBudget {
                quality: 10,
                max_edge: OVERLAY_FALLBACK_EDGE
            }
        );

        attempts.clear();
        let (width, height) = scale_size(3840, 2160, budget.max_edge);
        let chosen = fit_overlay_frame(
            width,
            height,
            &mut budget,
            |next_width, next_height, quality| {
                attempts.push((next_width, next_height, quality));
                Ok(true)
            },
        )
        .unwrap();
        assert_eq!(chosen, Some((1280, 720, 10)));
        assert_eq!(attempts, [(1280, 720, 10)]);
    }

    #[test]
    fn resolves_monitor_rect_across_dpi_rounding_drift_and_rejects_mismatches() {
        let primary = RECT {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1440,
        };
        assert_eq!(
            resolve_monitor_rect([0, 0, 2561, 1440], primary),
            Some([0, 0, 2560, 1440])
        );
        let secondary = RECT {
            left: -1920,
            top: 0,
            right: 0,
            bottom: 1080,
        };
        assert_eq!(
            resolve_monitor_rect([-1921, -1, 1922, 1081], secondary),
            Some([-1920, 0, 1920, 1080])
        );
        assert_eq!(resolve_monitor_rect([0, 0, 1920, 1080], primary), None);
        assert_eq!(resolve_monitor_rect([100, 100, 800, 600], primary), None);
        assert_eq!(resolve_monitor_rect([-1940, 0, 1920, 1080], secondary), None);
    }
}

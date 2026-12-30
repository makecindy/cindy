use crate::win::*;
use base64::Engine;
use std::{io::Write, mem, ptr};
use windows_sys::Win32::{
    Foundation::*,
    Graphics::Gdi::*,
    UI::{HiDpi::*, WindowsAndMessaging::*},
};
#[path = "../../windows-input/src/desktop.rs"]
mod desktop;
const OVERLAY_JPEG_LIMIT: usize = 1_000_000;
const LEGACY_JPEG_LIMIT: usize = 180_000;
#[cfg(test)]
const OVERLAY_MAX_EDGE: i32 = 4096;
const OVERLAY_HD_MAX_EDGE: i32 = 3840;
const OVERLAY_AUTO_MAX_EDGE: i32 = 2560;
const OVERLAY_SAVER_MAX_EDGE: i32 = 1920;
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
    #[cfg(test)]
    fn new(quality: u8) -> Self {
        Self {
            quality,
            max_edge: OVERLAY_MAX_EDGE,
        }
    }

    fn for_bitrate(bitrate: Option<u64>) -> Self {
        match bitrate {
            Some(20_000_000) => Self {
                quality: 90,
                max_edge: OVERLAY_HD_MAX_EDGE,
            },
            Some(8_000_000) => Self {
                quality: 80,
                max_edge: OVERLAY_AUTO_MAX_EDGE,
            },
            _ => Self {
                quality: 65,
                max_edge: OVERLAY_SAVER_MAX_EDGE,
            },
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

fn changed_share(previous: &[u8], next: &[u8], width: usize, height: usize) -> f64 {
    if previous.len() != next.len() || width == 0 || height == 0 {
        return 1.0;
    }
    let step = 8usize;
    let mut total = 0usize;
    let mut changed = 0usize;
    let stride = width * 4;
    let mut y = 0;
    while y < height {
        let row = y * stride;
        let mut x = 0;
        while x < width {
            let offset = row + x * 4;
            let p0 = previous[offset].abs_diff(next[offset]);
            let p1 = previous[offset + 1].abs_diff(next[offset + 1]);
            let p2 = previous[offset + 2].abs_diff(next[offset + 2]);
            if p0 > 10 || p1 > 10 || p2 > 10 {
                changed += 1;
            }
            total += 1;
            x += step;
        }
        y += step;
    }
    if total == 0 {
        1.0
    } else {
        changed as f64 / total as f64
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
    same_line: Vec<u8>,
    jpeg_end: usize,
    unchanged: bool,
    change: Option<f64>,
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
                SetStretchBltMode(target, COLORONCOLOR);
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
    same_frame: bool,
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
            same_frame: init["sameFrame"] == true,
            encoder: FrameEncoder::default(),
            cursor: crate::cursor::CursorCache::default(),
            cursor_png: init["cursorPng"] == true,
            monitor: ptr::null_mut(),
            surface: None,
            budget: OverlayBudget::for_bitrate(init["bitrate"].as_u64()),
        })
    }
    pub fn frame(&mut self) -> Result<&[u8]> {
        if let Err(err) = self.capture_current() {
            self.clear_cache();
            return Err(err);
        }
        Ok(if self.overlay && self.same_frame && self.encoder.unchanged {
            &self.encoder.same_line
        } else {
            &self.encoder.line
        })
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
            let ok = if w == width && h == height {
                BitBlt(target, 0, 0, w, h, source, x, y, SRCCOPY | CAPTUREBLT)
            } else {
                StretchBlt(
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
                )
            };
            ReleaseDC(ptr::null_mut(), source);
            let mut cursor: CURSORINFO = mem::zeroed();
            cursor.cbSize = mem::size_of::<CURSORINFO>() as u32;
            if !self.overlay && ok != 0 && GetCursorInfo(&mut cursor) != 0 {
                crate::cursor::cursor_icon::draw(target, &cursor, [x, y, width, height], (w, h));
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
            self.encoder.finish(self.overlay, self.same_frame, cursor)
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
            self.unchanged = true;
            self.change = None;
            return Ok(());
        }
        let change = if overlay
            && self
                .key
                .is_some_and(|(w, h, o, _)| (w, h, o) == (width, height, overlay))
        {
            Some(changed_share(
                &self.previous,
                data,
                width as usize,
                height as usize,
            ))
        } else {
            None
        };
        self.unchanged = false;
        self.change = change;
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
            let mut encoder = jpeg_encoder::Encoder::new(&mut self.jpeg, quality);
            encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_2_2);
            encoder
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

    fn finish(
        &mut self,
        overlay: bool,
        same_frame: bool,
        cursor: Option<&serde_json::Value>,
    ) -> Result<()> {
        if overlay && same_frame && self.unchanged {
            self.same_line.clear();
            self.same_line
                .extend_from_slice(br#"{"same":true,"cursor":"#);
            serde_json::to_writer(&mut self.same_line, &cursor)?;
            self.same_line.extend_from_slice(b"}\n");
            return Ok(());
        }
        self.line.truncate(self.jpeg_end);
        if overlay {
            self.line.extend_from_slice(br#"","cursor":"#);
            serde_json::to_writer(&mut self.line, &cursor)?;
            if same_frame {
                if let Some(change) = self.change {
                    write!(&mut self.line, r#","change":{change:.4}"#)?;
                }
            }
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
                .finish(true, false, Some(&serde_json::json!({"x": x})))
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
        encoder.finish(false, false, None).unwrap();
        let legacy = base64::engine::general_purpose::STANDARD
            .decode(encoder.line.strip_suffix(b"\n").unwrap())
            .unwrap();
        assert!(legacy.starts_with(&[0xff, 0xd8]) && legacy.ends_with(&[0xff, 0xd9]));
    }

    #[test]
    fn same_frame_emits_compact_unchanged_reply_and_reports_change_share() {
        let mut encoder = FrameEncoder::default();
        let mut budget = OverlayBudget::for_bitrate(Some(8_000_000));
        assert_eq!(
            budget,
            OverlayBudget {
                quality: 80,
                max_edge: OVERLAY_AUTO_MAX_EDGE
            }
        );
        assert_eq!(
            OverlayBudget::for_bitrate(Some(20_000_000)),
            OverlayBudget {
                quality: 90,
                max_edge: OVERLAY_HD_MAX_EDGE
            }
        );
        let mut pixels: Vec<u8> = vec![10; 16 * 16 * 4];
        encoder.update(&pixels, 16, 16, true, &mut budget).unwrap();
        encoder
            .finish(true, true, Some(&serde_json::json!({"x": 0.1})))
            .unwrap();
        assert!(!encoder.unchanged);
        let first: serde_json::Value = serde_json::from_slice(&encoder.line).unwrap();
        assert!(first["jpeg"].is_string());
        assert!(first.get("change").is_none());

        encoder.update(&pixels, 16, 16, true, &mut budget).unwrap();
        encoder
            .finish(true, true, Some(&serde_json::json!({"x": 0.5})))
            .unwrap();
        assert!(encoder.unchanged);
        let same: serde_json::Value = serde_json::from_slice(&encoder.same_line).unwrap();
        assert_eq!(same, serde_json::json!({"same": true, "cursor": {"x": 0.5}}));

        pixels[0] = 240;
        encoder.update(&pixels, 16, 16, true, &mut budget).unwrap();
        encoder
            .finish(true, true, Some(&serde_json::json!({"x": 0.6})))
            .unwrap();
        assert!(!encoder.unchanged);
        let updated: serde_json::Value = serde_json::from_slice(&encoder.line).unwrap();
        assert!(updated["jpeg"].is_string());
        assert_eq!(updated["change"].as_f64(), Some(0.25));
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

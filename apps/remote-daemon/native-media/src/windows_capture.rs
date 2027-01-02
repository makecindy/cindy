#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use anyhow::{anyhow, Result};
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowsDisplayInfo {
    pub id: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub scale_factor: f64,
    pub primary: bool,
}

pub fn validate_windows_monitor_rect(x: i32, y: i32, width: i32, height: i32) -> bool {
    (1..=16_384).contains(&width)
        && (1..=16_384).contains(&height)
        && x.unsigned_abs() <= 65_536
        && y.unsigned_abs() <= 65_536
}

pub fn compute_scaled_even_dimensions(width: i32, height: i32, max_edge: i32) -> (i32, i32) {
    let clamped_max = max_edge.clamp(64, 4096);
    let longest = width.max(height).max(2) as f64;
    let scale = (clamped_max as f64 / longest).min(1.0);
    let w = (((width as f64 * scale).round() as i32) & !1).max(2);
    let h = (((height as f64 * scale).round() as i32) & !1).max(2);
    (w, h)
}

pub fn nv12_to_i420(
    data: &[u8],
    pitch: usize,
    width: usize,
    height: usize,
) -> Result<openh264::formats::YUVBuffer> {
    if !(2..=4096).contains(&width)
        || !(2..=4096).contains(&height)
        || !width.is_multiple_of(2)
        || !height.is_multiple_of(2)
        || pitch < width
        || data.len() / pitch < height + height / 2
    {
        return Err(anyhow!("DESKTOP_CAPTURE_PITCH_INVALID"));
    }
    let size = width * height;
    let mut pixels = vec![0; size + size / 2];
    let (y, uv) = pixels.split_at_mut(size);
    let (u, v) = uv.split_at_mut(size / 4);
    let (luma, chroma) = data.split_at(pitch * height);
    for (source, target) in luma.chunks_exact(pitch).zip(y.chunks_exact_mut(width)) {
        target.copy_from_slice(&source[..width]);
    }
    for ((source, u), v) in chroma
        .chunks_exact(pitch)
        .zip(u.chunks_exact_mut(width / 2))
        .zip(v.chunks_exact_mut(width / 2))
    {
        for ((pixel, cb), cr) in source[..width].as_chunks::<2>().0.iter().zip(u).zip(v) {
            *cb = pixel[0];
            *cr = pixel[1];
        }
    }
    Ok(openh264::formats::YUVBuffer::from_vec(
        pixels, width, height,
    ))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum PixelSource {
    WaitingForGpu,
    Desktop,
}

impl PixelSource {
    pub(crate) fn starts_software_stream(self, last: &mut Option<Self>) -> bool {
        last.replace(self) != Some(self)
    }

    fn max_edge(self, requested: i32) -> i32 {
        match self {
            Self::WaitingForGpu => requested.min(2560),
            Self::Desktop => requested,
        }
    }

    pub(crate) fn encode(
        self,
        try_hardware: impl FnOnce() -> Option<Vec<u8>>,
        software: impl FnOnce() -> Option<Vec<u8>>,
    ) -> Option<Vec<u8>> {
        match self {
            Self::WaitingForGpu => software(),
            Self::Desktop => try_hardware().or_else(software),
        }
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum GpuFrame {
    WaitingForFirst,
    Unchanged,
    Encode(u64),
}

fn gpu_frame(serial: u64, last_sent: Option<u64>) -> GpuFrame {
    if serial == 0 {
        return GpuFrame::WaitingForFirst;
    }
    let id = serial << 1;
    if last_sent == Some(id) {
        GpuFrame::Unchanged
    } else {
        GpuFrame::Encode(id)
    }
}

fn bgra_hash(bgra: &[u8]) -> u64 {
    use std::hash::Hasher;
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    hash.write(bgra);
    hash.finish()
}

pub fn composite_cursor_bgra_to_rgba(black: &[u8], white: &[u8], width: usize) -> Vec<u8> {
    let mut premul_bgra = black.to_vec();
    let mut inverted = Vec::new();
    for (i, (b, w)) in black.chunks_exact(4).zip(white.chunks_exact(4)).enumerate() {
        let out = &mut premul_bgra[i * 4..i * 4 + 4];
        if (0..3).any(|c| w[c] < b[c]) {
            out.copy_from_slice(&[0, 0, 0, 255]);
            inverted.push(i);
        } else {
            out[3] = 255 - (0..3).map(|c| w[c] - b[c]).max().unwrap_or(255);
        }
    }
    if width > 0 {
        let height = premul_bgra.len() / 4 / width;
        for i in inverted {
            let x = i % width;
            let y = i / width;
            for ny in y.saturating_sub(1)..=(y + 1).min(height.saturating_sub(1)) {
                for nx in x.saturating_sub(1)..=(x + 1).min(width.saturating_sub(1)) {
                    let pixel = &mut premul_bgra[(ny * width + nx) * 4..(ny * width + nx) * 4 + 4];
                    if pixel[3] == 0 {
                        pixel.copy_from_slice(&[255, 255, 255, 255]);
                    }
                }
            }
        }
    }

    let mut rgba = Vec::with_capacity(premul_bgra.len());
    for px in premul_bgra.chunks_exact(4) {
        let a = px[3];
        if a == 0 {
            rgba.extend_from_slice(&[0, 0, 0, 0]);
        } else if a == 255 {
            rgba.extend_from_slice(&[px[2], px[1], px[0], 255]);
        } else {
            let af = f32::from(a);
            let r = ((f32::from(px[2]) * 255.0) / af).round().clamp(0.0, 255.0) as u8;
            let g = ((f32::from(px[1]) * 255.0) / af).round().clamp(0.0, 255.0) as u8;
            let b = ((f32::from(px[0]) * 255.0) / af).round().clamp(0.0, 255.0) as u8;
            rgba.extend_from_slice(&[r, g, b, a]);
        }
    }
    rgba
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

fn adler32(bytes: &[u8]) -> u32 {
    const MOD_ADLER: u32 = 65_521;
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for &byte in bytes {
        a = (a + u32::from(byte)) % MOD_ADLER;
        b = (b + a) % MOD_ADLER;
    }
    (b << 16) | a
}

fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let checksum = crc32(&out[start..]);
    out.extend_from_slice(&checksum.to_be_bytes());
}

pub fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>> {
    if width == 0 || height == 0 || width > 256 || height > 256 {
        return Err(anyhow!("invalid cursor PNG dimensions: {width}x{height}"));
    }
    let expected = (width as usize) * (height as usize) * 4;
    if rgba.len() != expected {
        return Err(anyhow!("RGBA buffer mismatch: got {}, expected {expected}", rgba.len()));
    }
    let row_bytes = (width as usize) * 4;
    let mut raw = Vec::with_capacity((height as usize) * (row_bytes + 1));
    for y in 0..height as usize {
        raw.push(0);
        let start = y * row_bytes;
        raw.extend_from_slice(&rgba[start..start + row_bytes]);
    }

    let mut zlib = Vec::with_capacity(raw.len() + 32);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0;
    while offset < raw.len() {
        let remaining = raw.len() - offset;
        let block_len = remaining.min(65_535);
        let is_final = offset + block_len == raw.len();
        zlib.push(if is_final { 0x01 } else { 0x00 });
        let len_u16 = block_len as u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&(!len_u16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + block_len]);
        offset += block_len;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8);
    ihdr.push(6);
    ihdr.push(0);
    ihdr.push(0);
    ihdr.push(0);
    push_png_chunk(&mut png, b"IHDR", &ihdr);
    push_png_chunk(&mut png, b"IDAT", &zlib);
    push_png_chunk(&mut png, b"IEND", &[]);
    Ok(png)
}

#[cfg(target_os = "windows")]
#[path = "../../../desktop/native/remote-desktop/windows-cursor.rs"]
mod cursor_icon;

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use base64::Engine;
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::{mem, ptr};
    use windows_sys::Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        UI::{HiDpi::*, WindowsAndMessaging::*},
    };

    const MAX_CURSOR_PNG_BYTES: usize = 49_152;
    const MAX_CACHED_CURSORS: usize = 32;

    pub fn enable_per_monitor_dpi() {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
    }

    struct EnumState {
        displays: Vec<WindowsDisplayInfo>,
    }

    unsafe extern "system" fn enum_monitor_proc(
        monitor: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let state = &mut *(data as *mut EnumState);
        if state.displays.len() >= 32 {
            return 0;
        }
        let mut info: MONITORINFOEXW = mem::zeroed();
        info.monitorInfo.cbSize = mem::size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(monitor, (&mut info as *mut MONITORINFOEXW).cast()) == 0 {
            return 1;
        }
        let r = info.monitorInfo.rcMonitor;
        let width = r.right - r.left;
        let height = r.bottom - r.top;
        if !validate_windows_monitor_rect(r.left, r.top, width, height) {
            return 1;
        }
        let mut dpi_x: u32 = 96;
        let mut dpi_y: u32 = 96;
        let scale_factor = if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y)
            == 0
            && dpi_x >= 48
            && dpi_x <= 768
        {
            f64::from(dpi_x) / 96.0
        } else {
            1.0
        };
        let end = info
            .szDevice
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(info.szDevice.len());
        let raw_device = String::from_utf16_lossy(&info.szDevice[..end]);
        let clean: String = raw_device
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .take(48)
            .collect();
        let index = state.displays.len() + 1;
        let id = if clean.is_empty() {
            format!("win:{index}")
        } else {
            format!("win:{clean}")
        };
        let primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
        let name = if primary {
            format!("Display {index} (Primary)")
        } else {
            format!("Display {index}")
        };
        state.displays.push(WindowsDisplayInfo {
            id,
            name,
            x: r.left,
            y: r.top,
            width,
            height,
            scale_factor,
            primary,
        });
        1
    }

    pub fn list_windows_displays() -> Vec<WindowsDisplayInfo> {
        enable_per_monitor_dpi();
        let mut state = EnumState {
            displays: Vec::new(),
        };
        unsafe {
            let _ = EnumDisplayMonitors(
                ptr::null_mut(),
                ptr::null(),
                Some(enum_monitor_proc),
                (&mut state as *mut EnumState) as LPARAM,
            );
        }
        state.displays
    }

    struct CursorSurface {
        dc: HDC,
        bitmap: HBITMAP,
        old: HGDIOBJ,
    }
    impl Drop for CursorSurface {
        fn drop(&mut self) {
            unsafe {
                SelectObject(self.dc, self.old);
                DeleteObject(self.bitmap.cast());
                DeleteDC(self.dc);
            }
        }
    }
    impl CursorSurface {
        unsafe fn new(width: i32, height: i32) -> Option<Self> {
            let dc = CreateCompatibleDC(ptr::null_mut());
            if dc.is_null() {
                return None;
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
            let mut pixels = ptr::null_mut();
            let bitmap =
                CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut pixels, ptr::null_mut(), 0);
            if bitmap.is_null() || pixels.is_null() {
                if !bitmap.is_null() {
                    DeleteObject(bitmap.cast());
                }
                DeleteDC(dc);
                return None;
            }
            let old = SelectObject(dc, bitmap.cast());
            if old.is_null() || old as isize == -1 {
                DeleteObject(bitmap.cast());
                DeleteDC(dc);
                return None;
            }
            Some(Self { dc, bitmap, old })
        }

        unsafe fn draw(
            &self,
            handle: HCURSOR,
            width: i32,
            height: i32,
            background: u8,
        ) -> Option<Vec<u8>> {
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
            let mut pixels = vec![background; (width as usize) * (height as usize) * 4];
            if SetDIBits(
                self.dc,
                self.bitmap,
                0,
                height as u32,
                pixels.as_ptr().cast(),
                &info,
                DIB_RGB_COLORS,
            ) == 0
                || DrawIconEx(
                    self.dc,
                    0,
                    0,
                    handle,
                    width,
                    height,
                    0,
                    ptr::null_mut(),
                    DI_NORMAL,
                ) == 0
            {
                return None;
            }
            GdiFlush();
            if GetDIBits(
                self.dc,
                self.bitmap,
                0,
                height as u32,
                pixels.as_mut_ptr().cast(),
                &mut info,
                DIB_RGB_COLORS,
            ) == 0
            {
                return None;
            }
            Some(pixels)
        }
    }

    fn standard_cursor_shape(handle: HCURSOR) -> &'static str {
        for (id, shape) in [
            (IDC_ARROW, "default"),
            (IDC_IBEAM, "text"),
            (IDC_HAND, "pointer"),
            (IDC_CROSS, "crosshair"),
            (IDC_WAIT, "wait"),
            (IDC_APPSTARTING, "progress"),
            (IDC_SIZEWE, "ew-resize"),
            (IDC_SIZENS, "ns-resize"),
            (IDC_SIZENWSE, "nwse-resize"),
            (IDC_SIZENESW, "nesw-resize"),
            (IDC_SIZEALL, "move"),
            (IDC_NO, "not-allowed"),
            (IDC_HELP, "help"),
        ] {
            if unsafe { LoadCursorW(ptr::null_mut(), id) } == handle {
                return shape;
            }
        }
        "default"
    }

    #[derive(Clone)]
    struct CachedCursorImage {
        width: i32,
        height: i32,
        hot_x: u32,
        hot_y: u32,
        png_base64: String,
        shape: &'static str,
    }

    pub struct CapturedWindowsFrame {
        pub bgra: Vec<u8>,
        pub width: i32,
        pub height: i32,
        pub cursor: Option<Value>,
    }

    pub enum VideoImage {
        Encoded(Vec<u8>),
        Pixels(openh264::formats::YUVBuffer, PixelSource),
    }

    pub struct VideoFrame {
        pub cursor: Option<Value>,
        pub image: Option<(u64, VideoImage)>,
    }

    pub struct WindowsScreenCapturer {
        gpu: Option<crate::windows_gpu::DesktopGpu>,
        try_gpu: bool,
        rect: [i32; 4],
        scale_factor: f64,
        max_edge: i32,
        cursor_overlay: bool,
        cursor_visible: bool,
        cursor_cache: HashMap<usize, CachedCursorImage>,
    }

    impl WindowsScreenCapturer {
        pub fn new(
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            scale_factor: f64,
            max_edge: i32,
            cursor_overlay: bool,
        ) -> Result<Self> {
            if !validate_windows_monitor_rect(x, y, width, height) {
                return Err(anyhow!("INVALID_WINDOWS_MONITOR_RECT"));
            }
            enable_per_monitor_dpi();
            let safe_scale = if scale_factor.is_finite() && scale_factor >= 0.25 && scale_factor <= 8.0 {
                scale_factor
            } else {
                1.0
            };
            Ok(Self {
                gpu: None,
                try_gpu: cursor_overlay
                    && std::env::var("XDT_REMOTE_DESKTOP_GPU_CAPTURE").as_deref() != Ok("0")
                    && std::env::var("XDT_DISABLE_HARDWARE_ACCELERATION").as_deref() != Ok("1"),
                rect: [x, y, width, height],
                scale_factor: safe_scale,
                max_edge: max_edge.clamp(64, 4096),
                cursor_overlay,
                cursor_visible: false,
                cursor_cache: HashMap::new(),
            })
        }

        fn read_cursor(&mut self) -> Option<Value> {
            unsafe {
                let mut cursor: CURSORINFO = mem::zeroed();
                cursor.cbSize = mem::size_of::<CURSORINFO>() as u32;
                self.cursor_update((GetCursorInfo(&mut cursor) != 0).then_some(cursor))
            }
        }

        fn cursor_update(&mut self, cursor: Option<CURSORINFO>) -> Option<Value> {
            let cursor = cursor?;
            if cursor.hCursor.is_null() {
                return mem::take(&mut self.cursor_visible).then_some(Value::Null);
            }
            unsafe {
                let handle_key = cursor.hCursor as usize;
                let cached = if let Some(hit) = self.cursor_cache.get(&handle_key) {
                    hit.clone()
                } else {
                    let cursor_icon::Geometry { width: cw, height: ch, hot_x, hot_y } =
                        cursor_icon::geometry(cursor.hCursor)?;
                    if cw > 256 || ch > 256 {
                        return None;
                    }
                    let surface = CursorSurface::new(cw, ch)?;
                    let black = surface.draw(cursor.hCursor, cw, ch, 0)?;
                    let white = surface.draw(cursor.hCursor, cw, ch, 255)?;
                    let rgba = composite_cursor_bgra_to_rgba(&black, &white, cw as usize);
                    let png = encode_rgba_png(&rgba, cw as u32, ch as u32).ok()?;
                    if png.len() > MAX_CURSOR_PNG_BYTES {
                        return None;
                    }
                    let entry = CachedCursorImage {
                        width: cw,
                        height: ch,
                        hot_x,
                        hot_y,
                        png_base64: base64::engine::general_purpose::STANDARD.encode(png),
                        shape: standard_cursor_shape(cursor.hCursor),
                    };
                    if self.cursor_cache.len() >= MAX_CACHED_CURSORS {
                        self.cursor_cache.clear();
                    }
                    self.cursor_cache.insert(handle_key, entry.clone());
                    entry
                };

                let [rx, ry, rw, rh] = self.rect;
                let cx = (f64::from(cursor.ptScreenPos.x) - f64::from(rx)) / f64::from(rw);
                let cy = (f64::from(cursor.ptScreenPos.y) - f64::from(ry)) / f64::from(rh);
                let visible =
                    cursor.flags == CURSOR_SHOWING && (0.0..1.0).contains(&cx) && (0.0..1.0).contains(&cy);
                self.cursor_visible = visible;
                Some(json!({
                    "visible": visible,
                    "x": cx.clamp(0.0, 1.0),
                    "y": cy.clamp(0.0, 1.0),
                    "width": f64::from(cached.width) / self.scale_factor,
                    "height": f64::from(cached.height) / self.scale_factor,
                    "hotX": f64::from(cached.hot_x) / self.scale_factor,
                    "hotY": f64::from(cached.hot_y) / self.scale_factor,
                    "png": cached.png_base64,
                    "shape": cached.shape,
                }))
            }
        }

        fn verify_monitor(&self) -> Result<()> {
            let [x, y, width, height] = self.rect;
            unsafe {
                let monitor = MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONULL);
                let mut info: MONITORINFO = mem::zeroed();
                info.cbSize = mem::size_of::<MONITORINFO>() as u32;
                if monitor.is_null()
                    || GetMonitorInfoW(monitor, &mut info) == 0
                    || info.rcMonitor.left != x
                    || info.rcMonitor.top != y
                    || info.rcMonitor.right - x != width
                    || info.rcMonitor.bottom - y != height
                {
                    return Err(anyhow!("DESKTOP_DISPLAY_CHANGED"));
                }

                Ok(())
            }
        }

        pub fn reduce_unsupported_4k(&mut self) -> bool {
            if self.max_edge <= 2560 || self.rect[2].max(self.rect[3]) <= 2560 {
                return false;
            }
            self.max_edge = 2560;
            self.try_gpu = self.gpu.take().is_some();
            true
        }

        pub fn video_frame(
            &mut self,
            last_sent: Option<u64>,
            timeout_ms: u32,
            encode_texture: impl FnOnce(crate::windows_gpu::Surface<'_>) -> Option<Vec<u8>>,
        ) -> Result<VideoFrame> {
            self.verify_monitor()?;
            if self.try_gpu {
                self.try_gpu = false;
                self.gpu = crate::windows_gpu::DesktopGpu::open(self.rect, self.max_edge).ok();
            }
            if let Some(gpu) = &mut self.gpu {
                let result = match gpu
                    .acquire(timeout_ms)
                    .map(|serial| gpu_frame(serial, last_sent))
                {
                    Ok(GpuFrame::WaitingForFirst) => {
                        return self.gdi_video_frame(last_sent, PixelSource::WaitingForGpu)
                    }
                    Ok(GpuFrame::Unchanged) => Ok(None),
                    Ok(GpuFrame::Encode(id)) => gpu.convert().and_then(|surface| {
                        let image = match encode_texture(surface) {
                            Some(bytes) => VideoImage::Encoded(bytes),
                            None => VideoImage::Pixels(gpu.read()?, PixelSource::Desktop),
                        };
                        Ok(Some((id, image)))
                    }),
                    Err(error) => Err(error),
                };
                if let Ok(image) = result {
                    return Ok(VideoFrame {
                        cursor: self.read_cursor(),
                        image,
                    });
                }
                self.gpu = None;
                self.verify_monitor()?;
            }
            self.gdi_video_frame(last_sent, PixelSource::Desktop)
        }

        fn gdi_video_frame(
            &mut self,
            last_sent: Option<u64>,
            source: PixelSource,
        ) -> Result<VideoFrame> {
            use openh264::formats::{BgraSliceU8, YUVBuffer};
            let frame = self.capture_gdi(COLORONCOLOR, source.max_edge(self.max_edge))?;
            let id = bgra_hash(&frame.bgra) | 1;
            let image = (last_sent != Some(id)).then(|| {
                let bgra =
                    BgraSliceU8::new(&frame.bgra, (frame.width as usize, frame.height as usize));
                (id, VideoImage::Pixels(YUVBuffer::from_bgra8_source(bgra), source))
            });
            Ok(VideoFrame {
                cursor: frame.cursor,
                image,
            })
        }

        pub fn capture(&mut self) -> Result<CapturedWindowsFrame> {
            self.verify_monitor()?;
            self.capture_gdi(HALFTONE, self.max_edge)
        }

        fn capture_gdi(
            &mut self,
            stretch_mode: STRETCH_BLT_MODE,
            max_edge: i32,
        ) -> Result<CapturedWindowsFrame> {
            let [x, y, width, height] = self.rect;
            unsafe {
                let (w, h) = compute_scaled_even_dimensions(width, height, max_edge);
                let source = GetDC(ptr::null_mut());
                if source.is_null() {
                    return Err(anyhow!("DESKTOP_CAPTURE_DC_FAILED"));
                }
                let target = CreateCompatibleDC(source);
                if target.is_null() {
                    ReleaseDC(ptr::null_mut(), source);
                    return Err(anyhow!("DESKTOP_CAPTURE_COMPAT_DC_FAILED"));
                }
                let mut bitmap: BITMAPINFO = mem::zeroed();
                bitmap.bmiHeader = BITMAPINFOHEADER {
                    biSize: mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    ..mem::zeroed()
                };
                let mut pixels_ptr = ptr::null_mut();
                let dib = CreateDIBSection(
                    source,
                    &bitmap,
                    DIB_RGB_COLORS,
                    &mut pixels_ptr,
                    ptr::null_mut(),
                    0,
                );
                if dib.is_null() || pixels_ptr.is_null() {
                    if !dib.is_null() {
                        DeleteObject(dib.cast());
                    }
                    DeleteDC(target);
                    ReleaseDC(ptr::null_mut(), source);
                    return Err(anyhow!("DESKTOP_CAPTURE_DIB_FAILED"));
                }

                let old = SelectObject(target, dib.cast());
                let ok = if old.is_null() || old as isize == -1 {
                    0
                } else if (w, h) == (width, height) {
                    BitBlt(target, 0, 0, w, h, source, x, y, SRCCOPY | CAPTUREBLT)
                } else {
                    SetStretchBltMode(target, stretch_mode);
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

                if !self.cursor_overlay && ok != 0 {
                    let mut cursor: CURSORINFO = mem::zeroed();
                    cursor.cbSize = mem::size_of::<CURSORINFO>() as u32;
                    if GetCursorInfo(&mut cursor) != 0 {
                        cursor_icon::draw(target, &cursor, self.rect, (w, h));
                    }
                }

                let bgra = (ok != 0 && GdiFlush() != 0).then(|| {
                    std::slice::from_raw_parts(
                        pixels_ptr.cast::<u8>(),
                        (w as usize) * (h as usize) * 4,
                    )
                    .to_vec()
                });
                if !old.is_null() && old as isize != -1 {
                    SelectObject(target, old);
                }
                DeleteObject(dib.cast());
                DeleteDC(target);
                ReleaseDC(ptr::null_mut(), source);
                let bgra = bgra.ok_or_else(|| anyhow!("DESKTOP_CAPTURE_BLT_FAILED"))?;
                let cursor = if self.cursor_overlay {
                    self.read_cursor()
                } else {
                    None
                };
                Ok(CapturedWindowsFrame {
                    bgra,
                    width: w,
                    height: h,
                    cursor,
                })
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn capturer() -> WindowsScreenCapturer {
            WindowsScreenCapturer {
                gpu: None,
                try_gpu: false,
                rect: [-640, 0, 640, 180],
                scale_factor: 1.5,
                max_edge: 1280,
                cursor_overlay: true,
                cursor_visible: false,
                cursor_cache: HashMap::new(),
            }
        }

        #[test]
        fn falls_back_once_only_when_native_capture_exceeds_1440p() {
            let mut capture = capturer();
            capture.max_edge = 3840;
            assert!(!capture.reduce_unsupported_4k());
            capture.rect = [0, 0, 2160, 3840];
            assert!(capture.reduce_unsupported_4k());
            assert_eq!(capture.max_edge, 2560);
            assert!(!capture.reduce_unsupported_4k());
            assert!(!capture.try_gpu);
        }

        fn crosshair() -> CURSORINFO {
            let mut cursor: CURSORINFO = unsafe { mem::zeroed() };
            cursor.hCursor = unsafe { LoadCursorW(ptr::null_mut(), IDC_CROSS) };
            assert!(!cursor.hCursor.is_null());
            cursor.flags = CURSOR_SHOWING;
            cursor.ptScreenPos = POINT { x: -320, y: 90 };
            cursor
        }

        #[test]
        fn missing_handle_clears_once_and_query_failure_preserves_visibility() {
            let mut capture = capturer();
            let missing = Some(unsafe { mem::zeroed::<CURSORINFO>() });
            let visible = Some(crosshair());
            assert_eq!(capture.cursor_update(missing), None);
            let first = capture.cursor_update(visible).unwrap();
            assert_eq!(first["visible"], true);
            assert_eq!(capture.cursor_update(None), None);
            assert_eq!(capturer().cursor_update(missing), None);
            assert_eq!(capture.cursor_update(missing), Some(Value::Null));
            assert_eq!(capture.cursor_update(missing), None);
            assert_eq!(capture.cursor_update(visible), Some(first));
            assert_eq!(capture.cursor_update(missing), Some(Value::Null));
        }

        #[test]
        fn hidden_suppressed_and_offscreen_cursors_need_no_extra_clear() {
            let mut capture = capturer();
            for (flags, x) in [(0, -320), (CURSOR_SUPPRESSED, -320), (CURSOR_SHOWING, 0)] {
                let mut cursor = crosshair();
                assert_eq!(capture.cursor_update(Some(cursor)).unwrap()["visible"], true);
                cursor.flags = flags;
                cursor.ptScreenPos.x = x;
                let hidden = capture.cursor_update(Some(cursor)).unwrap();
                assert_eq!(hidden["visible"], false);
                assert_eq!(capture.cursor_update(Some(unsafe { mem::zeroed() })), None);
            }
        }
    }

    pub fn snapshot_windows_display(
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        scale_factor: f64,
        cursor_overlay: bool,
        quality: u8,
    ) -> Result<String> {
        let mut capturer = WindowsScreenCapturer::new(
            x,
            y,
            width,
            height,
            scale_factor,
            if cursor_overlay { 2560 } else { 1280 },
            cursor_overlay,
        )?;
        let frame = capturer.capture()?;
        let limit = if cursor_overlay { 1_000_000 } else { 180_000 };
        let mut jpeg = Vec::new();
        let mut encoded = false;
        for q in [quality.clamp(25, 95), 45, 25] {
            jpeg.clear();
            jpeg_encoder::Encoder::new(&mut jpeg, q)
                .encode(
                    &frame.bgra,
                    frame.width as u16,
                    frame.height as u16,
                    jpeg_encoder::ColorType::Bgra,
                )
                .map_err(|_| anyhow!("DESKTOP_JPEG_ENCODE_FAILED"))?;
            if jpeg.len() <= limit {
                encoded = true;
                break;
            }
        }
        if !encoded || jpeg.is_empty() {
            return Err(anyhow!("DESKTOP_JPEG_TOO_LARGE"));
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(jpeg);
        if cursor_overlay {
            Ok(json!({ "jpeg": b64, "cursor": frame.cursor }).to_string())
        } else {
            Ok(b64)
        }
    }
}

#[cfg(target_os = "windows")]
#[allow(unused_imports)]
pub use platform::{
    list_windows_displays, snapshot_windows_display, CapturedWindowsFrame, VideoImage,
    WindowsScreenCapturer,
};

#[cfg(not(target_os = "windows"))]
pub fn list_windows_displays() -> Vec<WindowsDisplayInfo> {
    Vec::new()
}

#[cfg(not(target_os = "windows"))]
pub fn snapshot_windows_display(
    _x: i32,
    _y: i32,
    _width: i32,
    _height: i32,
    _scale_factor: f64,
    _cursor_overlay: bool,
    _quality: u8,
) -> Result<String> {
    Err(anyhow!("WINDOWS_CAPTURE_UNSUPPORTED_ON_THIS_PLATFORM"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temporary_gdi_failure_cannot_disable_surface_encoding_or_reduce_native_4k() {
        let mut edge = 3840;
        let mut hardware_available = true;
        assert_eq!(gpu_frame(0, None), GpuFrame::WaitingForFirst);
        let preview = PixelSource::WaitingForGpu;
        assert_eq!(preview.max_edge(edge), 2560);
        assert_eq!(preview.max_edge(1920), 1920);
        let failed = preview.encode(
            || {
                hardware_available = false;
                edge = 2560;
                None
            },
            || None,
        );
        assert!(failed.is_none());
        assert!(hardware_available);
        assert_eq!(gpu_frame(1, None), GpuFrame::Encode(2));
        assert_eq!(PixelSource::Desktop.max_edge(edge), 3840);
        assert_eq!(
            PixelSource::Desktop.encode(|| Some(vec![1]), || None),
            Some(vec![1])
        );
        assert_eq!(
            PixelSource::Desktop.encode(|| None, || Some(vec![2])),
            Some(vec![2])
        );
    }

    #[test]
    fn switching_from_preview_to_software_fallback_starts_one_new_reference_chain() {
        let mut last = None;
        let preview = PixelSource::WaitingForGpu;
        assert!(preview.starts_software_stream(&mut last));
        assert!(!preview.starts_software_stream(&mut last));
        assert_eq!(gpu_frame(1, None), GpuFrame::Encode(2));
        assert!(PixelSource::Desktop.starts_software_stream(&mut last));
        assert!(!PixelSource::Desktop.starts_software_stream(&mut last));
    }

    #[test]
    fn first_gpu_timeout_can_use_gdi_then_resume_with_a_distinct_frame_id() {
        assert_eq!(gpu_frame(0, None), GpuFrame::WaitingForFirst);
        let gdi = bgra_hash(&[0, 0, 0, 255]) | 1;
        assert_eq!(gpu_frame(0, Some(gdi)), GpuFrame::WaitingForFirst);
        assert_eq!(gpu_frame(1, Some(gdi)), GpuFrame::Encode(2));
        assert_eq!(gpu_frame(1, Some(2)), GpuFrame::Unchanged);
        assert_eq!(gpu_frame(1, None), GpuFrame::Encode(2));
        assert_eq!(gpu_frame(2, Some(2)), GpuFrame::Encode(4));
    }

    #[test]
    fn validates_windows_monitor_bounds_including_negative_origins() {
        assert!(validate_windows_monitor_rect(-1920, 0, 1920, 1080));
        assert!(validate_windows_monitor_rect(0, -1080, 2560, 1440));
        assert!(!validate_windows_monitor_rect(0, 0, 0, 1080));
        assert!(!validate_windows_monitor_rect(0, 0, 1920, -10));
        assert!(!validate_windows_monitor_rect(100_000, 0, 1920, 1080));
    }

    #[test]
    fn scales_to_even_dimensions_within_max_edge() {
        assert_eq!(
            compute_scaled_even_dimensions(3840, 2160, 2560),
            (2560, 1440)
        );
        assert_eq!(
            compute_scaled_even_dimensions(3840, 2160, 3840),
            (3840, 2160)
        );
        assert_eq!(
            compute_scaled_even_dimensions(2160, 3840, 3840),
            (2160, 3840)
        );
        assert_eq!(
            compute_scaled_even_dimensions(7680, 4320, 3840),
            (3840, 2160)
        );
        assert_eq!(
            compute_scaled_even_dimensions(1920, 1080, 3840),
            (1920, 1080)
        );
        assert_eq!(compute_scaled_even_dimensions(1366, 768, 2560), (1366, 768));
        assert_eq!(compute_scaled_even_dimensions(1365, 767, 2560), (1364, 766));
    }

    #[test]
    fn detects_stationary_and_changed_bgra_frames() {
        let first = [10, 20, 30, 255, 40, 50, 60, 255];
        let mut changed = first.to_vec();
        assert_eq!(bgra_hash(&first), bgra_hash(&changed));
        changed[2] += 1;
        assert_ne!(bgra_hash(&first), bgra_hash(&changed));
    }

    #[test]
    fn splits_nv12_chroma_and_strips_pitch_padding_before_encoding() {
        use openh264::formats::YUVSource;
        let data = [
            1, 2, 3, 4, 99, 99, 5, 6, 7, 8, 99, 99, 9, 10, 11, 12, 99, 99, 13, 14, 15, 16, 99, 99,
            17, 21, 18, 22, 99, 99, 19, 23, 20, 24, 99, 99,
        ];
        let frame = nv12_to_i420(&data, 6, 4, 4).unwrap();
        assert_eq!(frame.y(), &(1..=16).collect::<Vec<_>>());
        assert_eq!(frame.u(), &[17, 18, 19, 20]);
        assert_eq!(frame.v(), &[21, 22, 23, 24]);
        for (pitch, width, height) in [(3, 4, 4), (0, 4, 4), (6, 3, 4), (6, 4, 3), (6, 4, 6)] {
            assert!(nv12_to_i420(&data, pitch, width, height).is_err());
        }
    }

    #[test]
    fn composites_cursor_and_encodes_valid_png_signature_and_dimensions() {
        let black = [0, 0, 0, 0, 20, 30, 40, 0, 10, 20, 30, 0];
        let white = [255, 255, 255, 0, 20, 30, 40, 0, 137, 147, 157, 0];
        let rgba = composite_cursor_bgra_to_rgba(&black, &white, 3);
        assert_eq!(&rgba[0..4], &[0, 0, 0, 0]);
        assert_eq!(&rgba[4..8], &[40, 30, 20, 255]);
        assert_eq!(rgba[11], 128);

        let png = encode_rgba_png(&rgba, 3, 1).expect("PNG encode");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(&png[12..16], b"IHDR");
        assert_eq!(u32::from_be_bytes([png[16], png[17], png[18], png[19]]), 3);
        assert_eq!(u32::from_be_bytes([png[20], png[21], png[22], png[23]]), 1);
        assert!(png.ends_with(b"IEND\xae\x42\x60\x82"));
    }
}

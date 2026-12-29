use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Cursor, Read},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{GlobalFree, HGLOBAL, HWND},
    System::{DataExchange::*, Memory::*},
    UI::WindowsAndMessaging::*,
};

const MAX_JSON: usize = 32 * 1024 * 1024;
const MAX_PNG: usize = 16 * 1024 * 1024;
const MAX_PIXELS: usize = 24_000_000;
const TEXT: u32 = 13;
const BITMAP: u32 = 2;
const DIB: u32 = 8;
const DIBV5: u32 = 17;
const FILES: u32 = 15;
const UNAVAILABLE: &str = "DESKTOP_CLIPBOARD_UNAVAILABLE";
const CHANGED: &str = "DESKTOP_CLIPBOARD_CHANGED";
const INVALID: &str = "CLIPBOARD_UNSUPPORTED";
const LARGE: &str = "CLIPBOARD_TOO_LONG";
const FAILED: &str = "DESKTOP_CLIPBOARD_WRITE_FAILED";
type Result<T> = std::result::Result<T, &'static str>;

fn version() -> Result<String> {
    super::clipboard_counter()
        .map(|v| v.to_string())
        .map_err(|_| UNAVAILABLE)
}

fn format(name: &str) -> Result<u32> {
    let id = unsafe {
        RegisterClipboardFormatW(name.encode_utf16().chain([0]).collect::<Vec<_>>().as_ptr())
    };
    if id == 0 {
        Err(UNAVAILABLE)
    } else {
        Ok(id)
    }
}

fn with_clipboard<T>(body: impl FnOnce() -> Result<T>) -> Result<T> {
    with_clipboard_then(body, |_, value| Ok(value))
}

fn with_clipboard_then<T, U>(
    body: impl FnOnce() -> Result<T>,
    closed: impl FnOnce(HWND, T) -> Result<U>,
) -> Result<U> {
    unsafe {
        let hwnd = CreateWindowExW(
            0,
            windows_sys::w!("STATIC"),
            null(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            null_mut(),
            null_mut(),
            null(),
        );
        if hwnd.is_null() {
            return Err(UNAVAILABLE);
        }
        let result = if OpenClipboard(hwnd) == 0 {
            Err(UNAVAILABLE)
        } else {
            let result = body();
            CloseClipboard();
            result.and_then(|value| closed(hwnd, value))
        };
        DestroyWindow(hwnd);
        result
    }
}

fn owned_version(hwnd: HWND) -> Result<String> {
    let settled = version()?;
    if unsafe { GetClipboardOwner() } != hwnd {
        return Err(CHANGED);
    }
    Ok(settled)
}

fn has(id: u32) -> bool {
    unsafe { IsClipboardFormatAvailable(id) != 0 }
}

fn allows_sharing(value: &[u8]) -> bool {
    value.get(..4).is_some_and(|flag| flag.iter().any(|byte| *byte != 0))
}

fn concealed() -> Result<bool> {
    if has(format("ExcludeClipboardContentFromMonitorProcessing")?) {
        return Ok(true);
    }
    for name in ["CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"] {
        let id = format(name)?;
        if has(id) && !allows_sharing(&data(id, 64).unwrap_or_default()) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn bitmap_format() -> Option<u32> {
    let mut id = 0;
    loop {
        id = unsafe { EnumClipboardFormats(id) };
        match id {
            0 => return None,
            DIBV5 => return Some(DIBV5),
            BITMAP | DIB => return has(DIB).then_some(DIB),
            _ => (),
        }
    }
}

fn data(id: u32, limit: usize) -> Result<Vec<u8>> {
    unsafe {
        let handle = GetClipboardData(id);
        if handle.is_null() {
            return Err(INVALID);
        }
        let size = GlobalSize(handle);
        if size > limit {
            return Err(LARGE);
        }
        let ptr = GlobalLock(handle);
        if ptr.is_null() {
            return Err(INVALID);
        }
        let bytes = std::slice::from_raw_parts(ptr as *const u8, size).to_vec();
        GlobalUnlock(handle);
        Ok(bytes)
    }
}

struct Block(u32, HGLOBAL);

impl Drop for Block {
    fn drop(&mut self) {
        if !self.1.is_null() {
            unsafe {
                GlobalFree(self.1);
            }
        }
    }
}

impl Block {
    fn new(id: u32, data: &[u8]) -> Result<Self> {
        unsafe {
            let block = Self(id, GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, data.len()));
            if block.1.is_null() {
                return Err(FAILED);
            }
            let ptr = GlobalLock(block.1);
            if ptr.is_null() {
                return Err(FAILED);
            }
            std::ptr::copy_nonoverlapping(data.as_ptr(), ptr.cast(), data.len());
            GlobalUnlock(block.1);
            Ok(block)
        }
    }
    fn publish(mut self) -> Result<()> {
        if unsafe { SetClipboardData(self.0, self.1) }.is_null() {
            return Err(FAILED);
        }
        self.1 = null_mut();
        Ok(())
    }
}

fn size(w: usize, h: usize) -> Result<usize> {
    if w == 0 || h == 0 || w > MAX_PIXELS / h {
        return Err(LARGE);
    }
    Ok(w * h)
}

fn png_to_dib(bytes: &[u8]) -> Result<Vec<u8>> {
    if bytes.len() > MAX_PNG {
        return Err(LARGE);
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let mut reader = decoder.read_info().map_err(|_| INVALID)?;
    let (w, h) = reader.info().size();
    let pixels = size(w as usize, h as usize)?;
    let mut buffer = vec![
        0;
        reader
            .output_buffer_size()
            .filter(|n| *n <= pixels * 4)
            .ok_or(LARGE)?
    ];
    let frame = reader.next_frame(&mut buffer).map_err(|_| INVALID)?;
    if (frame.width, frame.height) != (w, h) {
        return Err(INVALID);
    }
    let mut output = vec![0; 40];
    output[0] = 40;
    output[4..8].copy_from_slice(&w.to_le_bytes());
    output[8..12].copy_from_slice(&h.to_le_bytes());
    output[12] = 1;
    output[14] = 32;
    output.reserve(pixels * 4);
    let channels = frame.color_type.samples();
    for row in buffer.chunks_exact(w as usize * channels).rev() {
        for pixel in row.chunks_exact(channels) {
            let rgba = match pixel {
                [v] => [*v, *v, *v, 255],
                [v, a] => [*v, *v, *v, *a],
                [r, g, b] => [*b, *g, *r, 255],
                [r, g, b, a] => [*b, *g, *r, *a],
                _ => return Err(INVALID),
            };
            output.extend_from_slice(&rgba);
        }
    }
    Ok(output)
}

fn dib_to_png(bytes: &[u8], preserve_alpha: bool) -> Result<Vec<u8>> {
    if bytes.len() < 40 {
        return Err(INVALID);
    }
    let field = |at: usize| i32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
    let (header, w, h, bits, mode) = (field(0), field(4), field(8), field(12) >> 16, field(16));
    if !matches!(header, 40 | 108 | 124)
        || !matches!(bits, 24 | 32)
        || w <= 0
        || !matches!(mode, 0 | 3)
        || field(32) != 0
    {
        return Err(INVALID);
    }
    let top = h < 0;
    let (w, h) = (w as usize, h.unsigned_abs() as usize);
    let count = size(w, h)?;
    let channels = bits as usize / 8;
    let stride = (w * channels + 3) & !3;
    let mut offset = header as usize;
    if mode == 3 {
        if bytes.len() < 52
            || bits != 32
            || (field(40), field(44), field(48)) != (0xff0000, 0xff00, 0xff)
        {
            return Err(INVALID);
        }
        if header == 40 {
            offset += 12
        }
    }
    if bytes.len() < offset + stride * h {
        return Err(INVALID);
    }
    let alpha = channels == 4
        && (preserve_alpha
            || header >= 108
                && field(52) as u32 == 0xff000000
                && bytes[offset..offset + stride * h]
                    .chunks_exact(4)
                    .any(|pixel| pixel[3] != 0));
    let mut pixels = Vec::with_capacity(count * if alpha { 4 } else { 3 });
    for row in 0..h {
        let at = offset + stride * if top { row } else { h - row - 1 };
        for pixel in bytes[at..at + w * channels].chunks_exact(channels) {
            pixels.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
            if alpha {
                pixels.push(pixel[3]);
            }
        }
    }
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, w as u32, h as u32);
    encoder.set_color(if alpha {
        png::ColorType::Rgba
    } else {
        png::ColorType::Rgb
    });
    encoder
        .write_header()
        .map_err(|_| INVALID)?
        .write_image_data(&pixels)
        .map_err(|_| INVALID)?;
    if png.len() > MAX_PNG {
        return Err(LARGE);
    }
    Ok(png)
}

fn html_block(fragment: &str) -> String {
    let prefix = "<html><body><!--StartFragment-->";
    let suffix = "<!--EndFragment--></body></html>";
    let header = |start: usize| {
        format!("Version:0.9\r\nStartHTML:{:010}\r\nEndHTML:{:010}\r\nStartFragment:{:010}\r\nEndFragment:{:010}\r\n",start,start+prefix.len()+fragment.len()+suffix.len(),start+prefix.len(),start+prefix.len()+fragment.len())
    };
    format!("{}{prefix}{fragment}{suffix}\0", header(header(0).len()))
}

fn fragment(bytes: &[u8]) -> Result<&str> {
    let text = std::str::from_utf8(bytes).map_err(|_| INVALID)?;
    let offset = |key: &str| {
        text.lines()
            .take(12)
            .find_map(|line| line.strip_prefix(key)?.trim().parse::<usize>().ok())
            .ok_or(INVALID)
    };
    text.get(offset("StartFragment:")?..offset("EndFragment:")?)
        .ok_or(INVALID)
}

fn portable_rtf(bytes: &[u8]) -> Option<String> {
    let binary = |part: &[u8]| part.starts_with(b"\\bin") && part[4].is_ascii_digit();
    if bytes.windows(5).any(binary) {
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(text.into());
    }
    let contains = |key: &str| bytes.windows(key.len()).any(|part| part == key.as_bytes());
    let double_byte = [
        "\\ansicpg932",
        "\\ansicpg936",
        "\\ansicpg949",
        "\\ansicpg950",
        "\\fcharset128",
        "\\fcharset129",
        "\\fcharset134",
        "\\fcharset136",
    ]
    .iter()
    .any(|key| contains(key));
    let unpaired = bytes
        .split(u8::is_ascii)
        .any(|characters| characters.len() % 2 != 0);
    if double_byte && unpaired {
        return None;
    }
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        if byte.is_ascii() {
            text.push(char::from(*byte))
        } else {
            text.push_str(&format!("\\'{byte:02x}"))
        }
    }
    Some(text)
}

fn windows_lines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\n', "\r\n")
}

fn prepare(value: &Value) -> Result<Vec<Block>> {
    let mut blocks = Vec::new();
    let get = |k: &str| value.get(k).and_then(Value::as_str);
    if let Some(text) = get("text").or_else(|| get("url")) {
        let bytes = windows_lines(text)
            .encode_utf16()
            .chain([0])
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>();
        blocks.push(Block::new(TEXT, &bytes)?);
    }
    if let Some(html) = get("html") {
        blocks.push(Block::new(
            format("HTML Format")?,
            html_block(html).as_bytes(),
        )?)
    }
    if let Some(rtf) = get("rtf") {
        blocks.push(Block::new(
            format("Rich Text Format")?,
            format!("{rtf}\0").as_bytes(),
        )?)
    }
    if let Some(image) = get("png") {
        if image.len() > MAX_PNG.div_ceil(3) * 4 {
            return Err(LARGE);
        }
        let bytes = STANDARD.decode(image).map_err(|_| INVALID)?;
        let dib = png_to_dib(&bytes)?;
        blocks.push(Block::new(format("PNG")?, &dib_to_png(&dib, true)?)?);
        blocks.push(Block::new(DIB, &dib)?);
    }
    if blocks.is_empty() {
        return Err(INVALID);
    }
    Ok(blocks)
}

enum Image {
    Png(Vec<u8>),
    Dib(Vec<u8>),
}

fn snapshot(text_only: bool) -> Result<(Value, Option<Image>)> {
    let mut image = None;
    let mut value = json!({});
    let mut remaining = MAX_JSON;
    let mut file = has(FILES);
    for name in [
        "FileGroupDescriptor",
        "FileGroupDescriptorW",
        "FileContents",
        "text/uri-list",
        "FileName",
        "FileNameW",
    ] {
        file |= has(format(name)?);
    }
    if !file && has(TEXT) {
        let bytes = data(TEXT, if text_only { 32784 } else { MAX_JSON * 2 + 16 })?;
        let units = bytes
            .chunks_exact(2)
            .map(|p| u16::from_le_bytes([p[0], p[1]]))
            .take_while(|u| *u != 0)
            .collect::<Vec<_>>();
        if !units.is_empty() {
            remaining = remaining.checked_sub(units.len()).ok_or(LARGE)?;
            value["text"] = String::from_utf16(&units).map_err(|_| INVALID)?.into()
        }
    }
    if !text_only {
        if !file {
            for (key, name) in [("html", "HTML Format"), ("rtf", "Rich Text Format")] {
                let id = format(name)?;
                if !has(id) {
                    continue;
                }
                let bytes = data(id, remaining * 3 + 1024)?;
                let bytes = bytes.split(|byte| *byte == 0).next().ok_or(INVALID)?;
                let text = if key == "html" {
                    fragment(bytes).ok().map(String::from)
                } else {
                    portable_rtf(bytes)
                };
                if let Some(text) = text.filter(|text| !text.is_empty()) {
                    remaining = remaining
                        .checked_sub(text.encode_utf16().count())
                        .ok_or(LARGE)?;
                    value[key] = text.into()
                }
            }
        }
        let png = format("PNG")?;
        if has(png) {
            image = Some(Image::Png(data(png, MAX_PNG)?));
        } else if let Some(id) = bitmap_format() {
            image = Some(Image::Dib(data(id, MAX_PIXELS * 4 + 1024)?));
        }
    }
    if image.is_none() && value == json!({}) {
        return Err(if unsafe { CountClipboardFormats() } == 0 {
            "CLIPBOARD_EMPTY"
        } else {
            INVALID
        });
    }
    Ok((value, image))
}

fn transfer() -> Result<Value> {
    let mut input = io::stdin().lock();
    let mut line = Vec::new();
    input
        .by_ref()
        .take((MAX_JSON * 3 + 1024) as u64)
        .read_until(b'\n', &mut line)
        .map_err(|_| UNAVAILABLE)?;
    if line.last() != Some(&b'\n') {
        return Err(LARGE);
    }
    let request: Value = serde_json::from_slice(&line).map_err(|_| INVALID)?;
    drop(line);
    let current = version()?;
    if request["version"].as_str().is_some_and(|v| v != current) {
        return Err(CHANGED);
    }
    let text_only = request["textOnly"] == true;
    let mut selected = None;
    if request["selection"] == true {
        match super::selection::read(!text_only) {
            Ok(text) if !text.is_empty() => {
                if !text_only {
                    return Ok(json!({"text":text}));
                }
                selected = Some(json!({"text":text}));
            }
            Err(super::selection::SelectionError::Protected) => {
                return Err("DESKTOP_CLIPBOARD_COPY_FAILED")
            }
            Err(super::selection::SelectionError::TooLong) => return Err(LARGE),
            _ => (),
        }
    }
    let blocks = match selected.as_ref().or_else(|| request.get("content")) {
        Some(value) => Some(prepare(value)?),
        None if request["clear"] == true => Some(Vec::new()),
        None => None,
    };
    if let Some(blocks) = blocks {
        if !super::write_line("commit") {
            return Err(UNAVAILABLE);
        }
        let mut commit = [0; 3];
        input.read_exact(&mut commit).map_err(|_| UNAVAILABLE)?;
        if &commit != b"ok\n" {
            return Err(UNAVAILABLE);
        }
        return with_clipboard_then(
            || {
                if version()? != current {
                    return Err(CHANGED);
                }
                if unsafe { EmptyClipboard() } == 0 {
                    return Err(FAILED);
                }
                for block in blocks {
                    block.publish()?
                }
                Ok(())
            },
            |hwnd, ()| match selected {
                Some(value) => Ok(value),
                None => Ok(json!({"version":owned_version(hwnd)?})),
            },
        );
    }
    let (mut value, image) = with_clipboard(|| {
        if version()? != current {
            return Err(CHANGED);
        }
        if request["sync"] == true && concealed()? {
            return Err(INVALID);
        }
        let result = snapshot(text_only)?;
        if version()? != current {
            return Err(CHANGED);
        }
        Ok(result)
    })?;
    if let Some(image) = image {
        let png = match image {
            Image::Png(raw) => png_to_dib(&raw).and_then(|dib| dib_to_png(&dib, true)),
            Image::Dib(dib) => dib_to_png(&dib, false),
        };
        match png {
            Ok(bytes) => value["png"] = STANDARD.encode(bytes).into(),
            Err(INVALID) if value != json!({}) => (),
            Err(error) => return Err(error),
        }
        if version()? != current {
            return Err(CHANGED);
        }
    }
    Ok(value)
}

pub fn run() {
    if !super::write_line("clipboard-v1") {
        return;
    }
    let reply = transfer().unwrap_or_else(|error| json!({"error":error}));
    let mut line = reply.to_string();
    if line.encode_utf16().count() > MAX_JSON {
        line = json!({"error":LARGE}).to_string()
    }
    let _ = super::write_line(&line);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn html_uses_byte_offsets() {
        let value = "<b>\u{4e2d}\u{1f600}</b>";
        assert_eq!(fragment(html_block(value).as_bytes()).unwrap(), value);
        assert!(fragment(b"StartFragment:88\nEndFragment:99\n").is_err());
    }
    #[test]
    fn sharing_needs_an_explicit_nonzero_flag() {
        assert!(allows_sharing(&1u32.to_le_bytes()));
        assert!(!allows_sharing(&0u32.to_le_bytes()));
        assert!(!allows_sharing(&[1]));
        assert!(!allows_sharing(&[]));
    }
    #[test]
    fn text_uses_windows_line_endings_once() {
        assert_eq!(
            windows_lines("\u{4e00}\n\u{4e8c}\r\n\n\u{1f600}\r"),
            "\u{4e00}\r\n\u{4e8c}\r\n\r\n\u{1f600}\r"
        );
    }
    #[test]
    fn native_rtf_bytes_stay_portable_or_are_omitted() {
        assert_eq!(
            portable_rtf(b"{\\rtf1\\ansi\\ansicpg1252 caf\xe9 \\'e9}").unwrap(),
            "{\\rtf1\\ansi\\ansicpg1252 caf\\'e9 \\'e9}"
        );
        assert_eq!(
            portable_rtf(b"{\\rtf1\\ansicpg936 \xd6\xd0}").unwrap(),
            "{\\rtf1\\ansicpg936 \\'d6\\'d0}"
        );
        assert_eq!(portable_rtf("{\\rtf1 \u{4e2d}}".as_bytes()).unwrap(), "{\\rtf1 \u{4e2d}}");
        assert_eq!(portable_rtf(b"{\\rtf1\\ansicpg936 \x95\\}"), None);
        assert_eq!(portable_rtf(b"{\\rtf1{\\pict\\bin2 ab}}"), None);
        assert!(portable_rtf(b"{\\rtf1\\binfsxn15 \xe9}").is_some());
    }
    #[test]
    fn explicit_alpha_mask_survives_but_unused_alpha_stays_opaque() {
        let mut dib = vec![0; 132];
        dib[0] = 124;
        dib[4] = 1;
        dib[8] = 2;
        dib[12] = 1;
        dib[14] = 32;
        dib[16] = 3;
        dib[40..56].copy_from_slice(&[0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 255]);
        dib[124..].copy_from_slice(&[1, 2, 3, 0, 4, 5, 6, 120]);
        let pixels = |dib: &[u8]| png_to_dib(&dib_to_png(dib, false).unwrap()).unwrap()[40..].to_vec();
        assert_eq!(pixels(&dib), [1, 2, 3, 0, 4, 5, 6, 120]);
        dib[131] = 0;
        assert_eq!(pixels(&dib), [1, 2, 3, 255, 4, 5, 6, 255]);
        dib[131] = 120;
        dib[55] = 0;
        assert_eq!(pixels(&dib), [1, 2, 3, 255, 4, 5, 6, 255]);
    }
    #[test]
    fn image_roundtrip_and_bounds() {
        let mut dib = vec![0; 48];
        dib[0] = 40;
        dib[4] = 1;
        dib[8] = 2;
        dib[12] = 1;
        dib[14] = 32;
        dib[40..].copy_from_slice(&[1, 2, 3, 255, 4, 5, 6, 255]);
        assert_eq!(png_to_dib(&dib_to_png(&dib, false).unwrap()).unwrap(), dib);
        dib[43] = 120;
        assert_eq!(png_to_dib(&dib_to_png(&dib, true).unwrap()).unwrap(), dib);
        assert!(dib_to_png(&dib[..45], false).is_err());
        dib[4..8].copy_from_slice(&i32::MAX.to_le_bytes());
        assert_eq!(dib_to_png(&dib, false), Err(LARGE));
        assert_eq!(png_to_dib(b"invalid"), Err(INVALID));
    }
}

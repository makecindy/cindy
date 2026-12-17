use napi::{Env, JsObject};
use napi_derive::napi;
use std::{
    mem::ManuallyDrop,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use windows::{
    core::{Interface, HRESULT, PCWSTR},
    Win32::{
        Foundation::{CloseHandle, BOOL, HANDLE, RECT, S_OK},
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1},
            Direct3D11::*,
            Dxgi::{Common::*, *},
        },
        System::{
            Performance::{QueryPerformanceCounter, QueryPerformanceFrequency},
            SystemInformation::GetSystemTimePreciseAsFileTime,
        },
    },
};

const SLOTS: usize = 4;
const SLOT_WAIT_MS: u32 = 100;
const PENDING_POLL_MS: u32 = 2;
const OUTPUT_COLOR_SPACE_BT709_STUDIO: u32 = (1 << 2) | (1 << 4);

fn failure(stage: &str, error: impl std::fmt::Display) -> napi::Error {
    napi::Error::from_reason(format!("DESKTOP_GPU_CAPTURE_UNAVAILABLE:{stage}:{error}"))
}

fn even_scaled(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
    let edge = width.max(height);
    let (w, h) = if max_edge == 0 || edge <= max_edge {
        (width, height)
    } else {
        let scale = max_edge as f64 / edge as f64;
        (
            (width as f64 * scale).round() as u32,
            (height as f64 * scale).round() as u32,
        )
    };
    ((w.max(2)) & !1, (h.max(2)) & !1)
}

struct Clock {
    frequency: i64,
    origin_counter: i64,
    origin_epoch_us: f64,
}

impl Clock {
    fn new() -> Self {
        let mut frequency = 0;
        let mut counter = 0;
        unsafe {
            let _ = QueryPerformanceFrequency(&mut frequency);
            let _ = QueryPerformanceCounter(&mut counter);
        }
        Self {
            frequency: frequency.max(1),
            origin_counter: counter,
            origin_epoch_us: epoch_us(),
        }
    }

    fn epoch_of(&self, counter: i64) -> f64 {
        self.origin_epoch_us
            + (counter - self.origin_counter) as f64 * 1_000_000.0 / self.frequency as f64
    }
}

fn epoch_us() -> f64 {
    let time = unsafe { GetSystemTimePreciseAsFileTime() };
    let ticks = ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64;
    (ticks.saturating_sub(116_444_736_000_000_000)) as f64 / 10.0
}

#[derive(Default)]
struct Pointer {
    visible: bool,
    x: i32,
    y: i32,
    kind: u32,
    width: u32,
    height: u32,
    pitch: u32,
    shape: Vec<u8>,
}

#[derive(Debug, PartialEq)]
struct PointerRegion {
    left: u32,
    top: u32,
    width: u32,
    height: u32,
    shape_x: u32,
    shape_y: u32,
}

const POINTER_MONOCHROME: u32 = 1;
const POINTER_COLOR: u32 = 2;
const POINTER_MASKED_COLOR: u32 = 4;

impl Pointer {
    fn update(
        &mut self,
        duplication: &IDXGIOutputDuplication,
        info: &DXGI_OUTDUPL_FRAME_INFO,
    ) -> bool {
        let mut changed = false;
        if info.LastMouseUpdateTime != 0 {
            let visible = info.PointerPosition.Visible.as_bool();
            let (x, y) = (
                info.PointerPosition.Position.x,
                info.PointerPosition.Position.y,
            );
            changed |= visible != self.visible || (visible && (x, y) != (self.x, self.y));
            self.visible = visible;
            if visible {
                self.x = x;
                self.y = y;
            }
        }
        if info.PointerShapeBufferSize > 0 {
            let mut buffer = vec![0u8; info.PointerShapeBufferSize as usize];
            let mut required = 0;
            let mut shape = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
            let read = unsafe {
                duplication.GetFramePointerShape(
                    buffer.len() as u32,
                    buffer.as_mut_ptr().cast(),
                    &mut required,
                    &mut shape,
                )
            };
            if read.is_ok() {
                self.kind = shape.Type;
                self.width = shape.Width;
                self.height = shape.Height;
                self.pitch = shape.Pitch;
                self.shape = buffer;
                changed = true;
            }
        }
        changed
    }

    fn shape_height(&self) -> u32 {
        if self.kind == POINTER_MONOCHROME {
            self.height / 2
        } else {
            self.height
        }
    }

    fn region(&self, screen_width: u32, screen_height: u32) -> Option<PointerRegion> {
        if !self.visible || self.shape.is_empty() || self.width == 0 {
            return None;
        }
        let height = self.shape_height() as i64;
        let left = (self.x as i64).max(0);
        let top = (self.y as i64).max(0);
        let right = (self.x as i64 + self.width as i64).min(screen_width as i64);
        let bottom = (self.y as i64 + height).min(screen_height as i64);
        if right <= left || bottom <= top {
            return None;
        }
        Some(PointerRegion {
            left: left as u32,
            top: top as u32,
            width: (right - left) as u32,
            height: (bottom - top) as u32,
            shape_x: (left - self.x as i64) as u32,
            shape_y: (top - self.y as i64) as u32,
        })
    }

    fn blend(&self, pixels: &mut [u8], row_pitch: usize, region: &PointerRegion) {
        let pitch = self.pitch as usize;
        let mask_offset = self.shape_height() as usize * pitch;
        for row in 0..region.height as usize {
            let sy = region.shape_y as usize + row;
            for column in 0..region.width as usize {
                let sx = region.shape_x as usize + column;
                let at = row * row_pitch + column * 4;
                let Some(dst) = pixels.get_mut(at..at + 3) else {
                    continue;
                };
                match self.kind {
                    POINTER_MONOCHROME => {
                        let bit = 0x80u8 >> (sx % 8);
                        let and = self
                            .shape
                            .get(sy * pitch + sx / 8)
                            .map_or(true, |b| b & bit != 0);
                        let xor = self
                            .shape
                            .get(mask_offset + sy * pitch + sx / 8)
                            .map_or(false, |b| b & bit != 0);
                        for channel in dst.iter_mut() {
                            let kept = if and { *channel } else { 0 };
                            *channel = if xor { !kept } else { kept };
                        }
                    }
                    POINTER_COLOR | POINTER_MASKED_COLOR => {
                        let Some(src) =
                            self.shape.get(sy * pitch + sx * 4..sy * pitch + sx * 4 + 4)
                        else {
                            continue;
                        };
                        if self.kind == POINTER_MASKED_COLOR {
                            for (channel, value) in dst.iter_mut().zip(src) {
                                *channel = if src[3] == 0 {
                                    *value
                                } else {
                                    *channel ^ value
                                };
                            }
                        } else {
                            let alpha = src[3] as u32;
                            for (channel, value) in dst.iter_mut().zip(src) {
                                *channel = ((*value as u32 * alpha
                                    + *channel as u32 * (255 - alpha)
                                    + 127)
                                    / 255) as u8;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

struct Slot {
    mutex: IDXGIKeyedMutex,
    view: ID3D11VideoProcessorOutputView,
    handle: HANDLE,
    _texture: ID3D11Texture2D,
}

fn require_slot_ownership(status: HRESULT) -> napi::Result<()> {
    if status != S_OK {
        return Err(failure("slot-sync", status));
    }
    Ok(())
}

impl Slot {
    fn acquire(&self) -> napi::Result<()> {
        let status =
            unsafe { (self.mutex.vtable().AcquireSync)(self.mutex.as_raw(), 0, SLOT_WAIT_MS) };
        require_slot_ownership(status)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.handle);
        }
    }
}

struct PointerScratch {
    staging: ID3D11Texture2D,
    background: ID3D11Texture2D,
    width: u32,
    height: u32,
}

impl PointerRegion {
    fn bounds(&self, left: u32, top: u32) -> D3D11_BOX {
        D3D11_BOX {
            left,
            top,
            front: 0,
            right: left + self.width,
            bottom: top + self.height,
            back: 1,
        }
    }
}

struct Session {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    video_context: ID3D11VideoContext,
    output: IDXGIOutput1,
    duplication: Option<IDXGIOutputDuplication>,
    source: ID3D11Texture2D,
    input: ID3D11VideoProcessorInputView,
    processor: ID3D11VideoProcessor,
    slots: Vec<Slot>,
    slots_source_size: (u32, u32),
    next_slot: usize,
    pointer: Pointer,
    pointer_scratch: Option<PointerScratch>,
    draw_pointer: bool,
    primed: bool,
    pending: Option<(f64, f64)>,
    sample: Option<(ID3D11Texture2D, u32, u32)>,
    clock: Clock,
}

unsafe impl Send for Session {}

fn contains(rect: &RECT, x: i32, y: i32) -> bool {
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
}

fn texture(
    device: &ID3D11Device,
    desc: &D3D11_TEXTURE2D_DESC,
) -> windows::core::Result<ID3D11Texture2D> {
    let mut texture = None;
    unsafe { device.CreateTexture2D(desc, None, Some(&mut texture))? };
    texture.ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))
}

fn duplicate(
    output: &IDXGIOutput1,
    device: &ID3D11Device,
) -> windows::core::Result<IDXGIOutputDuplication> {
    unsafe {
        if let Ok(output5) = output.cast::<IDXGIOutput5>() {
            if let Ok(duplication) =
                output5.DuplicateOutput1(device, 0, &[DXGI_FORMAT_B8G8R8A8_UNORM])
            {
                return Ok(duplication);
            }
        }
        output.DuplicateOutput(device)
    }
}

#[napi(object)]
pub struct GpuCaptureOptions {
    pub x: i32,
    pub y: i32,
    pub max_edge: u32,
    pub sample_x: Option<u32>,
    pub sample_y: Option<u32>,
    pub draw_pointer: Option<bool>,
}

#[napi(object)]
#[derive(Clone)]
pub struct GpuCaptureInfo {
    pub left: i32,
    pub top: i32,
    pub source_width: u32,
    pub source_height: u32,
    pub width: u32,
    pub height: u32,
    pub adapter: String,
    pub vendor_id: u32,
    pub device_id: u32,
    pub luid_low: u32,
    pub luid_high: i32,
}

#[napi(object)]
pub struct GpuCaptureFrame {
    pub slot: u32,
    pub handle: i64,
    pub width: u32,
    pub height: u32,
    pub present_us: f64,
    pub acquired_us: f64,
    pub ready_us: f64,
    pub sample: Option<Vec<u32>>,
}

impl Session {
    fn open(options: &GpuCaptureOptions) -> napi::Result<(Self, GpuCaptureInfo)> {
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1().map_err(|e| failure("factory", e))?;
            let mut chosen = None;
            'adapters: for a in 0.. {
                let Ok(adapter) = factory.EnumAdapters1(a) else {
                    break;
                };
                for o in 0.. {
                    let Ok(output) = adapter.EnumOutputs(o) else {
                        break;
                    };
                    let Ok(desc) = output.GetDesc() else { continue };
                    if desc.AttachedToDesktop.as_bool()
                        && contains(&desc.DesktopCoordinates, options.x, options.y)
                    {
                        chosen = Some((adapter, output, desc));
                        break 'adapters;
                    }
                }
            }
            let (adapter, output, desc) = chosen.ok_or_else(|| failure("output", "none"))?;
            if desc.Rotation != DXGI_MODE_ROTATION_IDENTITY
                && desc.Rotation != DXGI_MODE_ROTATION_UNSPECIFIED
            {
                return Err(failure("output", "rotated"));
            }
            let adapter_desc = adapter.GetDesc1().map_err(|e| failure("adapter", e))?;
            let mut device = None;
            let mut context = None;
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                None,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0]),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .map_err(|e| failure("device", e))?;
            let device: ID3D11Device = device.ok_or_else(|| failure("device", "null"))?;
            let context: ID3D11DeviceContext = context.ok_or_else(|| failure("context", "null"))?;
            let video: ID3D11VideoDevice = device.cast().map_err(|e| failure("video-device", e))?;
            let video_context: ID3D11VideoContext =
                context.cast().map_err(|e| failure("video-context", e))?;
            let output: IDXGIOutput1 = output.cast().map_err(|e| failure("output1", e))?;
            let duplication = duplicate(&output, &device).map_err(|e| failure("duplicate", e))?;

            let rect = desc.DesktopCoordinates;
            let source_width = (rect.right - rect.left) as u32;
            let source_height = (rect.bottom - rect.top) as u32;
            let (width, height) = even_scaled(source_width, source_height, options.max_edge);

            let source = texture(
                &device,
                &D3D11_TEXTURE2D_DESC {
                    Width: source_width,
                    Height: source_height,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                    CPUAccessFlags: 0,
                    MiscFlags: 0,
                },
            )
            .map_err(|e| failure("source", e))?;
            let rate = DXGI_RATIONAL {
                Numerator: 60,
                Denominator: 1,
            };
            let enumerator = video
                .CreateVideoProcessorEnumerator(&D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                    InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    InputFrameRate: rate,
                    InputWidth: source_width,
                    InputHeight: source_height,
                    OutputFrameRate: rate,
                    OutputWidth: width,
                    OutputHeight: height,
                    Usage: D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
                })
                .map_err(|e| failure("enumerator", e))?;
            let processor = video
                .CreateVideoProcessor(&enumerator, 0)
                .map_err(|e| failure("processor", e))?;
            let mut input = None;
            video
                .CreateVideoProcessorInputView(
                    &source,
                    &enumerator,
                    &D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                        FourCC: 0,
                        ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                        Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                            Texture2D: D3D11_TEX2D_VPIV {
                                MipSlice: 0,
                                ArraySlice: 0,
                            },
                        },
                    },
                    Some(&mut input),
                )
                .map_err(|e| failure("input-view", e))?;
            let input = input.ok_or_else(|| failure("input-view", "null"))?;

            video_context.VideoProcessorSetStreamFrameFormat(
                &processor,
                0,
                D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            );
            video_context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, BOOL(0));
            video_context.VideoProcessorSetStreamColorSpace(
                &processor,
                0,
                &D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: 0 },
            );
            video_context.VideoProcessorSetOutputColorSpace(
                &processor,
                &D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                    _bitfield: OUTPUT_COLOR_SPACE_BT709_STUDIO,
                },
            );

            let mut slots = Vec::with_capacity(SLOTS);
            for _ in 0..SLOTS {
                let slot_texture = texture(
                    &device,
                    &D3D11_TEXTURE2D_DESC {
                        Width: width,
                        Height: height,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_NV12,
                        SampleDesc: DXGI_SAMPLE_DESC {
                            Count: 1,
                            Quality: 0,
                        },
                        Usage: D3D11_USAGE_DEFAULT,
                        BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0)
                            as u32,
                        CPUAccessFlags: 0,
                        MiscFlags: (D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0
                            | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX.0)
                            as u32,
                    },
                )
                .map_err(|e| failure("slot", e))?;
                let mut view = None;
                video
                    .CreateVideoProcessorOutputView(
                        &slot_texture,
                        &enumerator,
                        &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                            Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                                Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
                            },
                        },
                        Some(&mut view),
                    )
                    .map_err(|e| failure("output-view", e))?;
                let view = view.ok_or_else(|| failure("output-view", "null"))?;
                let mutex: IDXGIKeyedMutex =
                    slot_texture.cast().map_err(|e| failure("keyed-mutex", e))?;
                let handle = slot_texture
                    .cast::<IDXGIResource1>()
                    .and_then(|resource| {
                        resource.CreateSharedHandle(
                            None,
                            DXGI_SHARED_RESOURCE_READ.0 | DXGI_SHARED_RESOURCE_WRITE.0,
                            PCWSTR::null(),
                        )
                    })
                    .map_err(|e| failure("shared-handle", e))?;
                slots.push(Slot {
                    mutex,
                    view,
                    handle,
                    _texture: slot_texture,
                });
            }

            let sample = match (options.sample_x, options.sample_y) {
                (Some(x), Some(y)) if x < source_width && y < source_height => Some((
                    texture(
                        &device,
                        &D3D11_TEXTURE2D_DESC {
                            Width: 1,
                            Height: 1,
                            MipLevels: 1,
                            ArraySize: 1,
                            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                            SampleDesc: DXGI_SAMPLE_DESC {
                                Count: 1,
                                Quality: 0,
                            },
                            Usage: D3D11_USAGE_STAGING,
                            BindFlags: 0,
                            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                            MiscFlags: 0,
                        },
                    )
                    .map_err(|e| failure("sample", e))?,
                    x,
                    y,
                )),
                _ => None,
            };

            let name_len = adapter_desc
                .Description
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(adapter_desc.Description.len());
            let info = GpuCaptureInfo {
                left: rect.left,
                top: rect.top,
                source_width,
                source_height,
                width,
                height,
                adapter: String::from_utf16_lossy(&adapter_desc.Description[..name_len]),
                vendor_id: adapter_desc.VendorId,
                device_id: adapter_desc.DeviceId,
                luid_low: adapter_desc.AdapterLuid.LowPart,
                luid_high: adapter_desc.AdapterLuid.HighPart,
            };
            Ok((
                Self {
                    device,
                    context,
                    video_context,
                    output,
                    duplication: Some(duplication),
                    source,
                    input,
                    processor,
                    slots,
                    slots_source_size: (source_width, source_height),
                    next_slot: 0,
                    pointer: Pointer::default(),
                    pointer_scratch: None,
                    draw_pointer: options.draw_pointer.unwrap_or(true),
                    primed: false,
                    pending: None,
                    sample,
                    clock: Clock::new(),
                },
                info,
            ))
        }
    }

    fn acquire(&mut self, wait_ms: u32, recreated: &mut bool) -> napi::Result<bool> {
        loop {
            if self.duplication.is_none() {
                if *recreated {
                    return Err(failure("duplicate", "lost"));
                }
                *recreated = true;
                self.duplication = Some(
                    duplicate(&self.output, &self.device).map_err(|e| failure("duplicate", e))?,
                );
                self.primed = false;
            }
            let duplication = self
                .duplication
                .clone()
                .ok_or_else(|| failure("duplicate", "none"))?;
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            match unsafe { duplication.AcquireNextFrame(wait_ms, &mut info, &mut resource) } {
                Ok(()) => {}
                Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(false),
                Err(error) if error.code() == DXGI_ERROR_ACCESS_LOST => {
                    self.duplication = None;
                    continue;
                }
                Err(error) => return Err(failure("acquire", error)),
            }
            let acquired_us = epoch_us();
            let pointer_changed = self.pointer.update(&duplication, &info);
            let image = info.LastPresentTime != 0 || !self.primed;
            if !image && !(pointer_changed && self.draw_pointer) {
                unsafe {
                    let _ = duplication.ReleaseFrame();
                }
                return Ok(false);
            }
            if !image {
                unsafe {
                    let _ = duplication.ReleaseFrame();
                }
                let present_us = self.clock.epoch_of(info.LastMouseUpdateTime);
                if self.pending.is_none() {
                    self.pending = Some((present_us, acquired_us));
                }
                return Ok(true);
            }
            let copied = resource
                .ok_or_else(|| failure("acquire", "null"))
                .and_then(|resource| {
                    resource
                        .cast::<ID3D11Texture2D>()
                        .map_err(|e| failure("acquire", e))
                })
                .map(|desktop| unsafe { self.context.CopyResource(&self.source, &desktop) });
            unsafe {
                let _ = duplication.ReleaseFrame();
            }
            copied?;
            self.primed = true;
            let present_us = if info.LastPresentTime == 0 {
                acquired_us
            } else {
                self.clock.epoch_of(info.LastPresentTime)
            };
            self.pending = Some((present_us, acquired_us));
            return Ok(true);
        }
    }

    fn draw_pointer_shape(&mut self) -> Option<PointerRegion> {
        let (width, height) = self.slots_source_size;
        let region = self.pointer.region(width, height)?;
        if !matches!(&self.pointer_scratch, Some(s) if s.width >= region.width && s.height >= region.height)
        {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: region.width.max(64).next_power_of_two(),
                Height: region.height.max(64).next_power_of_two(),
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                ..Default::default()
            };
            self.pointer_scratch = Some(PointerScratch {
                width: desc.Width,
                height: desc.Height,
                background: texture(&self.device, &desc).ok()?,
                staging: texture(
                    &self.device,
                    &D3D11_TEXTURE2D_DESC {
                        Usage: D3D11_USAGE_STAGING,
                        CPUAccessFlags: (D3D11_CPU_ACCESS_READ.0 | D3D11_CPU_ACCESS_WRITE.0) as u32,
                        ..desc
                    },
                )
                .ok()?,
            });
        }
        let scratch = self.pointer_scratch.as_ref()?;
        let bounds = region.bounds(region.left, region.top);
        unsafe {
            for target in [&scratch.staging, &scratch.background] {
                self.context.CopySubresourceRegion(
                    target,
                    0,
                    0,
                    0,
                    0,
                    &self.source,
                    0,
                    Some(&bounds),
                );
            }
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(
                    &scratch.staging,
                    0,
                    D3D11_MAP_READ_WRITE,
                    0,
                    Some(&mut mapped),
                )
                .ok()?;
            let pixels = std::slice::from_raw_parts_mut(
                mapped.pData as *mut u8,
                mapped.RowPitch as usize * region.height as usize,
            );
            self.pointer
                .blend(pixels, mapped.RowPitch as usize, &region);
            self.context.Unmap(&scratch.staging, 0);
        }
        self.write_pointer_region(&scratch.staging, &region);
        Some(region)
    }

    fn write_pointer_region(&self, texture: &ID3D11Texture2D, region: &PointerRegion) {
        unsafe {
            self.context.CopySubresourceRegion(
                &self.source,
                0,
                region.left,
                region.top,
                0,
                texture,
                0,
                Some(&region.bounds(0, 0)),
            );
        }
    }

    fn free_slot(&self, busy: &[AtomicBool]) -> Option<usize> {
        (0..SLOTS)
            .map(|offset| (self.next_slot + offset) % SLOTS)
            .find(|&index| !busy[index].load(Ordering::SeqCst))
    }

    fn next(
        &mut self,
        timeout_ms: u32,
        busy: &[AtomicBool],
    ) -> napi::Result<Option<GpuCaptureFrame>> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms as u64);
        let mut recreated = false;
        loop {
            if let Some(times) = self.pending {
                if let Some(index) = self.free_slot(busy) {
                    self.pending = None;
                    return self.convert(index, times, busy).map(Some);
                }
            }
            let remaining = deadline
                .saturating_duration_since(Instant::now())
                .as_millis() as u32;
            let wait = if self.pending.is_some() {
                remaining.min(PENDING_POLL_MS)
            } else {
                remaining
            };
            let acquired = self.acquire(wait, &mut recreated)?;
            if !acquired && Instant::now() >= deadline {
                return Ok(None);
            }
        }
    }

    fn convert(
        &mut self,
        index: usize,
        (present_us, acquired_us): (f64, f64),
        busy: &[AtomicBool],
    ) -> napi::Result<GpuCaptureFrame> {
        self.next_slot = (index + 1) % SLOTS;
        self.slots[index].acquire()?;
        let region = if self.draw_pointer {
            self.draw_pointer_shape()
        } else {
            None
        };
        let slot = &self.slots[index];
        unsafe {
            let stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: BOOL(1),
                pInputSurface: ManuallyDrop::new(Some(self.input.clone())),
                ..Default::default()
            };
            let streams = [stream];
            let blit =
                self.video_context
                    .VideoProcessorBlt(&self.processor, &slot.view, 0, &streams);
            let [mut stream] = streams;
            ManuallyDrop::drop(&mut stream.pInputSurface);
            let released = slot.mutex.ReleaseSync(0);
            if let (Some(region), Some(scratch)) = (region, &self.pointer_scratch) {
                self.write_pointer_region(&scratch.background, &region);
            }
            blit.map_err(|e| failure("convert", e))?;
            released.map_err(|e| failure("slot-release", e))?;
        }
        let sample = self.sample.as_ref().map(|(staging, x, y)| unsafe {
            self.context.CopySubresourceRegion(
                staging,
                0,
                0,
                0,
                0,
                &self.source,
                0,
                Some(&D3D11_BOX {
                    left: *x,
                    top: *y,
                    front: 0,
                    right: x + 1,
                    bottom: y + 1,
                    back: 1,
                }),
            );
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            if self
                .context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .is_err()
            {
                return Vec::new();
            }
            let bgra = std::slice::from_raw_parts(mapped.pData as *const u8, 4);
            let rgb = vec![bgra[2] as u32, bgra[1] as u32, bgra[0] as u32];
            self.context.Unmap(staging, 0);
            rgb
        });
        unsafe { self.context.Flush() };
        busy[index].store(true, Ordering::SeqCst);
        Ok(GpuCaptureFrame {
            slot: index as u32,
            handle: slot.handle.0 as i64,
            width: 0,
            height: 0,
            present_us,
            acquired_us,
            ready_us: epoch_us(),
            sample,
        })
    }
}

fn read_session<T, R>(
    session: &Mutex<Option<T>>,
    closed: &AtomicBool,
    read: impl FnOnce(&mut T) -> napi::Result<R>,
) -> napi::Result<R> {
    let mut guard = session.lock().map_err(|e| failure("lock", e))?;
    if closed.load(Ordering::SeqCst) {
        guard.take();
        return Err(failure("closed", "closed"));
    }
    let result = read(guard.as_mut().ok_or_else(|| failure("closed", "closed"))?);
    if result.is_err() {
        guard.take();
    }
    drop(guard);
    if closed.load(Ordering::SeqCst) {
        session.lock().map_err(|e| failure("lock", e))?.take();
        return Err(failure("closed", "closed"));
    }
    result
}

struct GpuCapture {
    session: Mutex<Option<Session>>,
    busy: [AtomicBool; SLOTS],
    closed: AtomicBool,
    info: GpuCaptureInfo,
}

#[napi(namespace = "GpuCapture", js_name = "open")]
pub fn open_gpu_capture(env: Env, options: GpuCaptureOptions) -> napi::Result<JsObject> {
    env.execute_tokio_future(GpuCapture::open(options), GpuCapture::bind)
}

impl GpuCapture {
    async fn open(options: GpuCaptureOptions) -> napi::Result<Self> {
        tokio::task::spawn_blocking(move || {
            let (session, info) = Session::open(&options)?;
            Ok(Self {
                session: Mutex::new(Some(session)),
                busy: std::array::from_fn(|_| AtomicBool::new(false)),
                closed: AtomicBool::new(false),
                info,
            })
        })
        .await
        .map_err(|e| failure("join", e))?
    }

    fn bind(env: &mut Env, capture: Self) -> napi::Result<JsObject> {
        let mut object = env.create_object()?;
        let info = capture.info.clone();
        let capture = Arc::new(capture);
        let reader = capture.clone();
        let releaser = capture.clone();
        object.set_named_property(
            "info",
            env.create_function_from_closure("info", move |_| Ok(info.clone()))?,
        )?;
        object.set_named_property(
            "next",
            env.create_function_from_closure("next", move |ctx| {
                ctx.env
                    .spawn_future(reader.clone().next(ctx.get::<u32>(0)?))
            })?,
        )?;
        object.set_named_property(
            "release",
            env.create_function_from_closure("release", move |ctx| {
                releaser.release(ctx.get::<u32>(0)?);
                Ok(())
            })?,
        )?;
        object.set_named_property(
            "close",
            env.create_function_from_closure("close", move |_| {
                capture.close();
                Ok(())
            })?,
        )?;
        Ok(object)
    }

    async fn next(self: Arc<Self>, timeout_ms: u32) -> napi::Result<Option<GpuCaptureFrame>> {
        tokio::task::spawn_blocking(move || {
            let result = read_session(&self.session, &self.closed, |active| {
                active.next(timeout_ms, &self.busy)
            });
            result.map(|frame| {
                frame.map(|frame| GpuCaptureFrame {
                    width: self.info.width,
                    height: self.info.height,
                    ..frame
                })
            })
        })
        .await
        .map_err(|e| failure("join", e))?
    }

    fn release(&self, slot: u32) {
        if let Some(flag) = self.busy.get(slot as usize) {
            flag.store(false, Ordering::SeqCst);
        }
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.session.try_lock() {
            guard.take();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_during_read_releases_session_without_another_poll() {
        let session = Mutex::new(Some(42));
        let closed = AtomicBool::new(false);
        let result = read_session(&session, &closed, |_| {
            closed.store(true, Ordering::SeqCst);
            assert!(session.try_lock().is_err());
            Ok(1)
        });
        assert!(result.is_err());
        assert!(session.lock().unwrap().is_none());
    }

    fn pointer(kind: u32, width: u32, height: u32, pitch: u32, shape: Vec<u8>) -> Pointer {
        Pointer {
            visible: true,
            x: 0,
            y: 0,
            kind,
            width,
            height,
            pitch,
            shape,
        }
    }

    #[test]
    fn pointer_region_is_clipped_to_the_screen() {
        let mut arrow = pointer(POINTER_COLOR, 32, 32, 128, vec![0; 128 * 32]);
        arrow.x = -4;
        arrow.y = 1900;
        assert_eq!(
            arrow.region(1920, 1920),
            Some(PointerRegion {
                left: 0,
                top: 1900,
                width: 28,
                height: 20,
                shape_x: 4,
                shape_y: 0
            })
        );
        arrow.visible = false;
        assert_eq!(arrow.region(1920, 1920), None);
        let mono = pointer(POINTER_MONOCHROME, 8, 16, 1, vec![0; 16]);
        assert_eq!(mono.region(100, 100).map(|r| r.height), Some(8));
    }

    #[test]
    fn pointer_shapes_blend_like_the_system_cursor() {
        let region = PointerRegion {
            left: 0,
            top: 0,
            width: 2,
            height: 1,
            shape_x: 0,
            shape_y: 0,
        };
        let color = pointer(
            POINTER_COLOR,
            2,
            1,
            8,
            vec![255, 255, 255, 255, 0, 0, 255, 0],
        );
        let mut pixels = vec![10, 20, 30, 255, 10, 20, 30, 255];
        color.blend(&mut pixels, 8, &region);
        assert_eq!(pixels, vec![255, 255, 255, 255, 10, 20, 30, 255]);

        let masked = pointer(
            POINTER_MASKED_COLOR,
            2,
            1,
            8,
            vec![1, 2, 3, 0, 255, 255, 255, 255],
        );
        let mut pixels = vec![10, 20, 30, 255, 10, 20, 30, 255];
        masked.blend(&mut pixels, 8, &region);
        assert_eq!(pixels, vec![1, 2, 3, 255, 245, 235, 225, 255]);

        let mono = pointer(POINTER_MONOCHROME, 2, 2, 1, vec![0b0100_0000, 0b1100_0000]);
        let mut pixels = vec![10, 20, 30, 255, 10, 20, 30, 255];
        mono.blend(&mut pixels, 8, &region);
        assert_eq!(pixels, vec![255, 255, 255, 255, 245, 235, 225, 255]);
    }

    #[test]
    fn scaled_size_keeps_aspect_and_even_dimensions() {
        assert_eq!(even_scaled(3840, 2160, 1920), (1920, 1080));
        assert_eq!(even_scaled(2560, 1440, 0), (2560, 1440));
        assert_eq!(even_scaled(1366, 768, 1920), (1366, 768));
        assert_eq!(even_scaled(3000, 2000, 1001), (1000, 666));
    }

    #[test]
    fn primary_output_delivers_a_converted_shared_frame() {
        unsafe {
            windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(
                windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            );
        }
        let options = GpuCaptureOptions {
            x: 0,
            y: 0,
            max_edge: 1280,
            sample_x: Some(0),
            sample_y: Some(0),
            draw_pointer: None,
        };
        let (mut session, info) = Session::open(&options).expect("open");
        assert!(info.width <= 1280 && info.height <= 1280);
        assert_eq!(info.width % 2, 0);
        let busy: Vec<AtomicBool> = (0..SLOTS).map(|_| AtomicBool::new(false)).collect();
        let frame = session
            .next(2000, &busy)
            .expect("next")
            .expect("first frame");
        assert!(frame.handle != 0);
        assert_eq!(frame.sample.as_ref().map(Vec::len), Some(3));
        assert!(busy[frame.slot as usize].load(Ordering::SeqCst));
        assert!(frame.ready_us >= frame.acquired_us);
    }

    #[test]
    fn pointer_moves_and_visibility_restore_the_clean_desktop_between_conversions() {
        unsafe {
            windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(
                windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            );
        }
        let (mut session, info) = Session::open(&GpuCaptureOptions {
            x: 0,
            y: 0,
            max_edge: 8192,
            sample_x: Some(4),
            sample_y: Some(4),
            draw_pointer: Some(true),
        })
        .expect("open");
        let black = vec![0xff000000u32; (info.source_width * info.source_height) as usize];
        unsafe {
            session.context.UpdateSubresource(
                &session.source,
                0,
                None,
                black.as_ptr().cast(),
                info.source_width * 4,
                0,
            );
        }
        let readback = texture(
            &session.device,
            &D3D11_TEXTURE2D_DESC {
                Width: info.width,
                Height: info.height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                ..Default::default()
            },
        )
        .expect("readback");
        let busy: Vec<AtomicBool> = (0..SLOTS).map(|_| AtomicBool::new(false)).collect();
        session.pointer = pointer(POINTER_COLOR, 32, 32, 128, vec![255; 4096]);
        for (x, visible, expected) in [
            (-16, true, [true, false]),
            (16, true, [false, true]),
            (16, false, [false, false]),
            (0, true, [true, true]),
        ] {
            session.pointer.x = x;
            session.pointer.visible = visible;
            let frame = session.convert(0, (0., 0.), &busy).expect("convert");
            assert_eq!(frame.sample, Some(vec![0, 0, 0]));
            let slot = &session.slots[0];
            let actual = unsafe {
                slot.acquire().expect("lock");
                session.context.CopyResource(&readback, &slot._texture);
                slot.mutex.ReleaseSync(0).expect("unlock");
                let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                session
                    .context
                    .Map(&readback, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .expect("map");
                let row = (mapped.pData as *const u8).add(4 * mapped.RowPitch as usize);
                let result = [*row.add(4) > 128, *row.add(24) > 128];
                session.context.Unmap(&readback, 0);
                result
            };
            assert_eq!(actual, expected, "x={x}, visible={visible}");
            busy[0].store(false, Ordering::SeqCst);
        }
    }

    #[test]
    fn only_s_ok_grants_write_access_to_a_shared_texture() {
        use windows::Win32::Foundation::{E_FAIL, WAIT_ABANDONED, WAIT_TIMEOUT};
        assert!(require_slot_ownership(S_OK).is_ok());
        for status in [
            HRESULT(WAIT_ABANDONED.0 as i32),
            HRESULT(WAIT_TIMEOUT.0 as i32),
            E_FAIL,
        ] {
            assert!(require_slot_ownership(status).is_err());
        }
    }

    #[test]
    fn unavailable_slot_is_never_published_and_owns_its_handle() {
        let (mut session, _) = Session::open(&GpuCaptureOptions {
            x: 0,
            y: 0,
            max_edge: 640,
            sample_x: None,
            sample_y: None,
            draw_pointer: Some(false),
        })
        .expect("open");
        let index = session.slots.len() - 1;
        session.slots[index].acquire().expect("acquire");
        unsafe {
            session.slots[index]
                .mutex
                .ReleaseSync(1)
                .expect("change key")
        };
        let busy = [const { AtomicBool::new(false) }; SLOTS];
        let result = session.convert(index, (0., 0.), &busy);
        assert!(result.is_err());
        assert!(!busy[index].load(Ordering::SeqCst));
        let slot = session.slots.pop().unwrap();
        let handle = slot.handle;
        let mut flags = 0;
        unsafe {
            windows::Win32::Foundation::GetHandleInformation(handle, &mut flags).unwrap();
            drop(slot);
            assert!(windows::Win32::Foundation::GetHandleInformation(handle, &mut flags).is_err());
        }
    }

    #[test]
    fn exhausted_slots_hold_the_latest_image_until_one_is_released() {
        unsafe {
            windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(
                windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            );
        }
        let options = GpuCaptureOptions {
            x: 0,
            y: 0,
            max_edge: 640,
            sample_x: None,
            sample_y: None,
            draw_pointer: None,
        };
        let (mut session, _) = Session::open(&options).expect("open");
        let busy: Vec<AtomicBool> = (0..SLOTS).map(|_| AtomicBool::new(true)).collect();
        assert!(session.next(200, &busy).expect("next").is_none());
        assert!(session.pending.is_some());
        busy[2].store(false, Ordering::SeqCst);
        let frame = session
            .next(0, &busy)
            .expect("next")
            .expect("pending frame");
        assert_eq!(frame.slot, 2);
        assert!(session.pending.is_none());
    }
}

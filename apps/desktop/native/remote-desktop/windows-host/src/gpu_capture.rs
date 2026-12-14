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
    core::{Interface, PCWSTR},
    Win32::{
        Foundation::{CloseHandle, BOOL, HANDLE, RECT},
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

struct Slot {
    mutex: IDXGIKeyedMutex,
    view: ID3D11VideoProcessorOutputView,
    handle: HANDLE,
    _texture: ID3D11Texture2D,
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
    cursor: usize,
    primed: bool,
    sample: Option<(ID3D11Texture2D, u32, u32)>,
    clock: Clock,
}

unsafe impl Send for Session {}

impl Drop for Session {
    fn drop(&mut self) {
        for slot in &self.slots {
            unsafe {
                let _ = CloseHandle(slot.handle);
            }
        }
    }
}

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
                    cursor: 0,
                    primed: false,
                    sample,
                    clock: Clock::new(),
                },
                info,
            ))
        }
    }

    fn next(
        &mut self,
        timeout_ms: u32,
        busy: &[AtomicBool],
    ) -> napi::Result<Option<GpuCaptureFrame>> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms as u64);
        let mut recreated = false;
        loop {
            let remaining = deadline
                .saturating_duration_since(Instant::now())
                .as_millis() as u32;
            if self.duplication.is_none() {
                if recreated {
                    return Err(failure("duplicate", "lost"));
                }
                recreated = true;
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
            match unsafe { duplication.AcquireNextFrame(remaining, &mut info, &mut resource) } {
                Ok(()) => {}
                Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
                Err(error) if error.code() == DXGI_ERROR_ACCESS_LOST => {
                    self.duplication = None;
                    continue;
                }
                Err(error) => return Err(failure("acquire", error)),
            }
            let acquired_us = epoch_us();
            if info.LastPresentTime == 0 && self.primed {
                unsafe {
                    let _ = duplication.ReleaseFrame();
                }
                if Instant::now() >= deadline {
                    return Ok(None);
                }
                continue;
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
            let Some(index) = (0..SLOTS)
                .map(|offset| (self.cursor + offset) % SLOTS)
                .find(|&index| !busy[index].load(Ordering::SeqCst))
            else {
                return Err(failure("slots", "exhausted"));
            };
            self.cursor = (index + 1) % SLOTS;
            let slot = &self.slots[index];
            unsafe {
                slot.mutex
                    .AcquireSync(0, SLOT_WAIT_MS)
                    .map_err(|e| failure("slot-sync", e))?;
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
                let _ = slot.mutex.ReleaseSync(0);
                blit.map_err(|e| failure("convert", e))?;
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
            return Ok(Some(GpuCaptureFrame {
                slot: index as u32,
                handle: slot.handle.0 as i64,
                width: 0,
                height: 0,
                present_us,
                acquired_us,
                ready_us: epoch_us(),
                sample,
            }));
        }
    }
}

#[napi]
pub struct GpuCapture {
    session: Arc<Mutex<Option<Session>>>,
    busy: Arc<Vec<AtomicBool>>,
    closed: Arc<AtomicBool>,
    info: GpuCaptureInfo,
}

#[napi]
impl GpuCapture {
    #[napi(factory)]
    pub async fn open(options: GpuCaptureOptions) -> napi::Result<Self> {
        tokio::task::spawn_blocking(move || {
            let (session, info) = Session::open(&options)?;
            Ok(Self {
                session: Arc::new(Mutex::new(Some(session))),
                busy: Arc::new((0..SLOTS).map(|_| AtomicBool::new(false)).collect()),
                closed: Arc::new(AtomicBool::new(false)),
                info,
            })
        })
        .await
        .map_err(|e| failure("join", e))?
    }

    #[napi]
    pub fn info(&self) -> GpuCaptureInfo {
        self.info.clone()
    }

    #[napi]
    pub async fn next(&self, timeout_ms: u32) -> napi::Result<Option<GpuCaptureFrame>> {
        let session = self.session.clone();
        let busy = self.busy.clone();
        let closed = self.closed.clone();
        let (width, height) = (self.info.width, self.info.height);
        tokio::task::spawn_blocking(move || {
            let mut guard = session.lock().map_err(|e| failure("lock", e))?;
            if closed.load(Ordering::SeqCst) {
                guard.take();
                return Err(failure("closed", "closed"));
            }
            let session = guard.as_mut().ok_or_else(|| failure("closed", "closed"))?;
            let result = session.next(timeout_ms, &busy);
            if result.is_err() {
                guard.take();
            }
            result.map(|frame| {
                frame.map(|frame| GpuCaptureFrame {
                    width,
                    height,
                    ..frame
                })
            })
        })
        .await
        .map_err(|e| failure("join", e))?
    }

    #[napi]
    pub fn release(&self, slot: u32) {
        if let Some(flag) = self.busy.get(slot as usize) {
            flag.store(false, Ordering::SeqCst);
        }
    }

    #[napi]
    pub fn close(&self) {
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
}

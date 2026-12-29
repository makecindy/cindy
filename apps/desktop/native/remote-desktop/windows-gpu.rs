use std::mem::ManuallyDrop;
use windows::{
    core::Interface,
    Win32::{
        Foundation::{BOOL, RECT},
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1},
            Direct3D11::*,
            Dxgi::{Common::*, *},
        },
    },
};

const OUTPUT_COLOR_SPACE_BT709_STUDIO: u32 = (1 << 2) | (1 << 4);
type Failure = (&'static str, String);

fn failure(stage: &'static str, error: impl std::fmt::Display) -> Failure {
    (stage, error.to_string())
}

pub fn even_scaled(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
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

fn contains(rect: &RECT, x: i32, y: i32) -> bool {
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
}

pub fn texture(
    device: &ID3D11Device,
    desc: &D3D11_TEXTURE2D_DESC,
) -> windows::core::Result<ID3D11Texture2D> {
    let mut texture = None;
    unsafe { device.CreateTexture2D(desc, None, Some(&mut texture))? };
    texture.ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))
}

pub fn duplicate(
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

pub struct CapturePipeline {
    pub device: ID3D11Device,
    pub context: ID3D11DeviceContext,
    pub video_context: ID3D11VideoContext,
    pub output: IDXGIOutput1,
    pub duplication: IDXGIOutputDuplication,
    pub source: ID3D11Texture2D,
    pub input: ID3D11VideoProcessorInputView,
    pub processor: ID3D11VideoProcessor,
    pub video: ID3D11VideoDevice,
    pub enumerator: ID3D11VideoProcessorEnumerator,
    pub rect: RECT,
    pub adapter_desc: DXGI_ADAPTER_DESC1,
    pub width: u32,
    pub height: u32,
}

impl CapturePipeline {
    pub fn open(x: i32, y: i32, max_edge: u32) -> Result<Self, Failure> {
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
                    if desc.AttachedToDesktop.as_bool() && contains(&desc.DesktopCoordinates, x, y)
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
            let (width, height) = even_scaled(source_width, source_height, max_edge);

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

            Ok(Self {
                device,
                context,
                video_context,
                output,
                duplication,
                source,
                input,
                processor,
                video,
                enumerator,
                rect,
                adapter_desc,
                width,
                height,
            })
        }
    }
}

pub fn nv12_target(
    device: &ID3D11Device,
    video: &ID3D11VideoDevice,
    enumerator: &ID3D11VideoProcessorEnumerator,
    width: u32,
    height: u32,
    shared: bool,
) -> Result<(ID3D11Texture2D, ID3D11VideoProcessorOutputView), Failure> {
    unsafe {
        let slot_texture = texture(
            device,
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
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                CPUAccessFlags: 0,
                MiscFlags: if shared {
                    (D3D11_RESOURCE_MISC_SHARED_NTHANDLE.0
                        | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX.0) as u32
                } else {
                    0
                },
            },
        )
        .map_err(|e| failure("slot", e))?;
        let mut view = None;
        video
            .CreateVideoProcessorOutputView(
                &slot_texture,
                enumerator,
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
        Ok((slot_texture, view))
    }
}

pub fn convert(
    context: &ID3D11VideoContext,
    processor: &ID3D11VideoProcessor,
    input: &ID3D11VideoProcessorInputView,
    view: &ID3D11VideoProcessorOutputView,
) -> windows::core::Result<()> {
    unsafe {
        let stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: BOOL(1),
            pInputSurface: ManuallyDrop::new(Some(input.clone())),
            ..Default::default()
        };
        let streams = [stream];
        let blit = context.VideoProcessorBlt(processor, view, 0, &streams);
        let [mut stream] = streams;
        ManuallyDrop::drop(&mut stream.pInputSurface);
        blit
    }
}

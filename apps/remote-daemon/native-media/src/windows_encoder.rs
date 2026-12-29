use std::mem::ManuallyDrop;
use std::time::{Duration, Instant};

use anyhow::{anyhow, ensure, Context, Result};
use libloading::os::windows::{Library, LOAD_LIBRARY_SEARCH_SYSTEM32};
use openh264::formats::{YUVBuffer, YUVSource};
use windows::{
    core::{Interface, GUID, HRESULT, VARIANT},
    Win32::{
        Graphics::Direct3D11::{ID3D11Multithread, ID3D11Texture2D},
        Media::MediaFoundation::*,
        System::Com::*,
    },
};

use crate::encoder::H264_MAX_FRAME_BYTES;
use crate::windows_gpu::Surface;

#[derive(Clone, Copy)]
pub enum Input<'a> {
    Surface(Surface<'a>),
    Pixels(&'a YUVBuffer),
}

type CreateManager =
    unsafe extern "system" fn(*mut u32, *mut Option<IMFDXGIDeviceManager>) -> HRESULT;
type WrapTexture = unsafe extern "system" fn(
    *const GUID,
    *mut std::ffi::c_void,
    u32,
    i32,
    *mut Option<IMFMediaBuffer>,
) -> HRESULT;

type Enumerate = unsafe extern "system" fn(
    GUID,
    u32,
    *const MFT_REGISTER_TYPE_INFO,
    *const MFT_REGISTER_TYPE_INFO,
    *mut *mut Option<IMFActivate>,
    *mut u32,
) -> HRESULT;
type Create<T> = unsafe extern "system" fn(*mut Option<T>) -> HRESULT;
type Allocate = unsafe extern "system" fn(u32, *mut Option<IMFMediaBuffer>) -> HRESULT;
type Startup = unsafe extern "system" fn(u32, u32) -> HRESULT;
type Shutdown = unsafe extern "system" fn() -> HRESULT;

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

struct Platform {
    enumerate: Enumerate,
    media_type: Create<IMFMediaType>,
    sample: Create<IMFSample>,
    buffer: Allocate,
    shutdown: Shutdown,
    library: Library,
    _apartment: Apartment,
}

impl Platform {
    fn start() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let apartment = Apartment;
            let library = Library::load_with_flags("mfplat.dll", LOAD_LIBRARY_SEARCH_SYSTEM32)?;
            let startup = *library.get::<Startup>(b"MFStartup")?;
            let shutdown = *library.get::<Shutdown>(b"MFShutdown")?;
            let enumerate = *library.get::<Enumerate>(b"MFTEnumEx")?;
            let media_type = *library.get::<Create<IMFMediaType>>(b"MFCreateMediaType")?;
            let sample = *library.get::<Create<IMFSample>>(b"MFCreateSample")?;
            let buffer = *library.get::<Allocate>(b"MFCreateMemoryBuffer")?;
            startup(MF_VERSION, MFSTARTUP_LITE).ok()?;
            Ok(Self {
                enumerate,
                media_type,
                sample,
                buffer,
                shutdown,
                library,
                _apartment: apartment,
            })
        }
    }

    fn encoders(&self) -> Result<Vec<IMFActivate>> {
        let filter = |subtype| MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: subtype,
        };
        let mut list = std::ptr::null_mut();
        let mut count = 0;
        unsafe {
            (self.enumerate)(
                MFT_CATEGORY_VIDEO_ENCODER,
                (MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER).0 as u32,
                &filter(MFVideoFormat_NV12),
                &filter(MFVideoFormat_H264),
                &mut list,
                &mut count,
            )
            .ok()?;
            if list.is_null() {
                return Ok(Vec::new());
            }
            let activations = std::slice::from_raw_parts_mut(list, count as usize)
                .iter_mut()
                .filter_map(Option::take)
                .collect();
            CoTaskMemFree(Some(list.cast()));
            Ok(activations)
        }
    }

    fn format(&self, subtype: GUID, config: Config) -> Result<IMFMediaType> {
        let pair = |hi: u32, lo: u32| (u64::from(hi) << 32) | u64::from(lo);
        unsafe {
            let mut mt = None;
            (self.media_type)(&mut mt).ok()?;
            let mt = mt.context("MF_MEDIA_TYPE")?;
            mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            mt.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
            mt.SetUINT64(&MF_MT_FRAME_SIZE, pair(config.width, config.height))?;
            mt.SetUINT64(&MF_MT_FRAME_RATE, pair(config.fps, 1))?;
            mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pair(1, 1))?;
            mt.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            if subtype == MFVideoFormat_H264 {
                mt.SetUINT32(&MF_MT_AVG_BITRATE, config.bitrate)?;
                mt.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32)?;
            } else {
                mt.SetUINT32(&MF_MT_DEFAULT_STRIDE, config.width)?;
                mt.SetUINT32(&MF_MT_SAMPLE_SIZE, config.width * config.height * 3 / 2)?;
                mt.SetUINT32(&MF_MT_FIXED_SIZE_SAMPLES, 1)?;
                mt.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1)?;
            }
            Ok(mt)
        }
    }

    fn bind_device(
        &self,
        mft: &IMFTransform,
        surface: Surface<'_>,
    ) -> Result<IMFDXGIDeviceManager> {
        unsafe {
            ensure!(
                mft.GetAttributes()?.GetUINT32(&MF_SA_D3D11_AWARE)? != 0,
                "MF_NO_D3D11"
            );
            let multithread: ID3D11Multithread = surface.device.GetImmediateContext()?.cast()?;
            let _ = multithread.SetMultithreadProtected(true);
            ensure!(
                multithread.GetMultithreadProtected().as_bool(),
                "MF_UNPROTECTED_DEVICE"
            );
            let create = self
                .library
                .get::<CreateManager>(b"MFCreateDXGIDeviceManager")?;
            let mut manager = None;
            let mut token = 0;
            create(&mut token, &mut manager).ok()?;
            let manager = manager.context("MF_MANAGER")?;
            manager.ResetDevice(surface.device, token)?;
            mft.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)?;
            Ok(manager)
        }
    }

    fn wrap(&self, surface: Surface<'_>) -> Result<IMFSample> {
        unsafe {
            let wrap = self
                .library
                .get::<WrapTexture>(b"MFCreateDXGISurfaceBuffer")?;
            let mut buffer = None;
            wrap(
                &ID3D11Texture2D::IID,
                surface.texture.as_raw(),
                0,
                0,
                &mut buffer,
            )
            .ok()?;
            let buffer = buffer.context("MF_DXGI_BUFFER")?;
            buffer.SetCurrentLength(surface.width * surface.height * 3 / 2)?;
            let mut sample = None;
            (self.sample)(&mut sample).ok()?;
            let sample = sample.context("MF_SAMPLE")?;
            sample.AddBuffer(&buffer)?;
            Ok(sample)
        }
    }

    fn allocate(&self, size: u32) -> Result<(IMFSample, IMFMediaBuffer)> {
        unsafe {
            let mut sample = None;
            let mut buffer = None;
            (self.sample)(&mut sample).ok()?;
            (self.buffer)(size, &mut buffer).ok()?;
            let sample = sample.context("MF_SAMPLE")?;
            let buffer = buffer.context("MF_BUFFER")?;
            sample.AddBuffer(&buffer)?;
            Ok((sample, buffer))
        }
    }
}

impl Drop for Platform {
    fn drop(&mut self) {
        unsafe {
            let _ = (self.shutdown)();
        }
    }
}

struct Activation(IMFActivate);

impl Drop for Activation {
    fn drop(&mut self) {
        unsafe {
            let _ = self.0.ShutdownObject();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Config {
    width: u32,
    height: u32,
    fps: u32,
    bitrate: u32,
    use_surface: bool,
}

struct Transform {
    mft: IMFTransform,
    events: IMFMediaEventGenerator,
    codec: ICodecAPI,
    _activation: Activation,
    _manager: Option<IMFDXGIDeviceManager>,
    config: Config,
    input_requests: u32,
    timestamp: i64,
    header: Vec<u8>,
}

const INFINITE_GOP_SIZES: [u32; 3] = [u32::MAX, i32::MAX as u32, u16::MAX as u32];

fn set_mean_bitrate(codec: &ICodecAPI, bitrate: u32) -> windows::core::Result<()> {
    unsafe { codec.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &VARIANT::from(bitrate)) }
}

fn mean_bitrate(codec: &ICodecAPI) -> Option<u32> {
    let value = unsafe { codec.GetValue(&CODECAPI_AVEncCommonMeanBitRate) }.ok()?;
    u32::try_from(&value).ok()
}

fn gop_size(codec: &ICodecAPI) -> Option<u32> {
    let value = unsafe { codec.GetValue(&CODECAPI_AVEncMPVGOPSize) }.ok()?;
    u32::try_from(&value).ok()
}

fn set_infinite_gop(codec: &ICodecAPI) {
    for gop in INFINITE_GOP_SIZES {
        if unsafe { codec.SetValue(&CODECAPI_AVEncMPVGOPSize, &VARIANT::from(gop)) }.is_ok()
            && gop_size(codec).is_none_or(|actual| actual >= u16::MAX as u32)
        {
            break;
        }
    }
}

impl Transform {
    fn open(
        platform: &Platform,
        activation: Activation,
        config: Config,
        input: Input<'_>,
    ) -> Result<Self> {
        unsafe {
            let mft: IMFTransform = activation.0.ActivateObject()?;
            let attributes = mft.GetAttributes()?;
            attributes.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
            let _ = attributes.SetUINT32(&MF_LOW_LATENCY, 1);
            let manager = match input {
                Input::Surface(surface) => Some(platform.bind_device(&mft, surface)?),
                Input::Pixels(_) => None,
            };
            let events = mft.cast()?;
            let codec: ICodecAPI = mft.cast()?;
            let _ = codec.SetValue(&CODECAPI_AVLowLatencyMode, &VARIANT::from(true));
            let _ = codec.SetValue(
                &CODECAPI_AVEncCommonRateControlMode,
                &VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32),
            );
            let _ = codec.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &VARIANT::from(0u32));
            let _ = codec.SetValue(&CODECAPI_AVEncVideoMinQP, &VARIANT::from(10u32));
            set_infinite_gop(&codec);
            mft.SetOutputType(0, &platform.format(MFVideoFormat_H264, config)?, 0)
                .context("MF_H264_TYPE")?;
            mft.SetInputType(0, &platform.format(MFVideoFormat_NV12, config)?, 0)
                .context("MF_NV12_TYPE")?;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
            let _ = set_mean_bitrate(&codec, config.bitrate);
            Ok(Self {
                mft,
                events,
                codec,
                _activation: activation,
                _manager: manager,
                config,
                input_requests: 0,
                timestamp: 0,
                header: Vec::new(),
            })
        }
    }

    fn update_bitrate(&mut self, next: Config) {
        if self.config.bitrate == next.bitrate
            || (Config {
                bitrate: next.bitrate,
                ..self.config
            }) != next
        {
            return;
        }
        if set_mean_bitrate(&self.codec, next.bitrate).is_ok() {
            self.config = next;
        }
    }

    fn wait(&mut self, output: bool) -> Result<()> {
        let deadline =
            Instant::now() + Duration::from_millis(if self.timestamp == 0 { 250 } else { 80 });
        loop {
            if !output && self.input_requests > 0 {
                self.input_requests -= 1;
                return Ok(());
            }
            ensure!(Instant::now() < deadline, "MF_EVENT_TIMEOUT");
            unsafe {
                match self.events.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                    Ok(event) => {
                        event.GetStatus()?.ok()?;
                        let kind = MF_EVENT_TYPE(event.GetType()? as i32);
                        if kind == METransformNeedInput {
                            self.input_requests += 1;
                        } else if kind == METransformHaveOutput {
                            ensure!(output, "MF_UNEXPECTED_OUTPUT");
                            return Ok(());
                        }
                    }
                    Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                        std::thread::sleep(Duration::from_micros(500));
                    }
                    Err(e) => return Err(e.into()),
                }
            }
        }
    }

    fn output(&self, platform: &Platform) -> Result<Vec<u8>> {
        unsafe {
            let info = self.mft.GetOutputStreamInfo(0)?;
            let mut out = MFT_OUTPUT_DATA_BUFFER::default();
            if info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 == 0 {
                ensure!(
                    info.cbSize as usize <= H264_MAX_FRAME_BYTES,
                    "MF_OUTPUT_SIZE"
                );
                out.pSample = ManuallyDrop::new(Some(platform.allocate(info.cbSize.max(1))?.0));
            }
            let result = self
                .mft
                .ProcessOutput(0, std::slice::from_mut(&mut out), &mut 0);
            drop(ManuallyDrop::take(&mut out.pEvents));
            let sample = ManuallyDrop::take(&mut out.pSample);
            result?;
            let buffer = sample
                .context("MF_OUTPUT_EMPTY")?
                .ConvertToContiguousBuffer()?;
            let len = buffer.GetCurrentLength()? as usize;
            ensure!(
                (1..=H264_MAX_FRAME_BYTES).contains(&len),
                "MF_OUTPUT_LENGTH"
            );
            let mut src = std::ptr::null_mut();
            buffer.Lock(&mut src, None, None)?;
            let bytes = std::slice::from_raw_parts(src, len).to_vec();
            buffer.Unlock()?;
            Ok(bytes)
        }
    }

    fn encode(&mut self, platform: &Platform, input: Input<'_>, force: bool) -> Result<Vec<u8>> {
        let size = self.config.width * self.config.height * 3 / 2;
        let duration = 10_000_000 / i64::from(self.config.fps);
        self.wait(false).context("MF_WAIT_INPUT")?;
        unsafe {
            if force && self.timestamp > 0 {
                self.codec
                    .SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32))?;
            }
            let sample = match input {
                Input::Surface(surface) => platform.wrap(surface)?,
                Input::Pixels(image) => {
                    let (sample, buffer) = platform.allocate(size)?;
                    let mut dst = std::ptr::null_mut();
                    buffer.Lock(&mut dst, None, None)?;
                    let pixels = std::slice::from_raw_parts_mut(dst, size as usize);
                    let (luma, chroma) = pixels.split_at_mut(image.y().len());
                    luma.copy_from_slice(image.y());
                    for ((uv, u), v) in chroma
                        .as_chunks_mut::<2>()
                        .0
                        .iter_mut()
                        .zip(image.u())
                        .zip(image.v())
                    {
                        uv[0] = *u;
                        uv[1] = *v;
                    }
                    buffer.Unlock()?;
                    buffer.SetCurrentLength(size)?;
                    sample
                }
            };
            sample.SetSampleTime(self.timestamp)?;
            sample.SetSampleDuration(duration)?;
            self.mft.ProcessInput(0, &sample, 0).context("MF_INPUT")?;
        }
        self.wait(true).context("MF_WAIT_OUTPUT")?;
        let bytes = self.output(platform).context("MF_OUTPUT")?;
        let first = self.timestamp == 0;
        if first && mean_bitrate(&self.codec).is_some_and(|rate| rate != self.config.bitrate) {
            let _ = set_mean_bitrate(&self.codec, self.config.bitrate);
        }
        self.timestamp += duration;
        if self.header.is_empty() {
            unsafe {
                let mt = self.mft.GetOutputCurrentType(0)?;
                if let Ok(n @ 1..=65536) = mt.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER) {
                    self.header.resize(n as usize, 0);
                    mt.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut self.header, None)?;
                }
            }
        }
        crate::encoder::windows_access_unit(bytes, &self.header, first || force)
    }
}

impl Drop for Transform {
    fn drop(&mut self) {
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
        }
    }
}

#[derive(Default)]
pub struct HardwareEncoder {
    nvenc: crate::windows_nvenc::NvencEncoder,
    active: Option<Transform>,
    platform: Option<Platform>,
    disabled: bool,
    surface_failed: bool,
}

impl HardwareEncoder {
    pub fn with_high_profile(high_profile: bool) -> Self {
        Self {
            nvenc: crate::windows_nvenc::NvencEncoder::with_high_profile(high_profile),
            ..Self::default()
        }
    }

    pub fn available(&self) -> bool {
        !self.disabled
    }

    pub fn encode(
        &mut self,
        input: Input<'_>,
        bitrate: u32,
        fps: u32,
        force: bool,
    ) -> Option<Vec<u8>> {
        if self.disabled || (matches!(input, Input::Surface(_)) && self.surface_failed) {
            return None;
        }
        match input {
            Input::Surface(surface) => {
                if let Some(bytes) = self.nvenc.encode(surface, bitrate, fps, force) {
                    self.active = None;
                    return Some(bytes);
                }
            }
            Input::Pixels(_) => self.nvenc.reset_session(),
        }
        match self.try_encode(input, bitrate, fps, force) {
            Ok(bytes) => Some(bytes),
            Err(_error) => {
                #[cfg(test)]
                eprintln!("Windows hardware encoder unavailable: {_error:#}");
                self.active = None;
                match input {
                    Input::Surface(_) => self.surface_failed = true,
                    Input::Pixels(_) => {
                        self.disabled = true;
                        self.platform = None;
                    }
                }
                None
            }
        }
    }

    fn try_encode(
        &mut self,
        input: Input<'_>,
        bitrate: u32,
        fps: u32,
        force: bool,
    ) -> Result<Vec<u8>> {
        if self.platform.is_none() {
            ensure!(
                std::env::var("XDT_DISABLE_HARDWARE_ACCELERATION").as_deref() != Ok("1")
                    && std::env::var("XDT_REMOTE_DESKTOP_HARDWARE_ENCODER").as_deref() != Ok("0"),
                "MF_DISABLED"
            );
            self.platform = Some(Platform::start()?);
        }
        let platform = self.platform.as_ref().context("MF_STARTUP")?;
        let (width, height) = match input {
            Input::Surface(surface) => (surface.width as usize, surface.height as usize),
            Input::Pixels(image) => image.dimensions(),
        };
        let config = Config {
            width: width as u32,
            height: height as u32,
            bitrate,
            fps,
            use_surface: matches!(input, Input::Surface(_)),
        };
        if let Some(active) = self.active.as_mut() {
            active.update_bitrate(config);
        }
        if self.active.as_ref().map(|t| t.config) != Some(config) {
            self.active = None;
            let mut error = anyhow!("MF_ENCODER_UNAVAILABLE");
            for candidate in platform.encoders()? {
                match Transform::open(platform, Activation(candidate), config, input) {
                    Ok(transform) => {
                        self.active = Some(transform);
                        break;
                    }
                    Err(e) => error = e,
                }
            }
            if self.active.is_none() {
                return Err(error);
            }
        }
        self.active
            .as_mut()
            .context("MF_ENCODER_UNAVAILABLE")?
            .encode(platform, input, force)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoder::H264Encoder;
    use openh264::decoder::Decoder;
    use windows::Win32::Graphics::{
        Direct3D::D3D_DRIVER_TYPE_HARDWARE,
        Direct3D11::*,
        Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC},
    };

    fn create_test_surface(width: u32, height: u32) -> (ID3D11Device, ID3D11Texture2D) {
        let mut device = None;
        let mut texture = None;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                None,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                None,
            )
            .unwrap();
            let device = device.unwrap();
            device
                .CreateTexture2D(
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
                        ..Default::default()
                    },
                    None,
                    Some(&mut texture),
                )
                .unwrap();
            (device, texture.unwrap())
        }
    }

    fn sps_profile_idc(bytes: &[u8]) -> Option<u8> {
        let mut i = 0;
        while i + 4 < bytes.len() {
            let start = if bytes[i..].starts_with(&[0, 0, 0, 1]) {
                Some(i + 4)
            } else if bytes[i..].starts_with(&[0, 0, 1]) {
                Some(i + 3)
            } else {
                None
            };
            if let Some(nal) = start {
                if nal + 1 < bytes.len() && (bytes[nal] & 0x1f) == 7 {
                    return Some(bytes[nal + 1]);
                }
                i = nal;
            } else {
                i += 1;
            }
        }
        None
    }

    #[test]
    fn windows_video_recovers_on_keyframe_and_rate_change() {
        let require_nvenc =
            std::env::var("CINDY_TEST_REQUIRE_WINDOWS_NVENC").as_deref() == Ok("1");
        let mut hardware = HardwareEncoder::with_high_profile(require_nvenc);
        let mut software = H264Encoder::new(4_000_000, 60);
        let mut decoder = Decoder::new().unwrap();
        let require_surface = require_nvenc
            || std::env::var("CINDY_TEST_REQUIRE_WINDOWS_TEXTURE").as_deref() == Ok("1");
        let require_bitrate =
            std::env::var("CINDY_TEST_REQUIRE_WINDOWS_BITRATE").as_deref() == Ok("1");
        let require_hardware = require_surface
            || require_bitrate
            || std::env::var("CINDY_TEST_REQUIRE_WINDOWS_H264").as_deref() == Ok("1");
        let (width, height) = if require_hardware {
            (2560, 1440)
        } else {
            (640, 360)
        };
        let gpu = require_surface.then(|| create_test_surface(width as u32, height as u32));
        for n in 0..8 {
            let (bitrate, fps) = match n {
                0 | 1 => (4_000_000, 60),
                2 | 3 => (12_000_000, 60),
                4 => (2_000_000, 60),
                _ => (1_200_000, 15),
            };
            let mut pixels = vec![128; width * height * 3 / 2];
            pixels[n * width * 12..(n + 1) * width * 12].fill(32);
            if let Some((device, texture)) = &gpu {
                unsafe {
                    device.GetImmediateContext().unwrap().UpdateSubresource(
                        texture,
                        0,
                        None,
                        pixels.as_ptr().cast(),
                        width as u32,
                        0,
                    );
                }
            }
            let image = YUVBuffer::from_vec(pixels, width, height);
            let keyframe = n == 0 || n == 3 || n == 5;
            let input = match &gpu {
                Some((device, texture)) => Input::Surface(Surface {
                    device,
                    texture,
                    width: width as u32,
                    height: height as u32,
                }),
                None => Input::Pixels(&image),
            };
            let encoded = hardware.encode(input, bitrate, fps, keyframe);
            assert!(
                !require_hardware || encoded.is_some(),
                "hardware failed at frame {n}"
            );
            if require_nvenc {
                let (actual_rate, actual_gop, actual_vbv, reconfigures) = hardware
                    .nvenc
                    .active_state()
                    .expect("NVENC active on NVIDIA GPU");
                assert_eq!(actual_rate, bitrate, "NVENC bitrate at frame {n}");
                assert_eq!(actual_gop, u32::MAX, "NVENC GOP at frame {n}");
                assert_eq!(
                    actual_vbv,
                    crate::windows_nvenc::vbv_buffer_bits(bitrate, fps),
                    "NVENC VBV at frame {n}"
                );
                if n == 7 {
                    assert_eq!(reconfigures, 3, "NVENC should reconfigure in place");
                }
            } else if require_bitrate {
                if let Some((actual_rate, actual_gop, actual_vbv, _)) =
                    hardware.nvenc.active_state()
                {
                    assert_eq!(actual_rate, bitrate, "NVENC bitrate at frame {n}");
                    assert_eq!(actual_gop, u32::MAX, "NVENC GOP at frame {n}");
                    assert_eq!(
                        actual_vbv,
                        crate::windows_nvenc::vbv_buffer_bits(bitrate, fps),
                        "NVENC VBV at frame {n}"
                    );
                } else {
                    let active = hardware.active.as_ref().unwrap();
                    assert_eq!(
                        mean_bitrate(&active.codec),
                        Some(bitrate),
                        "driver bitrate at frame {n} ({fps} fps)"
                    );
                    assert!(
                        gop_size(&active.codec).is_none_or(|actual| actual >= u16::MAX as u32),
                        "driver GOP size at frame {n} ({fps} fps)"
                    );
                }
            }
            let bytes = encoded.unwrap_or_else(|| {
                software.reconfigure(bitrate, fps);
                if keyframe {
                    software.request_keyframe();
                }
                software.encode_yuv(&image).unwrap()
            });
            if keyframe {
                if require_nvenc {
                    assert_eq!(sps_profile_idc(&bytes), Some(100), "NVENC High SPS at frame {n}");
                }
                decoder = Decoder::new().unwrap();
            }
            let decoded = decoder.decode(&bytes).unwrap().unwrap();
            assert_eq!(decoded.dimensions(), (width, height));
            let stride = decoded.strides().0;
            assert!(decoded.y()[(n * 12 + 6) * stride + width / 2] < 80);
            assert!(decoded.y()[(n * 12 + 18) * stride + width / 2] > 80);
        }
        if let (true, Some((device, texture))) = (require_nvenc, &gpu) {
            let mut baseline = HardwareEncoder::with_high_profile(false);
            let bytes = baseline
                .encode(
                    Input::Surface(Surface {
                        device,
                        texture,
                        width: width as u32,
                        height: height as u32,
                    }),
                    4_000_000,
                    60,
                    true,
                )
                .expect("NVENC Baseline fallback frame");
            assert_eq!(sps_profile_idc(&bytes), Some(66), "NVENC Baseline SPS");
            let mut baseline_decoder = Decoder::new().unwrap();
            let decoded = baseline_decoder.decode(&bytes).unwrap().unwrap();
            assert_eq!(decoded.dimensions(), (width, height));
        }
    }
}

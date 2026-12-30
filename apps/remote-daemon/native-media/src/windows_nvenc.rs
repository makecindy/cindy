#[cfg(target_os = "windows")]
use std::ffi::c_void;

#[cfg(target_os = "windows")]
use anyhow::{anyhow, ensure, Result};
#[cfg(target_os = "windows")]
use libloading::os::windows::{Library, LOAD_LIBRARY_SEARCH_SYSTEM32};
#[cfg(target_os = "windows")]
use windows::{
    core::{Interface, GUID},
    Win32::Graphics::{
        Direct3D11::{
            ID3D11Device, ID3D11Multithread, ID3D11Texture2D, D3D11_TEXTURE2D_DESC,
            D3D11_USAGE_DEFAULT,
        },
        Dxgi::{
            Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC},
            IDXGIDevice,
        },
    },
};

#[cfg(target_os = "windows")]
use crate::encoder::H264_MAX_FRAME_BYTES;
#[cfg(target_os = "windows")]
use crate::windows_gpu::Surface;

const NVENC_MIN_API_PACKED: u32 = 0x80;
const NVENC_MAX_MAJOR: u32 = 13;
const NVENC_HIGH_BITRATE_THRESHOLD: u32 = 120_000_000;
const NVENC_VBV_FRAMES: u64 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ApiVersion {
    pub major: u32,
    pub minor: u32,
    pub api: u32,
    pub generation: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StructVersions {
    pub function_list: u32,
    pub open_session: u32,
    pub create_bitstream: u32,
    pub map_input: u32,
    pub preset_config: u32,
    pub config: u32,
    pub init_params: u32,
    pub reconfig_params: u32,
    pub register_resource: u32,
    pub pic_params: u32,
    pub lock_bitstream: u32,
}

const VERSION_TABLE: [[(u32, bool); 7]; 6] = [
    [
        (4, true),
        (6, true),
        (5, true),
        (1, true),
        (3, false),
        (4, true),
        (1, false),
    ],
    [
        (4, true),
        (7, true),
        (5, true),
        (1, true),
        (3, false),
        (4, true),
        (1, false),
    ],
    [
        (4, true),
        (8, true),
        (5, true),
        (1, true),
        (4, false),
        (6, true),
        (2, false),
    ],
    [
        (4, true),
        (8, true),
        (6, true),
        (1, true),
        (4, false),
        (6, true),
        (1, true),
    ],
    [
        (5, true),
        (9, true),
        (7, true),
        (2, true),
        (5, false),
        (7, true),
        (2, true),
    ],
    [
        (5, true),
        (9, true),
        (7, true),
        (2, true),
        (5, false),
        (7, true),
        (2, true),
    ],
];

pub fn negotiate_api_version(max_packed: u32) -> Option<ApiVersion> {
    if max_packed < NVENC_MIN_API_PACKED {
        return None;
    }
    let driver_major = max_packed >> 4;
    let driver_minor = max_packed & 0xf;
    if driver_major > NVENC_MAX_MAJOR || (driver_major == NVENC_MAX_MAJOR && driver_minor > 0) {
        return Some(ApiVersion {
            major: NVENC_MAX_MAJOR,
            minor: 0,
            api: NVENC_MAX_MAJOR,
            generation: 5,
        });
    }
    let generation = match (driver_major, driver_minor) {
        (13, _) => 5,
        (12, 2..) => 4,
        (12, 1) => 3,
        (12, 0) => 2,
        (9..=11, _) => 1,
        (8, 1..) => 1,
        _ => 0,
    };
    Some(ApiVersion {
        major: driver_major,
        minor: driver_minor,
        api: driver_major | (driver_minor << 24),
        generation,
    })
}

fn pack_struct_version(api: u32, ver: u32, extended: bool) -> u32 {
    let base = api | ((ver | 0x7000) << 16);
    if extended {
        base | (1u32 << 31)
    } else {
        base
    }
}

pub fn struct_versions(version: ApiVersion) -> StructVersions {
    let row = VERSION_TABLE[version.generation];
    let pack = |idx: usize| pack_struct_version(version.api, row[idx].0, row[idx].1);
    StructVersions {
        function_list: pack_struct_version(version.api, 2, false),
        open_session: pack_struct_version(version.api, 1, false),
        create_bitstream: pack_struct_version(version.api, 1, false),
        map_input: pack_struct_version(version.api, 4, false),
        preset_config: pack(0),
        config: pack(1),
        init_params: pack(2),
        reconfig_params: pack(3),
        register_resource: pack(4),
        pic_params: pack(5),
        lock_bitstream: pack(6),
    }
}

pub fn vbv_buffer_bits(bitrate_bps: u32, fps: u32) -> u32 {
    let rate = u64::from(bitrate_bps.max(1));
    let frames = if bitrate_bps >= NVENC_HIGH_BITRATE_THRESHOLD {
        1
    } else {
        NVENC_VBV_FRAMES
    };
    let bits = (rate * frames) / u64::from(fps.max(1));
    bits.clamp(1, u64::from(u32::MAX)) as u32
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;

    const NVIDIA_VENDOR_ID: u32 = 0x10de;
    const NV_ENC_SUCCESS: u32 = 0;
    const NV_ENC_DEVICE_TYPE_DIRECTX: u32 = 0;
    const NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX: u32 = 0;
    const NV_ENC_BUFFER_FORMAT_NV12: u32 = 1;
    const NV_ENC_INPUT_IMAGE: u32 = 0;
    const NV_ENC_PIC_STRUCT_FRAME: u32 = 1;
    const NV_ENC_PARAMS_RC_VBR: u32 = 1;
    const NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY: u32 = 3;
    const NV_ENC_PIC_FLAG_FORCEIDR: u32 = 0x2;
    const NV_ENC_PIC_FLAG_OUTPUT_SPSPPS: u32 = 0x4;

    const NV_ENC_CODEC_H264_GUID: GUID =
        GUID::from_values(0x6bc82762, 0x4e63, 0x4ca4, [0xaa, 0x85, 0x1e, 0x50, 0xf3, 0x21, 0xf6, 0xbf]);
    const NV_ENC_H264_PROFILE_BASELINE_GUID: GUID =
        GUID::from_values(0x0727bcaa, 0x78c4, 0x4c83, [0x8c, 0x2f, 0xef, 0x3d, 0xff, 0x26, 0x7c, 0x6a]);
    const NV_ENC_PRESET_P1_GUID: GUID =
        GUID::from_values(0xfc0a8d3e, 0x45f8, 0x4cf8, [0x80, 0xc7, 0x29, 0x88, 0x71, 0x59, 0x0e, 0xbf]);
    const NV_ENC_PRESET_LOW_LATENCY_HQ_GUID: GUID =
        GUID::from_values(0xc5f733b9, 0xea97, 0x4cf9, [0xbe, 0xc2, 0xbf, 0x78, 0xa7, 0x4f, 0xd1, 0x05]);

    type GetMaxVersionFn = unsafe extern "system" fn(*mut u32) -> u32;
    type CreateInstanceFn = unsafe extern "system" fn(*mut c_void) -> u32;
    type OpenSessionExFn = unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> u32;
    type GetPresetConfigFn = unsafe extern "system" fn(*mut c_void, GUID, GUID, *mut c_void) -> u32;
    type GetPresetConfigExFn =
        unsafe extern "system" fn(*mut c_void, GUID, GUID, u32, *mut c_void) -> u32;
    type EncoderPtrCallFn = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u32;
    type DestroyEncoderFn = unsafe extern "system" fn(*mut c_void) -> u32;

    #[repr(C, align(8))]
    #[derive(Clone)]
    struct AlignedBuf<const WORDS: usize>([u64; WORDS]);

    impl<const WORDS: usize> AlignedBuf<WORDS> {
        fn zeroed() -> Self {
            Self([0u64; WORDS])
        }

        fn as_bytes(&self) -> &[u8] {
            unsafe { std::slice::from_raw_parts(self.0.as_ptr().cast(), WORDS * 8) }
        }

        fn as_bytes_mut(&mut self) -> &mut [u8] {
            unsafe { std::slice::from_raw_parts_mut(self.0.as_mut_ptr().cast(), WORDS * 8) }
        }

        fn as_mut_ptr(&mut self) -> *mut c_void {
            self.0.as_mut_ptr().cast()
        }

        fn write_u8(&mut self, offset: usize, value: u8) {
            self.as_bytes_mut()[offset] = value;
        }

        fn write_u16(&mut self, offset: usize, value: u16) {
            self.as_bytes_mut()[offset..offset + 2].copy_from_slice(&value.to_ne_bytes());
        }

        fn write_u32(&mut self, offset: usize, value: u32) {
            self.as_bytes_mut()[offset..offset + 4].copy_from_slice(&value.to_ne_bytes());
        }

        fn read_u32(&self, offset: usize) -> u32 {
            u32::from_ne_bytes(self.as_bytes()[offset..offset + 4].try_into().unwrap())
        }

        fn write_ptr(&mut self, offset: usize, ptr: *mut c_void) {
            let addr = ptr as usize;
            self.as_bytes_mut()[offset..offset + 8].copy_from_slice(&(addr as u64).to_ne_bytes());
        }

        fn read_ptr(&self, offset: usize) -> *mut c_void {
            let addr = u64::from_ne_bytes(self.as_bytes()[offset..offset + 8].try_into().unwrap());
            addr as usize as *mut c_void
        }

        fn write_guid(&mut self, offset: usize, guid: GUID) {
            let raw: [u8; 16] = unsafe { std::mem::transmute(guid) };
            self.as_bytes_mut()[offset..offset + 16].copy_from_slice(&raw);
        }
    }

    struct Api {
        version: ApiVersion,
        versions: StructVersions,
        open_session_ex: OpenSessionExFn,
        get_preset_config: Option<GetPresetConfigFn>,
        get_preset_config_ex: Option<GetPresetConfigExFn>,
        initialize_encoder: EncoderPtrCallFn,
        create_bitstream_buffer: EncoderPtrCallFn,
        destroy_bitstream_buffer: EncoderPtrCallFn,
        encode_picture: EncoderPtrCallFn,
        lock_bitstream: EncoderPtrCallFn,
        unlock_bitstream: EncoderPtrCallFn,
        map_input_resource: EncoderPtrCallFn,
        unmap_input_resource: EncoderPtrCallFn,
        register_resource: EncoderPtrCallFn,
        unregister_resource: EncoderPtrCallFn,
        reconfigure_encoder: EncoderPtrCallFn,
        destroy_encoder: DestroyEncoderFn,
        _library: Library,
    }

    fn fn_ptr<T: Copy>(table: &AlignedBuf<319>, offset: usize) -> Option<T> {
        let ptr = table.read_ptr(offset);
        if ptr.is_null() {
            return None;
        }
        Some(unsafe { std::mem::transmute_copy(&ptr) })
    }

    impl Api {
        fn load() -> Result<Self> {
            unsafe {
                let library =
                    Library::load_with_flags("nvEncodeAPI64.dll", LOAD_LIBRARY_SEARCH_SYSTEM32)?;
                let get_max = *library.get::<GetMaxVersionFn>(b"NvEncodeAPIGetMaxSupportedVersion")?;
                let create_instance =
                    *library.get::<CreateInstanceFn>(b"NvEncodeAPICreateInstance")?;
                let mut max_packed = 0u32;
                ensure!(get_max(&mut max_packed) == NV_ENC_SUCCESS, "NVENC_MAX_VER");
                let version =
                    negotiate_api_version(max_packed).ok_or_else(|| anyhow!("NVENC_OLD_DRIVER"))?;
                let versions = struct_versions(version);
                let mut table = AlignedBuf::<319>::zeroed();
                table.write_u32(0x000, versions.function_list);
                ensure!(
                    create_instance(table.as_mut_ptr()) == NV_ENC_SUCCESS,
                    "NVENC_CREATE_INSTANCE"
                );
                let require = |offset: usize, name: &'static str| {
                    let ptr = table.read_ptr(offset);
                    ensure!(!ptr.is_null(), name);
                    Ok(ptr)
                };
                let open_session_ex: OpenSessionExFn =
                    std::mem::transmute(require(0x0f0, "NVENC_FN_OPEN")?);
                let initialize_encoder: EncoderPtrCallFn =
                    std::mem::transmute(require(0x060, "NVENC_FN_INIT")?);
                let create_bitstream_buffer: EncoderPtrCallFn =
                    std::mem::transmute(require(0x078, "NVENC_FN_CREATE_BS")?);
                let destroy_bitstream_buffer: EncoderPtrCallFn =
                    std::mem::transmute(require(0x080, "NVENC_FN_DESTROY_BS")?);
                let encode_picture: EncoderPtrCallFn =
                    std::mem::transmute(require(0x088, "NVENC_FN_ENCODE")?);
                let lock_bitstream: EncoderPtrCallFn =
                    std::mem::transmute(require(0x090, "NVENC_FN_LOCK_BS")?);
                let unlock_bitstream: EncoderPtrCallFn =
                    std::mem::transmute(require(0x098, "NVENC_FN_UNLOCK_BS")?);
                let map_input_resource: EncoderPtrCallFn =
                    std::mem::transmute(require(0x0d0, "NVENC_FN_MAP")?);
                let unmap_input_resource: EncoderPtrCallFn =
                    std::mem::transmute(require(0x0d8, "NVENC_FN_UNMAP")?);
                let register_resource: EncoderPtrCallFn =
                    std::mem::transmute(require(0x0f8, "NVENC_FN_REGISTER")?);
                let unregister_resource: EncoderPtrCallFn =
                    std::mem::transmute(require(0x100, "NVENC_FN_UNREGISTER")?);
                let reconfigure_encoder: EncoderPtrCallFn =
                    std::mem::transmute(require(0x108, "NVENC_FN_RECONFIG")?);
                let destroy_encoder: DestroyEncoderFn =
                    std::mem::transmute(require(0x0e0, "NVENC_FN_DESTROY")?);
                Ok(Self {
                    version,
                    versions,
                    open_session_ex,
                    get_preset_config: fn_ptr(&table, 0x058),
                    get_preset_config_ex: fn_ptr(&table, 0x140),
                    initialize_encoder,
                    create_bitstream_buffer,
                    destroy_bitstream_buffer,
                    encode_picture,
                    lock_bitstream,
                    unlock_bitstream,
                    map_input_resource,
                    unmap_input_resource,
                    register_resource,
                    unregister_resource,
                    reconfigure_encoder,
                    destroy_encoder,
                    _library: library,
                })
            }
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct SessionKey {
        width: u32,
        height: u32,
        device_raw: usize,
    }

    struct RegisteredSurface {
        source_raw: usize,
        _texture: ID3D11Texture2D,
        copy_target: Option<ID3D11Texture2D>,
        handle: *mut c_void,
    }

    struct MappedGuard<'a> {
        api: &'a Api,
        encoder: *mut c_void,
        mapped: *mut c_void,
    }

    impl Drop for MappedGuard<'_> {
        fn drop(&mut self) {
            unsafe {
                let _ = (self.api.unmap_input_resource)(self.encoder, self.mapped);
            }
        }
    }

    struct BitstreamLockGuard<'a> {
        api: &'a Api,
        encoder: *mut c_void,
        bitstream: *mut c_void,
    }

    impl Drop for BitstreamLockGuard<'_> {
        fn drop(&mut self) {
            unsafe {
                let _ = (self.api.unlock_bitstream)(self.encoder, self.bitstream);
            }
        }
    }

    struct Session {
        encoder: *mut c_void,
        bitstream: *mut c_void,
        registered: Option<RegisteredSurface>,
        device: ID3D11Device,
        key: SessionKey,
        encode_config: AlignedBuf<448>,
        bitrate: u32,
        fps: u32,
        vbv_bits: u32,
        frame_idx: u32,
        reconfigures: u32,
    }

    impl Session {
        fn is_nvidia_device(device: &ID3D11Device) -> Result<bool> {
            let dxgi: IDXGIDevice = device.cast()?;
            let desc = unsafe { dxgi.GetAdapter()?.GetDesc()? };
            Ok(desc.VendorId == NVIDIA_VENDOR_ID)
        }

        fn fill_init_params(
            api: &Api,
            width: u32,
            height: u32,
            fps: u32,
            config_ptr: *mut c_void,
        ) -> AlignedBuf<225> {
            let mut init = AlignedBuf::<225>::zeroed();
            let (preset, tuning) = if api.version.major >= 10 {
                (NV_ENC_PRESET_P1_GUID, NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY)
            } else {
                (NV_ENC_PRESET_LOW_LATENCY_HQ_GUID, 0)
            };
            init.write_u32(0x000, api.versions.init_params);
            init.write_guid(0x004, NV_ENC_CODEC_H264_GUID);
            init.write_guid(0x014, preset);
            init.write_u32(0x024, width);
            init.write_u32(0x028, height);
            init.write_u32(0x02c, width);
            init.write_u32(0x030, height);
            init.write_u32(0x034, fps);
            init.write_u32(0x038, 1);
            init.write_u32(0x03c, 0);
            init.write_u32(0x040, 1);
            init.write_ptr(0x058, config_ptr);
            init.write_u32(0x060, width);
            init.write_u32(0x064, height);
            init.write_u32(0x088, tuning);
            init
        }

        fn apply_rate_config(
            config: &mut AlignedBuf<448>,
            api: &Api,
            bitrate: u32,
            fps: u32,
        ) -> u32 {
            let vbv = vbv_buffer_bits(bitrate, fps);
            config.write_u32(0x000, api.versions.config);
            config.write_u32(0x02c, NV_ENC_PARAMS_RC_VBR);
            config.write_u32(0x03c, bitrate);
            config.write_u32(0x040, bitrate);
            config.write_u32(0x044, vbv);
            vbv
        }

        fn open(
            api: &Api,
            surface: Surface<'_>,
            bitrate: u32,
            fps: u32,
            high_profile: bool,
        ) -> Result<Self> {
            ensure!(Self::is_nvidia_device(surface.device)?, "NVENC_NOT_NVIDIA");
            unsafe {
                let multithread: ID3D11Multithread =
                    surface.device.GetImmediateContext()?.cast()?;
                let _ = multithread.SetMultithreadProtected(true);
                ensure!(
                    multithread.GetMultithreadProtected().as_bool(),
                    "NVENC_UNPROTECTED_DEVICE"
                );
                let mut open_params = AlignedBuf::<194>::zeroed();
                open_params.write_u32(0x000, api.versions.open_session);
                open_params.write_u32(0x004, NV_ENC_DEVICE_TYPE_DIRECTX);
                open_params.write_ptr(0x008, surface.device.as_raw());
                open_params.write_u32(0x018, api.version.api);
                let mut encoder = std::ptr::null_mut();
                let status = (api.open_session_ex)(open_params.as_mut_ptr(), &mut encoder);
                ensure!(
                    status == NV_ENC_SUCCESS && !encoder.is_null(),
                    "NVENC_OPEN_SESSION:{status}"
                );

                let init_result = (|| -> Result<Self> {
                    let mut preset_cfg = AlignedBuf::<641>::zeroed();
                    preset_cfg.write_u32(0x000, api.versions.preset_config);
                    preset_cfg.write_u32(0x008, api.versions.config);
                    let preset_status = if api.version.major >= 10 {
                        let get_ex = api
                            .get_preset_config_ex
                            .ok_or_else(|| anyhow!("NVENC_NO_PRESET_EX"))?;
                        get_ex(
                            encoder,
                            NV_ENC_CODEC_H264_GUID,
                            NV_ENC_PRESET_P1_GUID,
                            NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                            preset_cfg.as_mut_ptr(),
                        )
                    } else {
                        let get = api
                            .get_preset_config
                            .ok_or_else(|| anyhow!("NVENC_NO_PRESET"))?;
                        get(
                            encoder,
                            NV_ENC_CODEC_H264_GUID,
                            NV_ENC_PRESET_LOW_LATENCY_HQ_GUID,
                            preset_cfg.as_mut_ptr(),
                        )
                    };
                    ensure!(
                        preset_status == NV_ENC_SUCCESS,
                        "NVENC_PRESET:{preset_status}"
                    );

                    let mut encode_config = AlignedBuf::<448>::zeroed();
                    encode_config
                        .as_bytes_mut()
                        .copy_from_slice(&preset_cfg.as_bytes()[0x008..0x008 + 0xe00]);
                    if !high_profile {
                        encode_config.write_guid(0x004, NV_ENC_H264_PROFILE_BASELINE_GUID);
                    }
                    encode_config.write_u32(0x014, u32::MAX);
                    encode_config.write_u32(0x018, 1);
                    let rc_flags = (encode_config.read_u32(0x04c) & 0xffff_fedf) | 0x0248;
                    encode_config.write_u32(0x04c, rc_flags);
                    encode_config.write_u16(0x082, 0);
                    encode_config.write_u8(0x084, u8::from(api.version.major >= 10));
                    encode_config.write_u32(0x08c, u32::from(api.version.major >= 10));
                    let h264_flags = (encode_config.read_u32(0x0a8) & 0xfff5_fc0f) | (1 << 12);
                    encode_config.write_u32(0x0a8, h264_flags);
                    encode_config.write_u32(0x0ac, 0);
                    encode_config.write_u32(0x0b0, u32::MAX);
                    encode_config.write_u32(0x0e4, 1);
                    encode_config.write_u32(0x0e8, 3);
                    encode_config.write_u32(0x0ec, 1);
                    encode_config.write_u32(0x168, 1);
                    let vbv_bits = Self::apply_rate_config(&mut encode_config, api, bitrate, fps);

                    let mut init = Self::fill_init_params(
                        api,
                        surface.width,
                        surface.height,
                        fps,
                        encode_config.as_mut_ptr(),
                    );
                    let init_status = (api.initialize_encoder)(encoder, init.as_mut_ptr());
                    ensure!(init_status == NV_ENC_SUCCESS, "NVENC_INIT:{init_status}");

                    let mut bs_params = AlignedBuf::<97>::zeroed();
                    bs_params.write_u32(0x000, api.versions.create_bitstream);
                    let bs_status = (api.create_bitstream_buffer)(encoder, bs_params.as_mut_ptr());
                    let bitstream = bs_params.read_ptr(0x010);
                    ensure!(
                        bs_status == NV_ENC_SUCCESS && !bitstream.is_null(),
                        "NVENC_BITSTREAM:{bs_status}"
                    );

                    Ok(Self {
                        encoder,
                        bitstream,
                        registered: None,
                        device: surface.device.clone(),
                        key: SessionKey {
                            width: surface.width,
                            height: surface.height,
                            device_raw: surface.device.as_raw() as usize,
                        },
                        encode_config,
                        bitrate,
                        fps,
                        vbv_bits,
                        frame_idx: 0,
                        reconfigures: 0,
                    })
                })();
                if init_result.is_err() {
                    let _ = (api.destroy_encoder)(encoder);
                }
                init_result
            }
        }

        fn reconfigure(&mut self, api: &Api, bitrate: u32, fps: u32) -> Result<()> {
            if self.bitrate == bitrate && self.fps == fps {
                return Ok(());
            }
            let mut next_config = self.encode_config.clone();
            let vbv_bits = Self::apply_rate_config(&mut next_config, api, bitrate, fps);
            let init = Self::fill_init_params(
                api,
                self.key.width,
                self.key.height,
                fps,
                next_config.as_mut_ptr(),
            );
            let mut reconfig = AlignedBuf::<227>::zeroed();
            reconfig.write_u32(0x000, api.versions.reconfig_params);
            reconfig.as_bytes_mut()[0x008..0x008 + 0x708].copy_from_slice(init.as_bytes());
            let status = unsafe { (api.reconfigure_encoder)(self.encoder, reconfig.as_mut_ptr()) };
            ensure!(status == NV_ENC_SUCCESS, "NVENC_RECONFIG:{status}");
            self.encode_config = next_config;
            self.bitrate = bitrate;
            self.fps = fps;
            self.vbv_bits = vbv_bits;
            self.reconfigures = self.reconfigures.saturating_add(1);
            Ok(())
        }

        fn register_texture(
            api: &Api,
            encoder: *mut c_void,
            texture: &ID3D11Texture2D,
            width: u32,
            height: u32,
        ) -> Result<*mut c_void> {
            let mut reg = AlignedBuf::<192>::zeroed();
            reg.write_u32(0x000, api.versions.register_resource);
            reg.write_u32(0x004, NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX);
            reg.write_u32(0x008, width);
            reg.write_u32(0x00c, height);
            reg.write_ptr(0x018, texture.as_raw());
            reg.write_u32(0x028, NV_ENC_BUFFER_FORMAT_NV12);
            reg.write_u32(0x02c, NV_ENC_INPUT_IMAGE);
            let status = unsafe { (api.register_resource)(encoder, reg.as_mut_ptr()) };
            let handle = reg.read_ptr(0x020);
            ensure!(
                status == NV_ENC_SUCCESS && !handle.is_null(),
                "NVENC_REGISTER:{status}"
            );
            Ok(handle)
        }

        fn create_copy_texture(&self) -> Result<ID3D11Texture2D> {
            let mut texture = None;
            unsafe {
                self.device.CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Width: self.key.width,
                        Height: self.key.height,
                        MipLevels: 1,
                        ArraySize: 1,
                        Format: DXGI_FORMAT_NV12,
                        SampleDesc: DXGI_SAMPLE_DESC {
                            Count: 1,
                            Quality: 0,
                        },
                        Usage: D3D11_USAGE_DEFAULT,
                        ..Default::default()
                    },
                    None,
                    Some(&mut texture),
                )?;
            }
            texture.ok_or_else(|| anyhow!("NVENC_COPY_TEXTURE"))
        }

        fn ensure_registered(&mut self, api: &Api, surface: Surface<'_>) -> Result<*mut c_void> {
            let source_raw = surface.texture.as_raw() as usize;
            if let Some(existing) = &self.registered {
                if existing.source_raw == source_raw {
                    if let Some(copy_target) = &existing.copy_target {
                        unsafe {
                            self.device
                                .GetImmediateContext()?
                                .CopyResource(copy_target, surface.texture);
                        }
                    }
                    return Ok(existing.handle);
                }
            }
            if let Some(old) = self.registered.take() {
                unsafe {
                    let _ = (api.unregister_resource)(self.encoder, old.handle);
                }
            }
            match Self::register_texture(
                api,
                self.encoder,
                surface.texture,
                self.key.width,
                self.key.height,
            ) {
                Ok(handle) => {
                    self.registered = Some(RegisteredSurface {
                        source_raw,
                        _texture: surface.texture.clone(),
                        copy_target: None,
                        handle,
                    });
                    Ok(handle)
                }
                Err(_) => {
                    let copy_target = self.create_copy_texture()?;
                    let handle = Self::register_texture(
                        api,
                        self.encoder,
                        &copy_target,
                        self.key.width,
                        self.key.height,
                    )?;
                    unsafe {
                        self.device
                            .GetImmediateContext()?
                            .CopyResource(&copy_target, surface.texture);
                    }
                    self.registered = Some(RegisteredSurface {
                        source_raw,
                        _texture: surface.texture.clone(),
                        copy_target: Some(copy_target),
                        handle,
                    });
                    Ok(handle)
                }
            }
        }

        fn encode(&mut self, api: &Api, surface: Surface<'_>, force: bool) -> Result<Vec<u8>> {
            let registered = self.ensure_registered(api, surface)?;
            let mut map = AlignedBuf::<193>::zeroed();
            map.write_u32(0x000, api.versions.map_input);
            map.write_ptr(0x010, registered);
            let map_status = unsafe { (api.map_input_resource)(self.encoder, map.as_mut_ptr()) };
            let mapped = map.read_ptr(0x018);
            ensure!(
                map_status == NV_ENC_SUCCESS && !mapped.is_null(),
                "NVENC_MAP:{map_status}"
            );
            let _mapped_guard = MappedGuard {
                api,
                encoder: self.encoder,
                mapped,
            };
            let mapped_fmt = map.read_u32(0x020);
            let first = self.frame_idx == 0;
            let keyframe = first || force;
            let mut pic = AlignedBuf::<420>::zeroed();
            pic.write_u32(0x000, api.versions.pic_params);
            pic.write_u32(0x004, self.key.width);
            pic.write_u32(0x008, self.key.height);
            if keyframe {
                pic.write_u32(0x010, NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS);
            }
            pic.write_u32(0x014, self.frame_idx);
            pic.write_ptr(0x028, mapped);
            pic.write_ptr(0x030, self.bitstream);
            pic.write_u32(
                0x040,
                if mapped_fmt != 0 {
                    mapped_fmt
                } else {
                    NV_ENC_BUFFER_FORMAT_NV12
                },
            );
            pic.write_u32(0x044, NV_ENC_PIC_STRUCT_FRAME);
            let enc_status = unsafe { (api.encode_picture)(self.encoder, pic.as_mut_ptr()) };
            ensure!(enc_status == NV_ENC_SUCCESS, "NVENC_ENCODE:{enc_status}");

            let mut lock = AlignedBuf::<193>::zeroed();
            lock.write_u32(0x000, api.versions.lock_bitstream);
            lock.write_ptr(0x008, self.bitstream);
            let lock_status = unsafe { (api.lock_bitstream)(self.encoder, lock.as_mut_ptr()) };
            ensure!(lock_status == NV_ENC_SUCCESS, "NVENC_LOCK:{lock_status}");
            let _lock_guard = BitstreamLockGuard {
                api,
                encoder: self.encoder,
                bitstream: self.bitstream,
            };
            let len = lock.read_u32(0x024) as usize;
            let data_ptr = lock.read_ptr(0x038);
            ensure!(
                !data_ptr.is_null() && (1..=H264_MAX_FRAME_BYTES).contains(&len),
                "NVENC_OUTPUT_LENGTH"
            );
            let bytes = unsafe { std::slice::from_raw_parts(data_ptr.cast::<u8>(), len) }.to_vec();
            self.frame_idx = self.frame_idx.wrapping_add(1);
            crate::encoder::windows_access_unit(bytes, &[], keyframe)
        }

        fn destroy(mut self, api: &Api) {
            unsafe {
                if let Some(registered) = self.registered.take() {
                    let _ = (api.unregister_resource)(self.encoder, registered.handle);
                }
                let _ = (api.destroy_bitstream_buffer)(self.encoder, self.bitstream);
                let _ = (api.destroy_encoder)(self.encoder);
            }
        }
    }

    fn env_enabled() -> bool {
        std::env::var("XDT_DISABLE_HARDWARE_ACCELERATION").as_deref() != Ok("1")
            && std::env::var("XDT_REMOTE_DESKTOP_HARDWARE_ENCODER").as_deref() != Ok("0")
            && std::env::var("XDT_REMOTE_DESKTOP_NVENC").as_deref() != Ok("0")
    }

    pub fn is_available() -> bool {
        env_enabled() && Api::load().is_ok()
    }

    #[derive(Default)]
    pub struct NvencEncoder {
        api: Option<Api>,
        session: Option<Session>,
        disabled: bool,
        high_profile: bool,
    }

    impl NvencEncoder {
        pub fn with_high_profile(high_profile: bool) -> Self {
            Self {
                api: None,
                session: None,
                disabled: false,
                high_profile,
            }
        }

        pub fn encode(
            &mut self,
            surface: Surface<'_>,
            bitrate: u32,
            fps: u32,
            force: bool,
        ) -> Option<Vec<u8>> {
            if self.disabled {
                return None;
            }
            match self.try_encode(surface, bitrate, fps, force) {
                Ok(bytes) => Some(bytes),
                Err(_error) => {
                    #[cfg(test)]
                    eprintln!("Windows NVENC unavailable: {_error:#}");
                    self.clear_session();
                    self.api = None;
                    self.disabled = true;
                    None
                }
            }
        }

        pub fn reset_session(&mut self) {
            self.clear_session();
        }

        #[cfg(test)]
        pub fn active_state(&self) -> Option<(u32, u32, u32, u32)> {
            let session = self.session.as_ref()?;
            Some((
                session.bitrate,
                u32::MAX,
                session.vbv_bits,
                session.reconfigures,
            ))
        }

        fn clear_session(&mut self) {
            if let (Some(api), Some(session)) = (self.api.as_ref(), self.session.take()) {
                session.destroy(api);
            }
        }

        fn try_encode(
            &mut self,
            surface: Surface<'_>,
            bitrate: u32,
            fps: u32,
            force: bool,
        ) -> Result<Vec<u8>> {
            if self.api.is_none() {
                ensure!(env_enabled(), "NVENC_DISABLED");
                self.api = Some(Api::load()?);
            }
            let key = SessionKey {
                width: surface.width,
                height: surface.height,
                device_raw: surface.device.as_raw() as usize,
            };
            if self.session.as_ref().map(|s| s.key) != Some(key) {
                self.clear_session();
                let api = self.api.as_ref().ok_or_else(|| anyhow!("NVENC_API"))?;
                self.session = Some(Session::open(
                    api,
                    surface,
                    bitrate,
                    fps,
                    self.high_profile,
                )?);
            } else {
                let api = self.api.as_ref().ok_or_else(|| anyhow!("NVENC_API"))?;
                if let Some(session) = self.session.as_mut() {
                    session.reconfigure(api, bitrate, fps)?;
                }
            }
            let api = self.api.as_ref().ok_or_else(|| anyhow!("NVENC_API"))?;
            self.session
                .as_mut()
                .ok_or_else(|| anyhow!("NVENC_SESSION"))?
                .encode(api, surface, force)
        }
    }

    impl Drop for NvencEncoder {
        fn drop(&mut self) {
            self.clear_session();
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::{is_available, NvencEncoder};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiates_nvenc_api_versions_matching_uu_generations() {
        assert_eq!(negotiate_api_version(0x70), None);
        assert_eq!(
            negotiate_api_version(0x80),
            Some(ApiVersion {
                major: 8,
                minor: 0,
                api: 8,
                generation: 0,
            })
        );
        assert_eq!(
            negotiate_api_version(0x81),
            Some(ApiVersion {
                major: 8,
                minor: 1,
                api: 8 | (1 << 24),
                generation: 1,
            })
        );
        assert_eq!(
            negotiate_api_version(0xb1),
            Some(ApiVersion {
                major: 11,
                minor: 1,
                api: 11 | (1 << 24),
                generation: 1,
            })
        );
        assert_eq!(
            negotiate_api_version(0xc0),
            Some(ApiVersion {
                major: 12,
                minor: 0,
                api: 12,
                generation: 2,
            })
        );
        assert_eq!(
            negotiate_api_version(0xc1),
            Some(ApiVersion {
                major: 12,
                minor: 1,
                api: 12 | (1 << 24),
                generation: 3,
            })
        );
        assert_eq!(
            negotiate_api_version(0xc2),
            Some(ApiVersion {
                major: 12,
                minor: 2,
                api: 12 | (2 << 24),
                generation: 4,
            })
        );
        let v13 = negotiate_api_version(0xd0).unwrap();
        assert_eq!(v13.generation, 5);
        assert_eq!(v13.api, 13);
        let packed = struct_versions(v13);
        assert_eq!(packed.function_list, 13 | (2 << 16) | (7 << 28));
        assert_eq!(packed.config, 13 | (9 << 16) | (7 << 28) | (1 << 31));
        assert_eq!(packed.init_params, 13 | (7 << 16) | (7 << 28) | (1 << 31));
        assert_eq!(
            packed.reconfig_params,
            13 | (2 << 16) | (7 << 28) | (1 << 31)
        );
        assert_eq!(packed.preset_config, 13 | (5 << 16) | (7 << 28) | (1 << 31));
        assert_eq!(packed.register_resource, 13 | (5 << 16) | (7 << 28));
        assert_eq!(packed.pic_params, 13 | (7 << 16) | (7 << 28) | (1 << 31));
        assert_eq!(
            packed.lock_bitstream,
            13 | (2 << 16) | (7 << 28) | (1 << 31)
        );
        let future = negotiate_api_version(0xe1).unwrap();
        assert_eq!(future, v13);
    }

    #[test]
    fn computes_nvenc_vbv_buffer_size_across_bitrates_and_frame_rates() {
        assert_eq!(vbv_buffer_bits(4_000_000, 60), 333_333);
        assert_eq!(vbv_buffer_bits(12_000_000, 60), 1_000_000);
        assert_eq!(vbv_buffer_bits(2_000_000, 60), 166_666);
        assert_eq!(vbv_buffer_bits(1_200_000, 15), 400_000);
        assert_eq!(vbv_buffer_bits(120_000_000, 60), 2_000_000);
    }
}

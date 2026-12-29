#[cfg(target_os = "windows")]
mod imp {
    use std::mem::size_of;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use anyhow::{anyhow, Result};
    use bytes::Bytes;
    use tokio::sync::mpsc;
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
        MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_LOOPBACK,
        AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
        WAVEFORMATEXTENSIBLE_0, WAVE_FORMAT_PCM,
    };
    use windows::Win32::Media::KernelStreaming::{
        KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE,
    };
    use windows::Win32::Media::Multimedia::{
        KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    use crate::audio_encoder::{
        convert_to_stereo_48k_f32, OpusAudioFramer, AUDIO_CHANNELS, AUDIO_FRAME_DURATION,
        AUDIO_SAMPLE_RATE,
    };

    const BUFFER_DURATION_100NS: i64 = 1_000_000;
    const POLL_SLEEP: Duration = Duration::from_millis(10);
    const DEVICE_POLL_INTERVAL: Duration = Duration::from_secs(1);
    const REOPEN_BACKOFF: Duration = Duration::from_millis(500);
    const SPEAKER_FRONT_LEFT_RIGHT: u32 = 0x3;

    struct ComGuard {
        should_uninit: bool,
    }

    impl ComGuard {
        fn init() -> Result<Self> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr.is_ok() {
                Ok(Self {
                    should_uninit: true,
                })
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self {
                    should_uninit: false,
                })
            } else {
                Err(anyhow!("COM initialization failed: {hr:?}"))
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct CoTaskMemPtr<T>(*mut T);

    impl<T> Drop for CoTaskMemPtr<T> {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(Some(self.0.cast())) };
            }
        }
    }

    #[derive(Clone, Copy)]
    enum SampleEncoding {
        F32,
        I16,
        I32,
    }

    struct LoopbackFormat {
        sample_rate: u32,
        channels: usize,
        encoding: SampleEncoding,
        auto_converted: bool,
    }

    struct ActiveLoopback {
        device_id: String,
        capture: IAudioCaptureClient,
        client: IAudioClient,
        format: LoopbackFormat,
    }

    impl Drop for ActiveLoopback {
        fn drop(&mut self) {
            unsafe {
                let _ = self.client.Stop();
            }
        }
    }

    fn desired_stereo_f32_format() -> WAVEFORMATEXTENSIBLE {
        let block_align = (AUDIO_CHANNELS * size_of::<f32>()) as u16;
        WAVEFORMATEXTENSIBLE {
            Format: WAVEFORMATEX {
                wFormatTag: WAVE_FORMAT_EXTENSIBLE as u16,
                nChannels: AUDIO_CHANNELS as u16,
                nSamplesPerSec: AUDIO_SAMPLE_RATE,
                nAvgBytesPerSec: AUDIO_SAMPLE_RATE * u32::from(block_align),
                nBlockAlign: block_align,
                wBitsPerSample: 32,
                cbSize: (size_of::<WAVEFORMATEXTENSIBLE>() - size_of::<WAVEFORMATEX>()) as u16,
            },
            Samples: WAVEFORMATEXTENSIBLE_0 {
                wValidBitsPerSample: 32,
            },
            dwChannelMask: SPEAKER_FRONT_LEFT_RIGHT,
            SubFormat: KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
        }
    }

    unsafe fn parse_mix_format(fmt: *const WAVEFORMATEX) -> Result<LoopbackFormat> {
        if fmt.is_null() {
            return Err(anyhow!("null WASAPI mix format"));
        }
        let base = ptr::read_unaligned(fmt);
        let channels = usize::from(base.nChannels);
        let sample_rate = base.nSamplesPerSec;
        let format_tag = base.wFormatTag;
        let bits = base.wBitsPerSample;
        let cb_size = base.cbSize;
        if channels == 0 || sample_rate == 0 {
            return Err(anyhow!("invalid WASAPI mix format"));
        }
        let encoding = if format_tag == WAVE_FORMAT_IEEE_FLOAT as u16 && bits == 32 {
            SampleEncoding::F32
        } else if format_tag == WAVE_FORMAT_PCM as u16 && bits == 16 {
            SampleEncoding::I16
        } else if format_tag == WAVE_FORMAT_PCM as u16 && bits == 32 {
            SampleEncoding::I32
        } else if format_tag == WAVE_FORMAT_EXTENSIBLE as u16
            && usize::from(cb_size)
                >= size_of::<WAVEFORMATEXTENSIBLE>() - size_of::<WAVEFORMATEX>()
        {
            let ext = ptr::read_unaligned(fmt.cast::<WAVEFORMATEXTENSIBLE>());
            let subformat = ext.SubFormat;
            if subformat == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits == 32 {
                SampleEncoding::F32
            } else if subformat == KSDATAFORMAT_SUBTYPE_PCM && bits == 16 {
                SampleEncoding::I16
            } else if subformat == KSDATAFORMAT_SUBTYPE_PCM && bits == 32 {
                SampleEncoding::I32
            } else {
                return Err(anyhow!("unsupported WASAPI extensible format"));
            }
        } else {
            return Err(anyhow!("unsupported WASAPI format tag"));
        };
        Ok(LoopbackFormat {
            sample_rate,
            channels,
            encoding,
            auto_converted: false,
        })
    }

    unsafe fn default_render_device_id(enumerator: &IMMDeviceEnumerator) -> Result<String> {
        let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
        let raw_id = device.GetId()?;
        let guard = CoTaskMemPtr(raw_id.0);
        let id = raw_id.to_string().unwrap_or_default();
        drop(guard);
        Ok(id)
    }

    unsafe fn open_loopback(enumerator: &IMMDeviceEnumerator) -> Result<ActiveLoopback> {
        let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
        let raw_id = device.GetId()?;
        let id_guard = CoTaskMemPtr(raw_id.0);
        let device_id = raw_id.to_string().unwrap_or_default();
        drop(id_guard);

        let desired = desired_stereo_f32_format();
        let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
        let auto_flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        let (client, format) = if client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                auto_flags,
                BUFFER_DURATION_100NS,
                0,
                ptr::addr_of!(desired.Format),
                None,
            )
            .is_ok()
        {
            (
                client,
                LoopbackFormat {
                    sample_rate: AUDIO_SAMPLE_RATE,
                    channels: AUDIO_CHANNELS,
                    encoding: SampleEncoding::F32,
                    auto_converted: true,
                },
            )
        } else {
            drop(client);
            let fallback_client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
            let mix_ptr = fallback_client.GetMixFormat()?;
            let _mix_guard = CoTaskMemPtr(mix_ptr);
            let parsed = parse_mix_format(mix_ptr)?;
            fallback_client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                BUFFER_DURATION_100NS,
                0,
                mix_ptr,
                None,
            )?;
            (fallback_client, parsed)
        };

        let capture: IAudioCaptureClient = client.GetService()?;
        client.Start()?;
        Ok(ActiveLoopback {
            device_id,
            client,
            capture,
            format,
        })
    }

    unsafe fn decode_buffer_to_f32(
        data: *const u8,
        frames: usize,
        format: &LoopbackFormat,
        raw_f32: &mut Vec<f32>,
    ) {
        raw_f32.clear();
        let sample_count = frames.saturating_mul(format.channels);
        if data.is_null() || sample_count == 0 {
            return;
        }
        raw_f32.reserve(sample_count);
        match format.encoding {
            SampleEncoding::F32 => {
                let bytes = std::slice::from_raw_parts(data, sample_count * 4);
                for chunk in bytes.chunks_exact(4) {
                    raw_f32.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                }
            }
            SampleEncoding::I16 => {
                let bytes = std::slice::from_raw_parts(data, sample_count * 2);
                for chunk in bytes.chunks_exact(2) {
                    let v = i16::from_le_bytes([chunk[0], chunk[1]]);
                    raw_f32.push(f32::from(v) / 32768.0);
                }
            }
            SampleEncoding::I32 => {
                let bytes = std::slice::from_raw_parts(data, sample_count * 4);
                for chunk in bytes.chunks_exact(4) {
                    let v = i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                    raw_f32.push((v as f64 / 2_147_483_648.0) as f32);
                }
            }
        }
    }

    fn probe_default_render_endpoint() -> bool {
        unsafe {
            let Ok(enumerator) = CoCreateInstance::<_, IMMDeviceEnumerator>(
                &MMDeviceEnumerator,
                None,
                CLSCTX_ALL,
            ) else {
                return false;
            };
            let ok = enumerator
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .is_ok();
            ok
        }
    }

    pub fn has_default_render_endpoint() -> bool {
        let Ok(_com) = ComGuard::init() else {
            return false;
        };
        probe_default_render_endpoint()
    }

    pub fn run_wasapi_loopback(
        stopped: Arc<AtomicBool>,
        packet_tx: mpsc::Sender<Bytes>,
    ) {
        let Ok(_com) = ComGuard::init() else {
            return;
        };
        run_wasapi_loopback_with_com(stopped, packet_tx);
    }

    fn run_wasapi_loopback_with_com(
        stopped: Arc<AtomicBool>,
        packet_tx: mpsc::Sender<Bytes>,
    ) {
        let Ok(mut framer) = OpusAudioFramer::new() else {
            return;
        };
        let Ok(enumerator) = (unsafe {
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
        }) else {
            return;
        };

        let mut active: Option<ActiveLoopback> = None;
        let mut raw_f32 = Vec::<f32>::with_capacity(4096);
        let mut stereo_48k = Vec::<f32>::with_capacity(4096);
        const IDLE_SILENCE_THRESHOLD: Duration = Duration::from_millis(60);
        let mut last_real_audio_at = Instant::now();
        let mut next_silence_at = Instant::now() + IDLE_SILENCE_THRESHOLD;
        let mut in_idle_silence = false;
        let mut last_device_check = Instant::now();
        let mut next_reopen_at = Instant::now();

        while !stopped.load(Ordering::SeqCst) {
            if active.is_none() && Instant::now() >= next_reopen_at {
                match unsafe { open_loopback(&enumerator) } {
                    Ok(opened) => {
                        active = Some(opened);
                        last_device_check = Instant::now();
                    }
                    Err(_) => {
                        next_reopen_at = Instant::now() + REOPEN_BACKOFF;
                    }
                }
            }

            let mut received_any = false;
            let mut invalidated = false;

            if let Some(loopback) = active.as_ref() {
                loop {
                    if stopped.load(Ordering::SeqCst) {
                        return;
                    }
                    let next_frames = match unsafe { loopback.capture.GetNextPacketSize() } {
                        Ok(n) => n,
                        Err(_) => {
                            invalidated = true;
                            break;
                        }
                    };
                    if next_frames == 0 {
                        break;
                    }

                    let mut data_ptr = ptr::null_mut();
                    let mut num_frames = 0u32;
                    let mut flags = 0u32;
                    if unsafe {
                        loopback.capture.GetBuffer(
                            &mut data_ptr,
                            &mut num_frames,
                            &mut flags,
                            None,
                            None,
                        )
                    }
                    .is_err()
                    {
                        invalidated = true;
                        break;
                    }

                    let frames = num_frames as usize;
                    let silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0;
                    if frames > 0 {
                        received_any = true;
                        if silent {
                            stereo_48k.clear();
                            let dst_frames = if loopback.format.auto_converted
                                || loopback.format.sample_rate == AUDIO_SAMPLE_RATE
                            {
                                frames
                            } else {
                                ((((frames as u64) * u64::from(AUDIO_SAMPLE_RATE))
                                    + (u64::from(loopback.format.sample_rate) / 2))
                                    / u64::from(loopback.format.sample_rate))
                                    as usize
                            };
                            stereo_48k.resize(dst_frames * AUDIO_CHANNELS, 0.0);
                        } else {
                            unsafe {
                                decode_buffer_to_f32(
                                    data_ptr,
                                    frames,
                                    &loopback.format,
                                    &mut raw_f32,
                                );
                            }
                            if loopback.format.auto_converted {
                                stereo_48k.clear();
                                stereo_48k.extend_from_slice(&raw_f32);
                            } else {
                                convert_to_stereo_48k_f32(
                                    &raw_f32,
                                    loopback.format.sample_rate,
                                    loopback.format.channels,
                                    &mut stereo_48k,
                                );
                            }
                        }
                    }

                    if unsafe { loopback.capture.ReleaseBuffer(num_frames) }.is_err() {
                        invalidated = true;
                        break;
                    }

                    if frames > 0 {
                        last_real_audio_at = Instant::now();
                        in_idle_silence = false;
                        if let Ok(packets) = framer.push_interleaved_f32(&stereo_48k) {
                            for packet in packets {
                                if packet_tx.try_send(packet).is_err() && packet_tx.is_closed() {
                                    return;
                                }
                            }
                        }
                    }
                }
            }

            if invalidated {
                active = None;
                framer.clear_pending();
                next_reopen_at = Instant::now() + REOPEN_BACKOFF;
            } else if !received_any {
                if let Some(loopback) = active.as_ref() {
                    if last_device_check.elapsed() >= DEVICE_POLL_INTERVAL {
                        last_device_check = Instant::now();
                        if let Ok(current_id) = unsafe { default_render_device_id(&enumerator) } {
                            if !current_id.is_empty() && current_id != loopback.device_id {
                                active = None;
                                framer.clear_pending();
                                next_reopen_at = Instant::now();
                                continue;
                            }
                        }
                    }
                }

                let now = Instant::now();
                if now.saturating_duration_since(last_real_audio_at) >= IDLE_SILENCE_THRESHOLD {
                    if !in_idle_silence {
                        framer.clear_pending();
                        in_idle_silence = true;
                        next_silence_at = now;
                    }
                    if now >= next_silence_at {
                        if let Ok(silence) = framer.encode_silence_frame() {
                            if packet_tx.try_send(silence).is_err() && packet_tx.is_closed() {
                                return;
                            }
                        }
                        next_silence_at = if now.saturating_duration_since(next_silence_at)
                            >= AUDIO_FRAME_DURATION
                        {
                            now + AUDIO_FRAME_DURATION
                        } else {
                            next_silence_at + AUDIO_FRAME_DURATION
                        };
                    }
                }
                std::thread::sleep(POLL_SLEEP);
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::{has_default_render_endpoint, run_wasapi_loopback};

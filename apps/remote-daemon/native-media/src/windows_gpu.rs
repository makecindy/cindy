#[path = "../../../desktop/native/remote-desktop/windows-gpu.rs"]
mod gpu;
use anyhow::{anyhow, Result};
use openh264::formats::YUVBuffer;
use windows::{
    core::Interface,
    Win32::Graphics::{
        Direct3D11::*,
        Dxgi::{Common::*, *},
    },
};

#[derive(Clone, Copy)]
pub struct Surface<'a> {
    pub device: &'a ID3D11Device,
    pub texture: &'a ID3D11Texture2D,
    pub width: u32,
    pub height: u32,
}

pub struct DesktopGpu {
    pipeline: gpu::CapturePipeline,
    target: ID3D11Texture2D,
    output: ID3D11VideoProcessorOutputView,
    readback: ID3D11Texture2D,
    serial: u64,
    first_acquire: bool,
}

impl DesktopGpu {
    pub fn open([x, y, width, height]: [i32; 4], max_edge: i32) -> Result<Self> {
        let pipeline = gpu::CapturePipeline::open(x, y, max_edge as u32)
            .map_err(|(stage, _)| anyhow!("DESKTOP_GPU_CAPTURE_UNAVAILABLE:{stage}"))?;
        if pipeline.adapter_desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
            return Err(anyhow!("DESKTOP_GPU_SOFTWARE_ADAPTER"));
        }
        let bounds = unsafe { pipeline.output.GetDesc()? }.DesktopCoordinates;
        if bounds != pipeline.rect
            || bounds.left != x
            || bounds.top != y
            || bounds.right - x != width
            || bounds.bottom - y != height
        {
            return Err(anyhow!("DESKTOP_DISPLAY_CHANGED"));
        }
        let (target, output) = gpu::nv12_target(
            &pipeline.device,
            &pipeline.video,
            &pipeline.enumerator,
            pipeline.width,
            pipeline.height,
            false,
        )
        .map_err(|(stage, _)| anyhow!("DESKTOP_GPU_CAPTURE_UNAVAILABLE:{stage}"))?;
        let readback = gpu::texture(
            &pipeline.device,
            &D3D11_TEXTURE2D_DESC {
                Width: pipeline.width,
                Height: pipeline.height,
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
        )?;
        Ok(Self {
            pipeline,
            target,
            output,
            readback,
            serial: 0,
            first_acquire: true,
        })
    }

    pub fn acquire(&mut self, timeout_ms: u32) -> Result<u64> {
        let p = &self.pipeline;
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource = None;
        let timeout = if std::mem::take(&mut self.first_acquire) {
            16
        } else {
            timeout_ms
        };
        match unsafe {
            p.duplication
                .AcquireNextFrame(timeout, &mut info, &mut resource)
        } {
            Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                return Ok(self.serial)
            }
            result => result?,
        }
        let copied = (|| -> Result<()> {
            if self.serial == 0 || info.LastPresentTime != 0 {
                let frame = resource
                    .ok_or_else(|| anyhow!("DESKTOP_CAPTURE_EMPTY"))?
                    .cast::<ID3D11Texture2D>()?;
                let mut desc = D3D11_TEXTURE2D_DESC::default();
                unsafe { frame.GetDesc(&mut desc) };
                if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
                    || desc.Width != (p.rect.right - p.rect.left) as u32
                    || desc.Height != (p.rect.bottom - p.rect.top) as u32
                {
                    return Err(anyhow!("DESKTOP_DISPLAY_CHANGED"));
                }
                unsafe { p.context.CopyResource(&p.source, &frame) };
                self.serial += 1;
            }
            Ok(())
        })();
        unsafe { p.duplication.ReleaseFrame()? };
        copied?;
        Ok(self.serial)
    }

    pub fn convert(&self) -> Result<Surface<'_>> {
        let p = &self.pipeline;
        gpu::convert(&p.video_context, &p.processor, &p.input, &self.output)?;
        Ok(Surface {
            device: &p.device,
            texture: &self.target,
            width: p.width,
            height: p.height,
        })
    }

    pub fn read(&self) -> Result<YUVBuffer> {
        let p = &self.pipeline;
        unsafe {
            p.context.CopyResource(&self.readback, &self.target);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            p.context
                .Map(&self.readback, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let pitch = mapped.RowPitch as usize;
            let result = if !mapped.pData.is_null() && pitch >= p.width as usize {
                let rows = p.height as usize * 3 / 2;
                let data = std::slice::from_raw_parts(mapped.pData as *const u8, pitch * rows);
                crate::windows_capture::nv12_to_i420(
                    data,
                    pitch,
                    p.width as usize,
                    p.height as usize,
                )
            } else {
                Err(anyhow!("DESKTOP_CAPTURE_PITCH_INVALID"))
            };
            p.context.Unmap(&self.readback, 0);
            result
        }
    }
}

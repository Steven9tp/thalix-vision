use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::client_async;
use tokio_tungstenite::tungstenite::Message;
use windows::core::{Interface, GUID, VARIANT};
use windows::Win32::Foundation::E_ACCESSDENIED;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIDevice, IDXGIOutput1, IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_ACCESS_LOST,
    DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Media::Audio::{
    eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX,
};
use windows::Win32::Media::MediaFoundation::{
    CLSID_MSH264EncoderMFT, IMFMediaBuffer, IMFSample, IMFTransform, MFCreateMediaType,
    MFCreateMemoryBuffer, MFCreateSample, MFStartup, MFVideoFormat_H264, MFVideoFormat_NV12,
    MFMediaType_Video, MF_E_TRANSFORM_NEED_MORE_INPUT, MF_E_TRANSFORM_STREAM_CHANGE,
    MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE,
    MF_MT_MAJOR_TYPE, MF_MT_MPEG2_PROFILE, MF_MT_SUBTYPE, MF_VERSION, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
    MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_OUTPUT_DATA_BUFFER, MFT_OUTPUT_STREAM_INFO,
    MFSTARTUP_FULL,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

// ICodecAPI GUIDs for low-latency H.264 encoding
const CODECAPI_AV_LOW_LATENCY_MODE: GUID = GUID::from_u128(0x9c27891a_ed7a_40e1_88e8_b22727a024ee);
const CODECAPI_AV_ENC_VIDEO_FORCE_KEY_FRAME: GUID =
    GUID::from_u128(0x398c1b98_8353_475a_9ef2_8f265d260345);
const CODECAPI_AV_ENC_MPV_DEFAULT_BPICTURE_COUNT: GUID =
    GUID::from_u128(0x8d390aac_dc5c_4200_b57f_814d04babab2);

#[derive(Clone)]
struct CaptureConfig {
    url: String,
    fps: u32,
    max_width: u32,
    bitrate: u32,
}

fn parse_args() -> CaptureConfig {
    let args: Vec<String> = std::env::args().collect();
    let mut cfg = CaptureConfig {
        url: String::new(),
        fps: 30,
        max_width: 1280,
        bitrate: 2_400_000,
    };
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--url" if i + 1 < args.len() => {
                cfg.url = args[i + 1].clone();
                i += 2;
            }
            "--fps" if i + 1 < args.len() => {
                cfg.fps = args[i + 1].parse().unwrap_or(30).clamp(5, 60);
                i += 2;
            }
            "--max-width" if i + 1 < args.len() => {
                cfg.max_width = args[i + 1].parse().unwrap_or(1920).clamp(640, 3840);
                i += 2;
            }
            "--bitrate" if i + 1 < args.len() => {
                cfg.bitrate = args[i + 1].parse().unwrap_or(4_500_000).clamp(500_000, 15_000_000);
                i += 2;
            }
            _ => i += 1,
        }
    }
    cfg
}

fn pack_u64(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | (lo as u64)
}

fn bgra_to_nv12(
    bgra: &[u8],
    src_stride: usize,
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    nv12: &mut Vec<u8>,
) {
    let y_size = dst_w * dst_h;
    let uv_size = dst_w * (dst_h / 2);
    nv12.resize(y_size + uv_size, 0);
    let (y_plane, uv_plane) = nv12.split_at_mut(y_size);

    // Precompute pixel coordinate LUTs (eliminates millions of integer divisions per frame)
    let sx_lut: Vec<usize> = (0..dst_w).map(|dx| ((dx * src_w) / dst_w) * 4).collect();
    let sy_lut: Vec<usize> = (0..dst_h).map(|dy| ((dy * src_h) / dst_h) * src_stride).collect();

    for dy in (0..dst_h).step_by(2) {
        let row0 = sy_lut[dy];
        let row1 = sy_lut[dy + 1];
        let y_row0 = dy * dst_w;
        let y_row1 = (dy + 1) * dst_w;
        let uv_row = (dy / 2) * dst_w;

        for dx in (0..dst_w).step_by(2) {
            let x0 = sx_lut[dx];
            let x1 = sx_lut[dx + 1];

            let p00 = row0 + x0;
            let b00 = bgra[p00] as i32;
            let g00 = bgra[p00 + 1] as i32;
            let r00 = bgra[p00 + 2] as i32;
            y_plane[y_row0 + dx] = (((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16).clamp(0, 255) as u8;

            let p01 = row0 + x1;
            let b01 = bgra[p01] as i32;
            let g01 = bgra[p01 + 1] as i32;
            let r01 = bgra[p01 + 2] as i32;
            y_plane[y_row0 + dx + 1] = (((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16).clamp(0, 255) as u8;

            let p10 = row1 + x0;
            let b10 = bgra[p10] as i32;
            let g10 = bgra[p10 + 1] as i32;
            let r10 = bgra[p10 + 2] as i32;
            y_plane[y_row1 + dx] = (((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16).clamp(0, 255) as u8;

            let p11 = row1 + x1;
            let b11 = bgra[p11] as i32;
            let g11 = bgra[p11 + 1] as i32;
            let r11 = bgra[p11 + 2] as i32;
            y_plane[y_row1 + dx + 1] = (((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16).clamp(0, 255) as u8;

            let u = ((-38 * r00 - 74 * g00 + 112 * b00 + 128) >> 8) + 128;
            let v = ((112 * r00 - 94 * g00 - 18 * b00 + 128) >> 8) + 128;
            uv_plane[uv_row + dx] = u.clamp(0, 255) as u8;
            uv_plane[uv_row + dx + 1] = v.clamp(0, 255) as u8;
        }
    }
}

struct MfH264Encoder {
    mft: IMFTransform,
    width: u32,
    height: u32,
    fps: u32,
    out_buf_size: u32,
    sample_idx: i64,
}

impl MfH264Encoder {
    unsafe fn new(width: u32, height: u32, fps: u32, bitrate: u32) -> windows::core::Result<Self> {
        let mft: IMFTransform = CoCreateInstance(&CLSID_MSH264EncoderMFT, None, CLSCTX_ALL)?;

        // Configure low-latency & no B-frames via ICodecAPI if supported
        if let Ok(codec_api) = mft.cast::<windows::Win32::Media::MediaFoundation::ICodecAPI>() {
            let _ = codec_api.SetValue(&CODECAPI_AV_LOW_LATENCY_MODE, &VARIANT::from(true));
            let _ = codec_api.SetValue(
                &CODECAPI_AV_ENC_MPV_DEFAULT_BPICTURE_COUNT,
                &VARIANT::from(0u32),
            );
        }

        // 1. Set output type (H.264) FIRST
        let out_type = MFCreateMediaType()?;
        out_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        out_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
        out_type.SetUINT32(&MF_MT_AVG_BITRATE, bitrate)?;
        out_type.SetUINT32(&MF_MT_INTERLACE_MODE, 2)?; // MFVideoInterlace_Progressive
        out_type.SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width, height))?;
        out_type.SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps, 1))?;
        out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, 66)?; // eAVEncH264VProfile_Base
        mft.SetOutputType(0, &out_type, 0)?;

        // 2. Set input type (NV12)
        let in_type = MFCreateMediaType()?;
        in_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        in_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
        in_type.SetUINT32(&MF_MT_INTERLACE_MODE, 2)?;
        in_type.SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width, height))?;
        in_type.SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps, 1))?;
        mft.SetInputType(0, &in_type, 0)?;

        mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
        mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;

        let out_info: MFT_OUTPUT_STREAM_INFO = mft.GetOutputStreamInfo(0)?;
        let out_buf_size = out_info.cbSize.max(512 * 1024);

        Ok(Self {
            mft,
            width,
            height,
            fps,
            out_buf_size,
            sample_idx: 0,
        })
    }

    unsafe fn encode(&mut self, nv12: &[u8], force_keyframe: bool) -> windows::core::Result<Vec<Vec<u8>>> {
        if force_keyframe {
            if let Ok(codec_api) = self
                .mft
                .cast::<windows::Win32::Media::MediaFoundation::ICodecAPI>()
            {
                let _ = codec_api.SetValue(
                    &CODECAPI_AV_ENC_VIDEO_FORCE_KEY_FRAME,
                    &VARIANT::from(1u32),
                );
            }
        }

        let in_sample: IMFSample = MFCreateSample()?;
        let in_buf: IMFMediaBuffer = MFCreateMemoryBuffer(nv12.len() as u32)?;
        let mut dst_ptr: *mut u8 = ptr::null_mut();
        in_buf.Lock(&mut dst_ptr, None, None)?;
        ptr::copy_nonoverlapping(nv12.as_ptr(), dst_ptr, nv12.len());
        in_buf.Unlock()?;
        in_buf.SetCurrentLength(nv12.len() as u32)?;
        in_sample.AddBuffer(&in_buf)?;

        let frame_dur = 10_000_000i64 / (self.fps as i64);
        in_sample.SetSampleTime(self.sample_idx * frame_dur)?;
        in_sample.SetSampleDuration(frame_dur)?;
        self.sample_idx += 1;

        self.mft.ProcessInput(0, &in_sample, 0)?;

        let mut packets = Vec::new();
        loop {
            let out_sample: IMFSample = MFCreateSample()?;
            let out_buf: IMFMediaBuffer = MFCreateMemoryBuffer(self.out_buf_size)?;
            out_sample.AddBuffer(&out_buf)?;

            let mut out_data = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: 0,
                pSample: std::mem::ManuallyDrop::new(Some(out_sample.clone())),
                dwStatus: 0,
                pEvents: std::mem::ManuallyDrop::new(None),
            }];
            let mut status = 0u32;
            let res = self.mft.ProcessOutput(0, &mut out_data, &mut status);
            std::mem::ManuallyDrop::drop(&mut out_data[0].pSample);
            std::mem::ManuallyDrop::drop(&mut out_data[0].pEvents);

            match res {
                Ok(()) => {
                    if let Ok(buf) = out_sample.ConvertToContiguousBuffer() {
                        let mut ptr_out: *mut u8 = ptr::null_mut();
                        let mut cur_len = 0u32;
                        if buf.Lock(&mut ptr_out, None, Some(&mut cur_len)).is_ok() {
                            if cur_len > 0 {
                                let slice = std::slice::from_raw_parts(ptr_out, cur_len as usize);
                                packets.push(slice.to_vec());
                            }
                            let _ = buf.Unlock();
                        }
                    }
                }
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => break,
                Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    let info = self.mft.GetOutputStreamInfo(0)?;
                    self.out_buf_size = info.cbSize.max(512 * 1024);
                    continue;
                }
                Err(_) => break,
            }
        }
        Ok(packets)
    }
}

struct DxgiCapturer {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    dupl: IDXGIOutputDuplication,
    staging: Option<ID3D11Texture2D>,
    bgra_buf: Vec<u8>,
    width: u32,
    height: u32,
}

impl DxgiCapturer {
    unsafe fn new() -> windows::core::Result<Self> {
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            None,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
        let device = device.unwrap();
        let context = context.unwrap();

        let dxgi_dev: IDXGIDevice = device.cast()?;
        let adapter = dxgi_dev.GetAdapter()?;
        let output = adapter.EnumOutputs(0)?;
        let output1: IDXGIOutput1 = output.cast()?;
        let dupl = output1.DuplicateOutput(&device)?;
        let desc = dupl.GetDesc();

        Ok(Self {
            device,
            context,
            dupl,
            staging: None,
            bgra_buf: Vec::new(),
            width: desc.ModeDesc.Width,
            height: desc.ModeDesc.Height,
        })
    }

    unsafe fn grab_bgra(&mut self, timeout_ms: u32) -> Result<Option<usize>, windows::core::Error> {
        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        match self.dupl.AcquireNextFrame(timeout_ms, &mut frame_info, &mut resource) {
            Ok(()) => {}
            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
            Err(e) => return Err(e),
        }

        let res = (|| -> windows::core::Result<Option<usize>> {
            let tex: ID3D11Texture2D = resource.unwrap().cast()?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            tex.GetDesc(&mut desc);
            self.width = desc.Width;
            self.height = desc.Height;

            if self.staging.is_none() {
                let mut sdesc = desc;
                sdesc.Usage = D3D11_USAGE_STAGING;
                sdesc.BindFlags = 0;
                sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                sdesc.MiscFlags = 0;
                let mut st: Option<ID3D11Texture2D> = None;
                self.device.CreateTexture2D(&sdesc, None, Some(&mut st))?;
                self.staging = st;
            }

            let staging = self.staging.as_ref().unwrap();
            self.context.CopyResource(staging, &tex);

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let stride = mapped.RowPitch as usize;
            let total = stride * (self.height as usize);
            if self.bgra_buf.len() != total {
                self.bgra_buf.resize(total, 0);
            }
            ptr::copy_nonoverlapping(mapped.pData as *const u8, self.bgra_buf.as_mut_ptr(), total);
            self.context.Unmap(staging, 0);
            Ok(Some(stride))
        })();

        let _ = self.dupl.ReleaseFrame();
        res
    }
}

fn spawn_video_thread(
    cfg: CaptureConfig,
    tx: mpsc::Sender<Vec<u8>>,
    keyframe_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
) {
    std::thread::spawn(move || unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        if MFStartup(MF_VERSION, MFSTARTUP_FULL).is_err() {
            return;
        }

        let start = Instant::now();
        let frame_interval = Duration::from_millis((1000 / cfg.fps.max(1)) as u64);
        let mut nv12_buf: Vec<u8> = Vec::new();

        while !stop_flag.load(Ordering::Relaxed) {
            let Ok(mut cap) = DxgiCapturer::new() else {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            };

            let scale = if cap.width > cfg.max_width {
                cfg.max_width as f32 / cap.width as f32
            } else {
                1.0
            };
            let dst_w = (((cap.width as f32 * scale) as u32) & !1).max(320);
            let dst_h = (((cap.height as f32 * scale) as u32) & !1).max(180);

            let Ok(mut enc) = MfH264Encoder::new(dst_w, dst_h, cfg.fps, cfg.bitrate) else {
                std::thread::sleep(Duration::from_millis(1000));
                continue;
            };

            let mut last_kf = Instant::now() - Duration::from_secs(5);
            let mut last_nv12_ready = false;

            while !stop_flag.load(Ordering::Relaxed) {
                let t0 = Instant::now();
                let need_kf = keyframe_flag.swap(false, Ordering::AcqRel)
                    || last_kf.elapsed() >= Duration::from_secs(2);

                match cap.grab_bgra(12) {
                    Ok(Some(stride)) => {
                        bgra_to_nv12(
                            &cap.bgra_buf,
                            stride,
                            cap.width as usize,
                            cap.height as usize,
                            dst_w as usize,
                            dst_h as usize,
                            &mut nv12_buf,
                        );
                        last_nv12_ready = true;
                        if let Ok(pkts) = enc.encode(&nv12_buf, need_kf) {
                            if need_kf {
                                last_kf = Instant::now();
                            }
                            let ts_ms = start.elapsed().as_millis() as u32;
                            for p in pkts {
                                let mut msg = Vec::with_capacity(5 + p.len());
                                msg.push(0x01);
                                msg.extend_from_slice(&ts_ms.to_be_bytes());
                                msg.extend_from_slice(&p);
                                let _ = tx.try_send(msg);
                            }
                        }
                    }
                    Ok(None) => {
                        // Static screen: if a viewer just requested a keyframe, re-encode last frame
                        if need_kf && last_nv12_ready {
                            if let Ok(pkts) = enc.encode(&nv12_buf, true) {
                                last_kf = Instant::now();
                                let ts_ms = start.elapsed().as_millis() as u32;
                                for p in pkts {
                                    let mut msg = Vec::with_capacity(5 + p.len());
                                    msg.push(0x01);
                                    msg.extend_from_slice(&ts_ms.to_be_bytes());
                                    msg.extend_from_slice(&p);
                                    let _ = tx.try_send(msg);
                                }
                            }
                        }
                    }
                    Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST || e.code() == E_ACCESSDENIED => {
                        break;
                    }
                    Err(_) => {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }

                let elapsed = t0.elapsed();
                if elapsed < frame_interval {
                    std::thread::sleep(frame_interval - elapsed);
                }
            }
        }
    });
}

fn spawn_audio_thread(
    tx: mpsc::Sender<Vec<u8>>,
    audio_enabled: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
) {
    std::thread::spawn(move || unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let start = Instant::now();

        while !stop_flag.load(Ordering::Relaxed) {
            if !audio_enabled.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(80));
                continue;
            }

            let Ok(enumerator): windows::core::Result<IMMDeviceEnumerator> =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
            else {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            };
            let Ok(device) = enumerator.GetDefaultAudioEndpoint(eRender, eConsole) else {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            };
            let Ok(audio_client): windows::core::Result<IAudioClient> =
                device.Activate(CLSCTX_ALL, None)
            else {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            };

            let Ok(mix_ptr) = audio_client.GetMixFormat() else {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            };
            let mix_fmt: WAVEFORMATEX = *mix_ptr;
            let src_rate = mix_fmt.nSamplesPerSec.max(8000);
            let src_ch = mix_fmt.nChannels.max(1) as usize;
            let bits = mix_fmt.wBitsPerSample;
            let is_float = mix_fmt.wFormatTag == 3 || (mix_fmt.wFormatTag == 0xFFFE && bits == 32);

            let init_res = audio_client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                200_000, // 20ms low-latency buffer
                0,
                mix_ptr,
                None,
            );
            CoTaskMemFree(Some(mix_ptr as *const _));
            if init_res.is_err() {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }

            let Ok(capture_client): windows::core::Result<IAudioCaptureClient> =
                audio_client.GetService()
            else {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            };

            if audio_client.Start().is_err() {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }

            let mut out_samples: Vec<i16> = Vec::with_capacity(1920);
            let mut resample_acc = 0.0f64;
            let step = src_rate as f64 / 48000.0;

            while !stop_flag.load(Ordering::Relaxed) && audio_enabled.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(4));
                loop {
                    let Ok(pkt_len) = capture_client.GetNextPacketSize() else {
                        break;
                    };
                    if pkt_len == 0 {
                        break;
                    }
                    let mut data_ptr: *mut u8 = ptr::null_mut();
                    let mut num_frames = 0u32;
                    let mut flags = 0u32;
                    if capture_client
                        .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                        .is_err()
                    {
                        break;
                    }

                    let silent = (flags & 0x2) != 0;
                    let frames = num_frames as usize;
                    let mut mono_in: Vec<f32> = Vec::with_capacity(frames);
                    if silent || data_ptr.is_null() {
                        mono_in.resize(frames, 0.0);
                    } else if is_float {
                        let fslice =
                            std::slice::from_raw_parts(data_ptr as *const f32, frames * src_ch);
                        for f in 0..frames {
                            let mut sum = 0.0f32;
                            for c in 0..src_ch {
                                sum += fslice[f * src_ch + c];
                            }
                            mono_in.push((sum / src_ch as f32).clamp(-1.0, 1.0));
                        }
                    } else if bits == 16 {
                        let islice =
                            std::slice::from_raw_parts(data_ptr as *const i16, frames * src_ch);
                        for f in 0..frames {
                            let mut sum = 0.0f32;
                            for c in 0..src_ch {
                                sum += (islice[f * src_ch + c] as f32) / 32768.0;
                            }
                            mono_in.push((sum / src_ch as f32).clamp(-1.0, 1.0));
                        }
                    }

                    let _ = capture_client.ReleaseBuffer(num_frames);

                    // Resample to 48 kHz mono PCM16
                    while (resample_acc as usize) < mono_in.len() {
                        let idx = resample_acc as usize;
                        let s = (mono_in[idx] * 32767.0).clamp(-32768.0, 32767.0) as i16;
                        out_samples.push(s);
                        resample_acc += step;
                    }
                    resample_acc -= mono_in.len() as f64;
                    if resample_acc < 0.0 {
                        resample_acc = 0.0;
                    }

                    while out_samples.len() >= 960 {
                        let ts_ms = start.elapsed().as_millis() as u32;
                        let mut msg = Vec::with_capacity(5 + 1920);
                        msg.push(0x02);
                        msg.extend_from_slice(&ts_ms.to_be_bytes());
                        for s in out_samples.drain(..960) {
                            msg.extend_from_slice(&s.to_le_bytes());
                        }
                        let _ = tx.try_send(msg);
                    }
                }
            }

            let _ = audio_client.Stop();
        }
    });
}

#[tokio::main]
async fn main() {
    let cfg = parse_args();
    if cfg.url.is_empty() {
        eprintln!("Usage: thalix_capture --url ws://host:8081/ingest/pc_id?token=...");
        std::process::exit(1);
    }

    let (vid_tx, mut vid_rx) = mpsc::channel::<Vec<u8>>(2);
    let (aud_tx, mut aud_rx) = mpsc::channel::<Vec<u8>>(12);
    let keyframe_flag = Arc::new(AtomicBool::new(true));
    let audio_enabled = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::new(AtomicBool::new(false));

    spawn_video_thread(
        cfg.clone(),
        vid_tx,
        Arc::clone(&keyframe_flag),
        Arc::clone(&stop_flag),
    );
    spawn_audio_thread(
        aud_tx,
        Arc::clone(&audio_enabled),
        Arc::clone(&stop_flag),
    );

    let host_port = cfg
        .url
        .strip_prefix("ws://")
        .or_else(|| cfg.url.strip_prefix("wss://"))
        .unwrap_or(&cfg.url)
        .split('/')
        .next()
        .unwrap_or("127.0.0.1:8081")
        .to_string();

    while !stop_flag.load(Ordering::Relaxed) {
        let tcp_res = TcpStream::connect(&host_port).await;
        let Ok(tcp) = tcp_res else {
            audio_enabled.store(false, Ordering::Release);
            tokio::time::sleep(Duration::from_millis(1000)).await;
            continue;
        };
        let _ = tcp.set_nodelay(true);
        match client_async(&cfg.url, tcp).await {
            Ok((ws_stream, _)) => {
                keyframe_flag.store(true, Ordering::Release);
                let (mut ws_tx, mut ws_rx) = ws_stream.split();
                let kf_reader = Arc::clone(&keyframe_flag);
                let aud_reader = Arc::clone(&audio_enabled);
                let udp_target: Arc<Mutex<Option<(String, u32)>>> = Arc::new(Mutex::new(None));
                let udp_target_reader = Arc::clone(&udp_target);
                let server_host = host_port.split(':').next().unwrap_or("127.0.0.1").to_string();

                let reader = tokio::spawn(async move {
                    while let Some(Ok(msg)) = ws_rx.next().await {
                        if let Message::Text(txt) = msg {
                            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) {
                                match v.get("type").and_then(|t| t.as_str()) {
                                    Some("keyframe") => {
                                        kf_reader.store(true, Ordering::Release);
                                    }
                                    Some("audio_control") => {
                                        let en = v
                                            .get("enabled")
                                            .and_then(|b| b.as_bool())
                                            .unwrap_or(false);
                                        aud_reader.store(en, Ordering::Release);
                                    }
                                    Some("udp_ready") => {
                                        let uport = v.get("udp_port").and_then(|p| p.as_u64()).unwrap_or(0) as u16;
                                        let ukey = v.get("udp_key").and_then(|k| k.as_u64()).unwrap_or(0) as u32;
                                        if uport > 0 && ukey != 0 {
                                            *udp_target_reader.lock().await = Some((format!("{}:{}", server_host, uport), ukey));
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                });

                let udp_sock = UdpSocket::bind("0.0.0.0:0").await.ok();
                let mut frame_seq: u32 = 1;
                let mut udp_pkt = Vec::with_capacity(1240);

                loop {
                    let pkt = tokio::select! {
                        biased;
                        Some(a) = aud_rx.recv() => a,
                        Some(v) = vid_rx.recv() => v,
                        else => break,
                    };
                    let target_opt = udp_target.lock().await.clone();
                    if let (Some(ref sock), Some((ref dest, ukey))) = (&udp_sock, target_opt) {
                        if pkt.len() > 5 {
                            let kind = pkt[0];
                            let ts_bytes = &pkt[1..5];
                            let payload = &pkt[5..];
                            let fid = frame_seq;
                            frame_seq = frame_seq.wrapping_add(1);
                            let total = ((payload.len() + 1199) / 1200).max(1);
                            if total <= 512 {
                                for (idx, chunk) in payload.chunks(1200).enumerate() {
                                    udp_pkt.clear();
                                    udp_pkt.extend_from_slice(&[0x54, 0x49, kind, 0]);
                                    udp_pkt.extend_from_slice(&ukey.to_be_bytes());
                                    udp_pkt.extend_from_slice(&fid.to_be_bytes());
                                    udp_pkt.extend_from_slice(ts_bytes);
                                    udp_pkt.extend_from_slice(&(idx as u16).to_be_bytes());
                                    udp_pkt.extend_from_slice(&(total as u16).to_be_bytes());
                                    udp_pkt.extend_from_slice(chunk);
                                    let _ = sock.send_to(&udp_pkt, dest).await;
                                }
                                continue;
                            }
                        }
                    }
                    if ws_tx.send(Message::Binary(pkt)).await.is_err() {
                        break;
                    }
                }
                audio_enabled.store(false, Ordering::Release);
                reader.abort();
            }
            Err(_) => {
                audio_enabled.store(false, Ordering::Release);
                tokio::time::sleep(Duration::from_millis(1000)).await;
            }
        }
    }
}

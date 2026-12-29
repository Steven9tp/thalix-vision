use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use audiopus::coder::Encoder as OpusEncoder;
use audiopus::{Application, Bitrate, Channels, SampleRate};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, Mutex, RwLock};
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264, MIME_TYPE_OPUS};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::{APIBuilder, API};
use webrtc::ice::network_type::NetworkType;
use webrtc::ice::udp_mux::{UDPMuxDefault, UDPMuxParams};
use webrtc::ice::udp_network::UDPNetwork;
use webrtc::ice_transport::ice_connection_state::RTCIceConnectionState;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

type HmacSha256 = Hmac<Sha256>;

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_UDP_KEY: AtomicU64 = AtomicU64::new(0x5448_0001);
const UDP_CHUNK_SIZE: usize = 1200;

enum WsOut {
    Text(String),
    Pong(Vec<u8>),
}

/// Persistent media channel per pc_id so connected TVs/Admins keep receiving
/// seamlessly across phone/PC reconnects, screen-off/on, rotation, or restarts.
struct Channel {
    session_id: u64,
    udp_key: u32,
    video_track: Arc<TrackLocalStaticSample>,
    audio_track: Arc<TrackLocalStaticSample>,
    active: AtomicBool,
    video_frames: AtomicU64,
    video_bytes: AtomicU64,
    audio_frames: AtomicU64,
    tx_frame_seq: AtomicU64,
    cmd_tx: Mutex<Option<mpsc::UnboundedSender<WsOut>>>,
    last_sps_pps: Mutex<Option<Bytes>>,
    last_keyframe: Mutex<Option<Bytes>>,
    peers: Mutex<Vec<Weak<RTCPeerConnection>>>,
    native_subs: Mutex<HashMap<SocketAddr, (bool, Instant)>>,
    last_kf_req: Mutex<Instant>,
}

impl Channel {
    fn new(pc_id: &str) -> Self {
        let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
        let udp_key = (NEXT_UDP_KEY.fetch_add(1, Ordering::Relaxed) as u32) ^ 0xA55A_1234;
        let udp_key = if udp_key == 0 { 1 } else { udp_key };
        let video_track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_H264.to_owned(),
                ..Default::default()
            },
            "video".to_owned(),
            format!("thalix-{}", pc_id),
        ));
        let audio_track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_OPUS.to_owned(),
                ..Default::default()
            },
            "audio".to_owned(),
            format!("thalix-{}", pc_id),
        ));
        Self {
            session_id,
            udp_key,
            video_track,
            audio_track,
            active: AtomicBool::new(false),
            video_frames: AtomicU64::new(0),
            video_bytes: AtomicU64::new(0),
            audio_frames: AtomicU64::new(0),
            tx_frame_seq: AtomicU64::new(1),
            cmd_tx: Mutex::new(None),
            last_sps_pps: Mutex::new(None),
            last_keyframe: Mutex::new(None),
            peers: Mutex::new(Vec::new()),
            native_subs: Mutex::new(HashMap::new()),
            last_kf_req: Mutex::new(Instant::now() - Duration::from_secs(5)),
        }
    }

    async fn add_peer(&self, peer: &Arc<RTCPeerConnection>) {
        let mut list = self.peers.lock().await;
        list.retain(|w| w.strong_count() > 0);
        list.push(Arc::downgrade(peer));
    }

    async fn close_all_peers(&self) {
        let weak_list: Vec<Weak<RTCPeerConnection>> = {
            let mut list = self.peers.lock().await;
            std::mem::take(&mut *list)
        };
        for w in weak_list {
            if let Some(p) = w.upgrade() {
                let _ = p.close().await;
            }
        }
    }

    async fn send_cmd(&self, cmd: &str) {
        if let Some(tx) = self.cmd_tx.lock().await.as_ref() {
            let _ = tx.send(WsOut::Text(cmd.to_string()));
        }
    }
}

struct AppState {
    api: API,
    secret: String,
    channels: RwLock<HashMap<String, Arc<Channel>>>,
    udp_keys: RwLock<HashMap<u32, (String, Arc<Channel>)>>,
    audio_pc_id: RwLock<Option<String>>,
    media_udp: Arc<UdpSocket>,
    media_udp_port: u16,
}

impl AppState {
    async fn get_or_create_channel(&self, pc_id: &str) -> Arc<Channel> {
        {
            let map = self.channels.read().await;
            if let Some(ch) = map.get(pc_id) {
                return Arc::clone(ch);
            }
        }
        let mut map = self.channels.write().await;
        Arc::clone(
            map.entry(pc_id.to_string())
                .or_insert_with(|| Arc::new(Channel::new(pc_id))),
        )
    }

    async fn active_publishers_with_sessions(&self) -> (Vec<String>, HashMap<String, u64>) {
        let map = self.channels.read().await;
        let mut pubs = Vec::new();
        let mut sessions = HashMap::new();
        for (k, ch) in map.iter() {
            if ch.active.load(Ordering::Acquire) {
                pubs.push(k.clone());
                sessions.insert(k.clone(), ch.session_id);
            }
        }
        (pubs, sessions)
    }
}

#[derive(Deserialize)]
struct IngestQuery {
    token: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct SdpPayload {
    sdp: String,
    #[serde(rename = "type")]
    sdp_type: String,
}

#[derive(Deserialize)]
struct AudioTargetPayload {
    pc_id: Option<String>,
}

fn verify_token(secret: &str, pc_id: &str, token: Option<&str>) -> bool {
    if secret.is_empty() {
        return true;
    }
    let Some(tok) = token else {
        return false;
    };
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(pc_id.as_bytes());
    let expected = hex::encode(mac.finalize().into_bytes());
    expected.eq_ignore_ascii_case(tok.trim())
}

/// Scans Annex-B NAL units (00 00 01 or 00 00 00 01).
/// Returns (extracted_sps_pps_bytes, has_idr, has_sps_or_pps_inline).
fn extract_sps_pps_and_check_idr(data: &[u8]) -> (Option<Vec<u8>>, bool, bool) {
    let mut starts: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                starts.push((i, i + 3));
                i += 3;
                continue;
            } else if data[i + 2] == 0 && i + 3 < data.len() && data[i + 3] == 1 {
                starts.push((i, i + 4));
                i += 4;
                continue;
            }
        }
        i += 1;
    }
    let mut sps_pps = Vec::new();
    let mut has_idr = false;
    let mut has_sps = false;
    let mut has_pps = false;
    for idx in 0..starts.len() {
        let (sc_start, nal_pos) = starts[idx];
        let nal_end = if idx + 1 < starts.len() {
            starts[idx + 1].0
        } else {
            data.len()
        };
        if nal_pos < nal_end {
            let nal_type = data[nal_pos] & 0x1F;
            if nal_type == 7 {
                has_sps = true;
                sps_pps.extend_from_slice(&data[sc_start..nal_end]);
            } else if nal_type == 8 {
                has_pps = true;
                sps_pps.extend_from_slice(&data[sc_start..nal_end]);
            } else if nal_type == 5 {
                has_idr = true;
            }
        }
    }
    let extracted = if !sps_pps.is_empty() {
        Some(sps_pps)
    } else {
        None
    };
    (extracted, has_idr, has_sps && has_pps)
}

async fn health_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (pubs, sessions) = state.active_publishers_with_sessions().await;
    let map = state.channels.read().await;
    let mut stats = serde_json::Map::new();
    for (k, ch) in map.iter() {
        let has_sps_pps = ch.last_sps_pps.lock().await.is_some();
        let has_keyframe = ch.last_keyframe.lock().await.is_some();
        stats.insert(
            k.clone(),
            serde_json::json!({
                "active": ch.active.load(Ordering::Acquire),
                "session_id": ch.session_id,
                "video_frames": ch.video_frames.load(Ordering::Relaxed),
                "video_bytes": ch.video_bytes.load(Ordering::Relaxed),
                "audio_frames": ch.audio_frames.load(Ordering::Relaxed),
                "has_sps_pps": has_sps_pps,
                "has_keyframe": has_keyframe,
            }),
        );
    }
    Json(serde_json::json!({
        "ok": true,
        "publishers": pubs,
        "sessions": sessions,
        "stats": stats,
    }))
}

async fn publishers_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (pubs, sessions) = state.active_publishers_with_sessions().await;
    Json(serde_json::json!({ "publishers": pubs, "sessions": sessions }))
}

async fn keyframe_handler(
    Path(pc_id): Path<String>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let key = pc_id.trim().to_lowercase();
    let ch = {
        let map = state.channels.read().await;
        map.get(&key)
            .filter(|c| c.active.load(Ordering::Acquire))
            .cloned()
    };
    if let Some(channel) = ch {
        channel.send_cmd(r#"{"type":"keyframe"}"#).await;
        (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "ok": false, "detail": "Publisher not active" })),
        )
            .into_response()
    }
}

async fn audio_target_handler(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<AudioTargetPayload>,
) -> impl IntoResponse {
    let new_target = payload
        .pc_id
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let old_target = {
        let mut guard = state.audio_pc_id.write().await;
        let prev = guard.clone();
        *guard = new_target.clone();
        prev
    };

    let old_ch = if let Some(ref old_id) = old_target {
        if new_target.as_deref() != Some(old_id.as_str()) {
            state.channels.read().await.get(old_id).cloned()
        } else {
            None
        }
    } else {
        None
    };

    let new_ch = if let Some(ref new_id) = new_target {
        state.channels.read().await.get(new_id).cloned()
    } else {
        None
    };

    if let Some(ch) = old_ch {
        ch.send_cmd(r#"{"type":"audio_control","enabled":false}"#).await;
    }
    if let Some(ch) = new_ch {
        ch.send_cmd(r#"{"type":"audio_control","enabled":true}"#).await;
    }

    Json(serde_json::json!({ "ok": true }))
}

async fn subscribe_handler(
    Path(pc_id): Path<String>,
    State(state): State<Arc<AppState>>,
    Json(offer): Json<SdpPayload>,
) -> impl IntoResponse {
    let key = pc_id.trim().to_lowercase();
    let channel = {
        let map = state.channels.read().await;
        map.get(&key)
            .filter(|ch| ch.active.load(Ordering::Acquire))
            .cloned()
    };

    let Some(channel) = channel else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "detail": "Publisher not active" })),
        )
            .into_response();
    };

    let Ok(peer) = state
        .api
        .new_peer_connection(RTCConfiguration {
            ice_servers: vec![],
            ..Default::default()
        })
        .await
    else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "detail": "Failed to create peer connection" })),
        )
            .into_response();
    };

    let peer = Arc::new(peer);
    channel.add_peer(&peer).await;
    let Ok(video_sender) = peer
        .add_track(Arc::clone(&channel.video_track) as Arc<dyn TrackLocal + Send + Sync>)
        .await
    else {
        let _ = peer.close().await;
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "detail": "Failed to add video track" })),
        )
            .into_response();
    };

    let Ok(audio_sender) = peer
        .add_track(Arc::clone(&channel.audio_track) as Arc<dyn TrackLocal + Send + Sync>)
        .await
    else {
        let _ = peer.close().await;
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "detail": "Failed to add audio track" })),
        )
            .into_response();
    };

    // Drain video RTCP (PLI/FIR) so packet loss on Wi-Fi triggers immediate keyframe recovery
    let ch_for_rtcp = Arc::clone(&channel);
    tokio::spawn(async move {
        let mut last_pli = Instant::now() - Duration::from_secs(5);
        let mut rtcp_buf = vec![0u8; 1500];
        while let Ok((pkts, _)) = video_sender.read(&mut rtcp_buf).await {
            if !pkts.is_empty() && last_pli.elapsed() >= Duration::from_millis(180) {
                last_pli = Instant::now();
                ch_for_rtcp.send_cmd(r#"{"type":"keyframe"}"#).await;
            }
        }
    });

    // Drain audio RTCP so the sender buffer never backs up
    tokio::spawn(async move {
        let mut rtcp_buf = vec![0u8; 1500];
        while audio_sender.read(&mut rtcp_buf).await.is_ok() {}
    });

    let peer_cleanup = Arc::clone(&peer);
    peer.on_ice_connection_state_change(Box::new(move |st: RTCIceConnectionState| {
        let p = Arc::clone(&peer_cleanup);
        Box::pin(async move {
            if matches!(
                st,
                RTCIceConnectionState::Failed | RTCIceConnectionState::Closed
            ) {
                let _ = p.close().await;
            } else if matches!(st, RTCIceConnectionState::Disconnected) {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    if matches!(
                        p.ice_connection_state(),
                        RTCIceConnectionState::Disconnected | RTCIceConnectionState::Failed
                    ) {
                        let _ = p.close().await;
                    }
                });
            }
        })
    }));

    let Ok(remote_desc) = RTCSessionDescription::offer(offer.sdp) else {
        let _ = peer.close().await;
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "detail": "Invalid SDP offer" })),
        )
            .into_response();
    };

    if peer.set_remote_description(remote_desc).await.is_err() {
        let _ = peer.close().await;
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "detail": "Failed to set remote description" })),
        )
            .into_response();
    }

    let Ok(answer) = peer.create_answer(None).await else {
        let _ = peer.close().await;
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "detail": "Failed to create answer" })),
        )
            .into_response();
    };

    let mut gather_complete = peer.gathering_complete_promise().await;
    if peer.set_local_description(answer).await.is_err() {
        let _ = peer.close().await;
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "detail": "Failed to set local description" })),
        )
            .into_response();
    }

    let _ = tokio::time::timeout(Duration::from_secs(3), gather_complete.recv()).await;

    let Some(local_desc) = peer.local_description().await else {
        let _ = peer.close().await;
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "detail": "Missing local description" })),
        )
            .into_response();
    };

    channel.send_cmd(r#"{"type":"keyframe"}"#).await;
    if let Some(kf) = channel.last_keyframe.lock().await.clone() {
        let vt = Arc::clone(&channel.video_track);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            let _ = vt
                .write_sample(&Sample {
                    data: kf,
                    duration: Duration::from_millis(33),
                    ..Default::default()
                })
                .await;
        });
    }

    Json(SdpPayload {
        sdp: local_desc.sdp,
        sdp_type: "answer".to_string(),
    })
    .into_response()
}

async fn relay_to_native_tvs(
    media_udp: &UdpSocket,
    channel: &Channel,
    kind: u8,
    is_key: bool,
    ts_ms: u32,
    payload: &[u8],
) {
    if payload.is_empty() {
        return;
    }
    let targets: Vec<SocketAddr> = {
        let mut subs = channel.native_subs.lock().await;
        subs.retain(|_, (_, seen)| seen.elapsed() < Duration::from_secs(6));
        subs.iter()
            .filter_map(|(addr, (wants_audio, _))| {
                if kind == 0x01 || *wants_audio {
                    Some(*addr)
                } else {
                    None
                }
            })
            .collect()
    };
    if targets.is_empty() {
        return;
    }
    let frame_id = channel.tx_frame_seq.fetch_add(1, Ordering::Relaxed) as u32;
    let total_frags = ((payload.len() + UDP_CHUNK_SIZE - 1) / UDP_CHUNK_SIZE).max(1);
    if total_frags > 65535 {
        return;
    }
    let flags: u8 = if is_key { 1 } else { 0 };
    let mut pkt = Vec::with_capacity(16 + UDP_CHUNK_SIZE);
    for (idx, chunk) in payload.chunks(UDP_CHUNK_SIZE).enumerate() {
        pkt.clear();
        pkt.extend_from_slice(&[0x54, 0x58, kind, flags]);
        pkt.extend_from_slice(&frame_id.to_be_bytes());
        pkt.extend_from_slice(&ts_ms.to_be_bytes());
        pkt.extend_from_slice(&(idx as u16).to_be_bytes());
        pkt.extend_from_slice(&(total_frags as u16).to_be_bytes());
        pkt.extend_from_slice(chunk);
        for addr in &targets {
            let _ = media_udp.send_to(&pkt, addr).await;
        }
    }
}

struct ReassemblyEntry {
    created: Instant,
    ts_ms: u32,
    total: usize,
    received: usize,
    parts: Vec<Option<Vec<u8>>>,
}

fn spawn_media_udp_loop(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut buf = vec![0u8; 2048];
        let mut asm: HashMap<(u32, u8, u32), ReassemblyEntry> = HashMap::new();
        let mut last_ts_map: HashMap<u32, u32> = HashMap::new();
        let mut opus_48 = OpusEncoder::new(SampleRate::Hz48000, Channels::Mono, Application::LowDelay).ok();
        if let Some(ref mut enc) = opus_48 {
            let _ = enc.set_bitrate(Bitrate::BitsPerSecond(48_000));
            let _ = enc.set_inband_fec(true);
        }
        let mut opus_24 = OpusEncoder::new(SampleRate::Hz24000, Channels::Mono, Application::LowDelay).ok();
        if let Some(ref mut enc) = opus_24 {
            let _ = enc.set_bitrate(Bitrate::BitsPerSecond(48_000));
            let _ = enc.set_inband_fec(true);
        }
        let mut opus_out = vec![0u8; 4000];
        let mut pcm_buf: Vec<i16> = Vec::with_capacity(960);
        let mut last_prune = Instant::now();

        loop {
            let Ok((n, src_addr)) = state.media_udp.recv_from(&mut buf).await else {
                continue;
            };
            if n < 4 {
                continue;
            }
            if last_prune.elapsed() > Duration::from_millis(250) {
                last_prune = Instant::now();
                asm.retain(|_, v| v.created.elapsed() < Duration::from_millis(160));
            }

            if buf[0] == 0x54 && buf[1] == 0x49 && n > 20 {
                let kind = buf[2];
                let udp_key = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
                let frame_id = u32::from_be_bytes([buf[8], buf[9], buf[10], buf[11]]);
                let ts_ms = u32::from_be_bytes([buf[12], buf[13], buf[14], buf[15]]);
                let frag_idx = u16::from_be_bytes([buf[16], buf[17]]) as usize;
                let frag_cnt = u16::from_be_bytes([buf[18], buf[19]]) as usize;
                if frag_cnt == 0 || frag_cnt > 512 || frag_idx >= frag_cnt {
                    continue;
                }
                let payload_slice = &buf[20..n];

                let assembled_opt: Option<Vec<u8>> = if frag_cnt == 1 {
                    Some(payload_slice.to_vec())
                } else {
                    let key = (udp_key, kind, frame_id);
                    let entry = asm.entry(key).or_insert_with(|| ReassemblyEntry {
                        created: Instant::now(),
                        ts_ms,
                        total: frag_cnt,
                        received: 0,
                        parts: vec![None; frag_cnt],
                    });
                    if entry.total == frag_cnt && entry.parts[frag_idx].is_none() {
                        entry.parts[frag_idx] = Some(payload_slice.to_vec());
                        entry.received += 1;
                    }
                    if entry.received == entry.total {
                        let done = asm.remove(&key).unwrap();
                        let total_len: usize = done.parts.iter().flatten().map(|p| p.len()).sum();
                        let mut full = Vec::with_capacity(total_len);
                        for p in done.parts.into_iter().flatten() {
                            full.extend_from_slice(&p);
                        }
                        Some(full)
                    } else {
                        None
                    }
                };

                let Some(full_payload) = assembled_opt else {
                    continue;
                };
                let ch_opt = { state.udp_keys.read().await.get(&udp_key).cloned() };
                let Some((pc_id, channel)) = ch_opt else {
                    continue;
                };

                if kind == 0x01 {
                    if !channel.active.load(Ordering::Relaxed) {
                        channel.active.store(true, Ordering::Release);
                    }
                    channel.video_frames.fetch_add(1, Ordering::Relaxed);
                    channel.video_bytes.fetch_add(full_payload.len() as u64, Ordering::Relaxed);
                    let prev_ts = last_ts_map.insert(udp_key, ts_ms);
                    let dur_ms = prev_ts.map(|p| ts_ms.saturating_sub(p)).unwrap_or(33).clamp(10, 500) as u64;

                    let (sps_pps_opt, has_idr, has_inline_sps_pps) = extract_sps_pps_and_check_idr(&full_payload);
                    if let Some(sp) = sps_pps_opt {
                        *channel.last_sps_pps.lock().await = Some(Bytes::from(sp));
                    }
                    let frame_bytes = if has_idr && !has_inline_sps_pps {
                        if let Some(cached_sp) = channel.last_sps_pps.lock().await.clone() {
                            let mut combined = Vec::with_capacity(cached_sp.len() + full_payload.len());
                            combined.extend_from_slice(&cached_sp);
                            combined.extend_from_slice(&full_payload);
                            Bytes::from(combined)
                        } else {
                            Bytes::from(full_payload)
                        }
                    } else {
                        Bytes::from(full_payload)
                    };
                    if has_idr {
                        *channel.last_keyframe.lock().await = Some(frame_bytes.clone());
                    }
                    relay_to_native_tvs(&state.media_udp, &channel, 0x01, has_idr, ts_ms, &frame_bytes).await;
                    let _ = channel
                        .video_track
                        .write_sample(&Sample {
                            data: frame_bytes,
                            duration: Duration::from_millis(dur_ms),
                            ..Default::default()
                        })
                        .await;
                } else if kind == 0x02 || kind == 0x03 {
                    let is_target = state.audio_pc_id.read().await.as_deref() == Some(pc_id.as_str());
                    if !is_target {
                        continue;
                    }
                    relay_to_native_tvs(&state.media_udp, &channel, kind, false, ts_ms, &full_payload).await;
                    let (enc_opt, frame_samples) = if kind == 0x03 {
                        (opus_24.as_mut(), 480usize)
                    } else {
                        (opus_48.as_mut(), 960usize)
                    };
                    if let Some(enc) = enc_opt {
                        pcm_buf.clear();
                        for chunk in full_payload.chunks_exact(2) {
                            pcm_buf.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                        }
                        for frame in pcm_buf.chunks_exact(frame_samples) {
                            if let Ok(len) = enc.encode(frame, &mut opus_out) {
                                channel.audio_frames.fetch_add(1, Ordering::Relaxed);
                                let _ = channel
                                    .audio_track
                                    .write_sample(&Sample {
                                        data: Bytes::copy_from_slice(&opus_out[..len]),
                                        duration: Duration::from_millis(20),
                                        ..Default::default()
                                    })
                                    .await;
                            }
                        }
                    }
                }
                continue;
            }

            if let Ok(txt) = std::str::from_utf8(&buf[..n]) {
                let parts: Vec<&str> = txt.trim().split('|').collect();
                if parts.len() >= 2 {
                    let cmd = parts[0];
                    let pc_id = parts[1].trim().to_lowercase();
                    let ch_opt = { state.channels.read().await.get(&pc_id).cloned() };
                    if let Some(channel) = ch_opt {
                        match cmd {
                            "SUB" => {
                                let wants_audio = parts.get(2).copied() == Some("1");
                                let is_new = {
                                    let mut subs = channel.native_subs.lock().await;
                                    let existed = subs.contains_key(&src_addr);
                                    subs.insert(src_addr, (wants_audio, Instant::now()));
                                    !existed
                                };
                                if is_new {
                                    if let Some(kf) = channel.last_keyframe.lock().await.clone() {
                                        relay_to_native_tvs(&state.media_udp, &channel, 0x01, true, 0, &kf).await;
                                    }
                                    channel.send_cmd(r#"{"type":"keyframe"}"#).await;
                                }
                            }
                            "UNSUB" => {
                                channel.native_subs.lock().await.remove(&src_addr);
                            }
                            "KF" => {
                                let should_req = {
                                    let mut lk = channel.last_kf_req.lock().await;
                                    if lk.elapsed() >= Duration::from_millis(200) {
                                        *lk = Instant::now();
                                        true
                                    } else {
                                        false
                                    }
                                };
                                if should_req {
                                    channel.send_cmd(r#"{"type":"keyframe"}"#).await;
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    });
}

async fn ingest_handler(
    ws: WebSocketUpgrade,
    Path(pc_id): Path<String>,
    Query(query): Query<IngestQuery>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let key = pc_id.trim().to_lowercase();
    if key.is_empty() || !verify_token(&state.secret, &key, query.token.as_deref()) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    ws.on_upgrade(move |socket| handle_ingest_ws(socket, key, state))
}

async fn handle_ingest_ws(socket: WebSocket, pc_id: String, state: Arc<AppState>) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<WsOut>();

    // Fresh Channel per ingest session (fresh RTP sequencer/packetizer, zero stale bindings or SPS/PPS)
    let channel = Arc::new(Channel::new(&pc_id));
    {
        *channel.cmd_tx.lock().await = Some(cmd_tx.clone());
    }
    let old_channel = {
        let mut map = state.channels.write().await;
        map.insert(pc_id.clone(), Arc::clone(&channel))
    };
    {
        let mut umap = state.udp_keys.write().await;
        if let Some(ref old) = old_channel {
            umap.remove(&old.udp_key);
        }
        umap.insert(channel.udp_key, (pc_id.clone(), Arc::clone(&channel)));
    }
    if let Some(old) = old_channel {
        old.active.store(false, Ordering::Release);
        old.close_all_peers().await;
    }

    let _ = cmd_tx.send(WsOut::Text(format!(
        r#"{{"type":"udp_ready","udp_port":{},"udp_key":{}}}"#,
        state.media_udp_port, channel.udp_key
    )));

    // Sync audio state & request immediate keyframe for any already-subscribed TVs/Admins
    let audio_on = state.audio_pc_id.read().await.as_deref() == Some(pc_id.as_str());
    let _ = cmd_tx.send(WsOut::Text(format!(
        r#"{{"type":"audio_control","enabled":{}}}"#,
        if audio_on { "true" } else { "false" }
    )));
    let _ = cmd_tx.send(WsOut::Text(r#"{"type":"keyframe"}"#.to_string()));

    let writer_task = tokio::spawn(async move {
        while let Some(out) = cmd_rx.recv().await {
            let msg = match out {
                WsOut::Text(s) => Message::Text(s),
                WsOut::Pong(p) => Message::Pong(p),
            };
            if ws_tx.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut opus_encoder =
        OpusEncoder::new(SampleRate::Hz48000, Channels::Mono, Application::LowDelay).ok();
    if let Some(ref mut enc) = opus_encoder {
        let _ = enc.set_bitrate(Bitrate::BitsPerSecond(48_000));
        let _ = enc.set_inband_fec(true);
    }
    let mut opus_encoder_24k =
        OpusEncoder::new(SampleRate::Hz24000, Channels::Mono, Application::LowDelay).ok();
    if let Some(ref mut enc) = opus_encoder_24k {
        let _ = enc.set_bitrate(Bitrate::BitsPerSecond(48_000));
        let _ = enc.set_inband_fec(true);
    }
    let mut opus_out = vec![0u8; 4000];
    let mut pcm_buf: Vec<i16> = Vec::with_capacity(960);
    let mut last_video_ts: Option<u32> = None;

    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            Message::Binary(data) => {
                if data.len() <= 5 {
                    continue;
                }
                let kind = data[0];
                let ts_ms = u32::from_be_bytes([data[1], data[2], data[3], data[4]]);
                let payload = &data[5..];
                if kind == 0x01 {
                    if !channel.active.load(Ordering::Relaxed) {
                        channel.active.store(true, Ordering::Release);
                    }
                    channel.video_frames.fetch_add(1, Ordering::Relaxed);
                    channel.video_bytes.fetch_add(payload.len() as u64, Ordering::Relaxed);
                    let dur_ms = last_video_ts
                        .map(|prev| ts_ms.saturating_sub(prev))
                        .unwrap_or(33)
                        .clamp(10, 500) as u64;
                    last_video_ts = Some(ts_ms);
                    let (sps_pps_opt, has_idr, has_inline_sps_pps) =
                        extract_sps_pps_and_check_idr(payload);
                    if let Some(sp) = sps_pps_opt {
                        *channel.last_sps_pps.lock().await = Some(Bytes::from(sp));
                    }
                    let frame_bytes = if has_idr && !has_inline_sps_pps {
                        if let Some(cached_sp) = channel.last_sps_pps.lock().await.clone() {
                            let mut combined = Vec::with_capacity(cached_sp.len() + payload.len());
                            combined.extend_from_slice(&cached_sp);
                            combined.extend_from_slice(payload);
                            Bytes::from(combined)
                        } else {
                            Bytes::copy_from_slice(payload)
                        }
                    } else {
                        Bytes::copy_from_slice(payload)
                    };
                    if has_idr {
                        *channel.last_keyframe.lock().await = Some(frame_bytes.clone());
                    }
                    relay_to_native_tvs(&state.media_udp, &channel, 0x01, has_idr, ts_ms, &frame_bytes).await;
                    let _ = channel
                        .video_track
                        .write_sample(&Sample {
                            data: frame_bytes,
                            duration: Duration::from_millis(dur_ms),
                            ..Default::default()
                        })
                        .await;
                } else if kind == 0x02 || kind == 0x03 {
                    let is_target =
                        state.audio_pc_id.read().await.as_deref() == Some(pc_id.as_str());
                    if !is_target {
                        continue;
                    }
                    relay_to_native_tvs(&state.media_udp, &channel, kind, false, ts_ms, payload).await;
                    let (enc_opt, frame_samples) = if kind == 0x03 {
                        (opus_encoder_24k.as_mut(), 480usize)
                    } else {
                        (opus_encoder.as_mut(), 960usize)
                    };
                    if let Some(enc) = enc_opt {
                        pcm_buf.clear();
                        for chunk in payload.chunks_exact(2) {
                            pcm_buf.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                        }
                        for frame in pcm_buf.chunks_exact(frame_samples) {
                            if let Ok(len) = enc.encode(frame, &mut opus_out) {
                                channel.audio_frames.fetch_add(1, Ordering::Relaxed);
                                let _ = channel
                                    .audio_track
                                    .write_sample(&Sample {
                                        data: Bytes::copy_from_slice(&opus_out[..len]),
                                        duration: Duration::from_millis(20),
                                        ..Default::default()
                                    })
                                    .await;
                            }
                        }
                    }
                }
            }
            Message::Ping(payload) => {
                let _ = cmd_tx.send(WsOut::Pong(payload));
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    writer_task.abort();
    channel.active.store(false, Ordering::Release);
    *channel.cmd_tx.lock().await = None;
    *channel.last_keyframe.lock().await = None;
    channel.close_all_peers().await;
    state.udp_keys.write().await.remove(&channel.udp_key);
    let mut map = state.channels.write().await;
    if let Some(existing) = map.get(&pc_id) {
        if Arc::ptr_eq(existing, &channel) {
            map.remove(&pc_id);
        }
    }
}

fn parse_args() -> (u16, u16, u16, String) {
    let args: Vec<String> = std::env::args().collect();
    let mut http_port: u16 = 8081;
    let mut udp_port: u16 = 8082;
    let mut media_udp_port: u16 = 8085;
    let mut secret = String::new();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--http-port" if i + 1 < args.len() => {
                http_port = args[i + 1].parse().unwrap_or(8081);
                i += 2;
            }
            "--udp-port" if i + 1 < args.len() => {
                udp_port = args[i + 1].parse().unwrap_or(8082);
                i += 2;
            }
            "--media-udp-port" if i + 1 < args.len() => {
                media_udp_port = args[i + 1].parse().unwrap_or(8085);
                i += 2;
            }
            "--secret" if i + 1 < args.len() => {
                secret = args[i + 1].clone();
                i += 2;
            }
            _ => i += 1,
        }
    }
    (http_port, udp_port, media_udp_port, secret)
}

#[tokio::main]
async fn main() {
    let (http_port, udp_port, media_udp_port, secret) = parse_args();

    let mut media_engine = MediaEngine::default();
    media_engine
        .register_default_codecs()
        .expect("Failed to register WebRTC codecs");

    let mut registry = Registry::new();
    registry = register_default_interceptors(registry, &mut media_engine)
        .expect("Failed to register interceptors");

    let mut setting_engine = SettingEngine::default();
    setting_engine.set_network_types(vec![NetworkType::Udp4]);
    setting_engine.set_include_loopback_candidate(true);
    setting_engine.set_ip_filter(Box::new(|ip: IpAddr| match ip {
        IpAddr::V4(v4) => !v4.is_link_local() && !v4.is_unspecified(),
        IpAddr::V6(_) => false,
    }));
    let udp_socket = UdpSocket::bind(SocketAddr::from(([0, 0, 0, 0], udp_port)))
        .await
        .expect("Failed to bind SFU UDP mux socket");
    let udp_mux = UDPMuxDefault::new(UDPMuxParams::new(udp_socket));
    setting_engine.set_udp_network(UDPNetwork::Muxed(udp_mux));

    let api = APIBuilder::new()
        .with_media_engine(media_engine)
        .with_interceptor_registry(registry)
        .with_setting_engine(setting_engine)
        .build();

    let media_udp = Arc::new(
        UdpSocket::bind(SocketAddr::from(([0, 0, 0, 0], media_udp_port)))
            .await
            .expect("Failed to bind SFU Media UDP socket"),
    );

    let state = Arc::new(AppState {
        api,
        secret,
        channels: RwLock::new(HashMap::new()),
        udp_keys: RwLock::new(HashMap::new()),
        audio_pc_id: RwLock::new(None),
        media_udp,
        media_udp_port,
    });
    spawn_media_udp_loop(Arc::clone(&state));

    let app = Router::new()
        .route("/health", get(health_handler))
        .route("/publishers", get(publishers_handler))
        .route("/ingest/:pc_id", get(ingest_handler))
        .route("/subscribe/:pc_id", post(subscribe_handler))
        .route("/internal/audio-target", post(audio_target_handler))
        .route("/internal/keyframe/:pc_id", post(keyframe_handler))
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], http_port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind SFU HTTP listener");
    eprintln!(
        "thalix_sfu listening on HTTP :{} and WebRTC UDP :{}",
        http_port, udp_port
    );
    axum::serve(listener, app).await.expect("SFU server error");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_combined_sps_pps_idr() {
        let pkt: Vec<u8> = vec![
            0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1E, // SPS (type 7)
            0, 0, 0, 1, 0x68, 0xCE, 0x38, 0x80, // PPS (type 8)
            0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, // IDR (type 5)
        ];
        let (sp, has_idr, inline) = extract_sps_pps_and_check_idr(&pkt);
        assert!(has_idr);
        assert!(inline);
        assert_eq!(
            sp.unwrap(),
            vec![0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1E, 0, 0, 0, 1, 0x68, 0xCE, 0x38, 0x80]
        );
    }

    #[test]
    fn test_extract_split_sps_pps_and_idr() {
        let cfg_pkt: Vec<u8> = vec![
            0, 0, 1, 0x67, 0x42, 0xE0, // SPS 3-byte start code
            0, 0, 1, 0x68, 0xCE, 0x3C, // PPS 3-byte start code
        ];
        let (sp, has_idr, inline) = extract_sps_pps_and_check_idr(&cfg_pkt);
        assert!(!has_idr);
        assert!(inline);
        assert!(sp.is_some());

        let idr_only: Vec<u8> = vec![0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21];
        let (sp2, has_idr2, inline2) = extract_sps_pps_and_check_idr(&idr_only);
        assert!(has_idr2);
        assert!(!inline2);
        assert!(sp2.is_none());
    }

    #[test]
    fn test_p_frame_and_hmac() {
        let p_pkt: Vec<u8> = vec![0, 0, 0, 1, 0x41, 0x9A, 0x01, 0x02];
        let (sp, has_idr, inline) = extract_sps_pps_and_check_idr(&p_pkt);
        assert!(!has_idr);
        assert!(!inline);
        assert!(sp.is_none());

        assert!(verify_token("", "mob-1", None));
        let mut mac = HmacSha256::new_from_slice(b"secret123").unwrap();
        mac.update(b"mob-1");
        let tok = hex::encode(mac.finalize().into_bytes());
        assert!(verify_token("secret123", "mob-1", Some(&tok)));
        assert!(!verify_token("secret123", "mob-1", Some("badtoken")));
    }
}

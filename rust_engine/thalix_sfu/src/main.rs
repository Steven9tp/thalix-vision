use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use audiopus::coder::Encoder as OpusEncoder;
use audiopus::{Application, Channels, SampleRate};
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
use webrtc::ice::udp_mux::{UDPMuxDefault, UDPMuxParams};
use webrtc::ice::udp_network::UDPNetwork;
use webrtc::ice_transport::ice_connection_state::RTCIceConnectionState;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

type HmacSha256 = Hmac<Sha256>;

struct Publisher {
    video_track: Arc<TrackLocalStaticSample>,
    audio_track: Arc<TrackLocalStaticSample>,
    cmd_tx: mpsc::UnboundedSender<String>,
    last_keyframe: Mutex<Option<Bytes>>,
}

struct AppState {
    api: API,
    secret: String,
    publishers: RwLock<HashMap<String, Arc<Publisher>>>,
    audio_pc_id: RwLock<Option<String>>,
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

fn contains_idr_nal(data: &[u8]) -> bool {
    let mut i = 0;
    while i + 4 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            let (sc_len, nal_idx) = if data[i + 2] == 1 {
                (3, i + 3)
            } else if data[i + 2] == 0 && i + 3 < data.len() && data[i + 3] == 1 {
                (4, i + 4)
            } else {
                i += 1;
                continue;
            };
            if nal_idx < data.len() {
                let nal_type = data[nal_idx] & 0x1F;
                if nal_type == 5 {
                    return true;
                }
            }
            i += sc_len;
        } else {
            i += 1;
        }
    }
    false
}

async fn health_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let pubs: Vec<String> = state.publishers.read().await.keys().cloned().collect();
    Json(serde_json::json!({
        "ok": true,
        "publishers": pubs,
    }))
}

async fn publishers_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let pubs: Vec<String> = state.publishers.read().await.keys().cloned().collect();
    Json(serde_json::json!({ "publishers": pubs }))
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

    let pubs = state.publishers.read().await;
    if let Some(old_id) = old_target {
        if new_target.as_deref() != Some(old_id.as_str()) {
            if let Some(p) = pubs.get(&old_id) {
                let _ = p
                    .cmd_tx
                    .send(r#"{"type":"audio_control","enabled":false}"#.to_string());
            }
        }
    }
    if let Some(new_id) = new_target {
        if let Some(p) = pubs.get(&new_id) {
            let _ = p
                .cmd_tx
                .send(r#"{"type":"audio_control","enabled":true}"#.to_string());
        }
    }

    Json(serde_json::json!({ "ok": true }))
}

async fn subscribe_handler(
    Path(pc_id): Path<String>,
    State(state): State<Arc<AppState>>,
    Json(offer): Json<SdpPayload>,
) -> impl IntoResponse {
    let key = pc_id.trim().to_lowercase();
    let publisher = {
        let pubs = state.publishers.read().await;
        pubs.get(&key).cloned()
    };

    let Some(publisher) = publisher else {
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
    let Ok(video_sender) = peer
        .add_track(Arc::clone(&publisher.video_track) as Arc<dyn TrackLocal + Send + Sync>)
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
        .add_track(Arc::clone(&publisher.audio_track) as Arc<dyn TrackLocal + Send + Sync>)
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
    let pub_for_rtcp = Arc::clone(&publisher);
    tokio::spawn(async move {
        let mut last_pli = Instant::now() - Duration::from_secs(5);
        let mut rtcp_buf = vec![0u8; 1500];
        while let Ok((pkts, _)) = video_sender.read(&mut rtcp_buf).await {
            if !pkts.is_empty() && last_pli.elapsed() >= Duration::from_millis(350) {
                last_pli = Instant::now();
                let _ = pub_for_rtcp.cmd_tx.send(r#"{"type":"keyframe"}"#.to_string());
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

    // Request an immediate keyframe from the publisher so the viewer renders right away.
    let _ = publisher.cmd_tx.send(r#"{"type":"keyframe"}"#.to_string());
    if let Some(kf) = publisher.last_keyframe.lock().await.clone() {
        let vt = Arc::clone(&publisher.video_track);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(180)).await;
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
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<String>();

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

    let publisher = Arc::new(Publisher {
        video_track: Arc::clone(&video_track),
        audio_track: Arc::clone(&audio_track),
        cmd_tx: cmd_tx.clone(),
        last_keyframe: Mutex::new(None),
    });

    {
        let mut pubs = state.publishers.write().await;
        pubs.insert(pc_id.clone(), Arc::clone(&publisher));
    }

    // If this PC is already the active audio target, tell it to enable audio immediately.
    let audio_on = state.audio_pc_id.read().await.as_deref() == Some(pc_id.as_str());
    let _ = cmd_tx.send(format!(
        r#"{{"type":"audio_control","enabled":{}}}"#,
        if audio_on { "true" } else { "false" }
    ));

    let writer_task = tokio::spawn(async move {
        while let Some(cmd) = cmd_rx.recv().await {
            if ws_tx.send(Message::Text(cmd)).await.is_err() {
                break;
            }
        }
    });

    let mut opus_encoder = OpusEncoder::new(SampleRate::Hz48000, Channels::Mono, Application::LowDelay).ok();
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
                    let dur_ms = last_video_ts
                        .map(|prev| ts_ms.saturating_sub(prev))
                        .unwrap_or(33)
                        .clamp(10, 500) as u64;
                    last_video_ts = Some(ts_ms);
                    let frame_bytes = Bytes::copy_from_slice(payload);
                    if contains_idr_nal(payload) {
                        *publisher.last_keyframe.lock().await = Some(frame_bytes.clone());
                    }
                    let _ = video_track
                        .write_sample(&Sample {
                            data: frame_bytes,
                            duration: Duration::from_millis(dur_ms),
                            ..Default::default()
                        })
                        .await;
                } else if kind == 0x02 {
                    let is_target =
                        state.audio_pc_id.read().await.as_deref() == Some(pc_id.as_str());
                    if !is_target {
                        continue;
                    }
                    if let Some(enc) = opus_encoder.as_mut() {
                        pcm_buf.clear();
                        for chunk in payload.chunks_exact(2) {
                            pcm_buf.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                        }
                        // Encode in 20ms (960 samples @ 48 kHz) frames
                        for frame in pcm_buf.chunks_exact(960) {
                            if let Ok(len) = enc.encode(frame, &mut opus_out) {
                                let _ = audio_track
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
            Message::Close(_) => break,
            _ => {}
        }
    }

    writer_task.abort();
    let mut pubs = state.publishers.write().await;
    if let Some(existing) = pubs.get(&pc_id) {
        if Arc::ptr_eq(existing, &publisher) {
            pubs.remove(&pc_id);
        }
    }
}

fn parse_args() -> (u16, u16, String) {
    let args: Vec<String> = std::env::args().collect();
    let mut http_port: u16 = 8081;
    let mut udp_port: u16 = 8082;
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
            "--secret" if i + 1 < args.len() => {
                secret = args[i + 1].clone();
                i += 2;
            }
            _ => i += 1,
        }
    }
    (http_port, udp_port, secret)
}

#[tokio::main]
async fn main() {
    let (http_port, udp_port, secret) = parse_args();

    let mut media_engine = MediaEngine::default();
    media_engine
        .register_default_codecs()
        .expect("Failed to register WebRTC codecs");

    let mut registry = Registry::new();
    registry = register_default_interceptors(registry, &mut media_engine)
        .expect("Failed to register interceptors");

    let mut setting_engine = SettingEngine::default();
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

    let state = Arc::new(AppState {
        api,
        secret,
        publishers: RwLock::new(HashMap::new()),
        audio_pc_id: RwLock::new(None),
    });

    let app = Router::new()
        .route("/health", get(health_handler))
        .route("/publishers", get(publishers_handler))
        .route("/ingest/:pc_id", get(ingest_handler))
        .route("/subscribe/:pc_id", post(subscribe_handler))
        .route("/internal/audio-target", post(audio_target_handler))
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

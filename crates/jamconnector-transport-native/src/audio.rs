//! On-demand native `webrtc-rs` Opus audio transport (`jam-audio`, ADR-003).
//!
//! Creates dedicated audio-only `RTCPeerConnection`s between an authorized
//! sender and the designated Mixer without inflating the initial DataChannel
//! QR invite/answer payload (`JC1:` / `JA1:`).

use crate::transport::{NativeTransportConfig, NativeTransportError};
use bytes::Bytes;
use jamconnector_core::{PeerId, prefer_musical_opus_sdp};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::runtime::Handle;
use webrtc::api::APIBuilder;
use webrtc::api::media_engine::{MIME_TYPE_OPUS, MediaEngine};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::ice_transport::ice_candidate::{RTCIceCandidate, RTCIceCandidateInit};
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::media::Sample;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::rtp_transceiver::RTCRtpTransceiver;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::rtp_transceiver::rtp_receiver::RTCRtpReceiver;
use webrtc::track::track_local::TrackLocal;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_remote::TrackRemote;

const MUSICAL_OPUS_FMTP: &str =
    "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000";
const AUDIO_TRACK_ID: &str = "jam-audio";
const AUDIO_STREAM_ID: &str = "jamconnect-audio";

/// Incoming Opus RTP payload delivered by a remote `jam-audio` track on the Mixer peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceivedAudioPacket {
    pub sender: PeerId,
    pub sequence_number: u16,
    pub timestamp: u32,
    pub payload: Vec<u8>,
}

/// Outbound Opus audio track handle obtained from `NativeJamConnector::start_audio_stream`.
#[derive(Clone)]
pub struct NativeAudioTrackHandle {
    track: Arc<TrackLocalStaticSample>,
}

impl NativeAudioTrackHandle {
    /// Enqueue a raw encoded Opus frame onto the WebRTC `jam-audio` RTP track.
    pub async fn write_opus_frame(
        &self,
        opus_payload: Bytes,
        duration: Duration,
    ) -> Result<(), NativeTransportError> {
        let sample = Sample {
            data: opus_payload,
            duration,
            ..Default::default()
        };
        self.track
            .write_sample(&sample)
            .await
            .map_err(|e| NativeTransportError::WebRtc(e.to_string()))
    }
}

/// Asynchronous events emitted by [`NativeAudioManager`] to the driver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeAudioEvent {
    IceCandidate {
        peer_id: PeerId,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    },
    PacketReceived(ReceivedAudioPacket),
    StreamClosed {
        peer_id: PeerId,
    },
}

struct AudioPeerEntry {
    generation: u64,
    pc: Arc<RTCPeerConnection>,
    remote_desc_set: bool,
    pending_ice: Vec<RTCIceCandidateInit>,
}

type AudioEventHandler = Arc<dyn Fn(NativeAudioEvent) + Send + Sync>;

/// Manages on-demand `jam-audio` WebRTC peer connections on native targets.
#[derive(Clone)]
pub(crate) struct NativeAudioManager {
    config: NativeTransportConfig,
    handle: Handle,
    peers: Arc<Mutex<HashMap<PeerId, AudioPeerEntry>>>,
    early_ice: Arc<Mutex<HashMap<PeerId, Vec<RTCIceCandidateInit>>>>,
    next_generation: Arc<AtomicU64>,
    on_event: AudioEventHandler,
}

impl NativeAudioManager {
    pub(crate) fn new<F>(config: NativeTransportConfig, handle: Handle, on_event: F) -> Self
    where
        F: Fn(NativeAudioEvent) + Send + Sync + 'static,
    {
        Self {
            config,
            handle,
            peers: Arc::new(Mutex::new(HashMap::new())),
            early_ice: Arc::new(Mutex::new(HashMap::new())),
            next_generation: Arc::new(AtomicU64::new(1)),
            on_event: Arc::new(on_event),
        }
    }

    pub(crate) fn active_peer_ids(&self) -> Vec<PeerId> {
        self.peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .copied()
            .collect()
    }

    async fn build_audio_peer_connection(
        &self,
    ) -> Result<Arc<RTCPeerConnection>, NativeTransportError> {
        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs()?;

        let mut setting_engine = SettingEngine::default();
        if self.config.ice_servers.is_empty() {
            setting_engine.set_include_loopback_candidate(true);
        }

        let api = APIBuilder::new()
            .with_media_engine(media_engine)
            .with_setting_engine(setting_engine)
            .build();

        let ice_servers = if self.config.ice_servers.is_empty() {
            Vec::new()
        } else {
            vec![RTCIceServer {
                urls: self.config.ice_servers.clone(),
                ..Default::default()
            }]
        };
        let rtc_config = RTCConfiguration {
            ice_servers,
            ..Default::default()
        };

        let pc = api.new_peer_connection(rtc_config).await?;
        Ok(Arc::new(pc))
    }

    fn is_generation_active(&self, peer_id: PeerId, generation: u64) -> bool {
        self.peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&peer_id)
            .is_some_and(|entry| entry.generation == generation)
    }

    fn remove_if_generation(
        &self,
        peer_id: PeerId,
        generation: u64,
    ) -> Option<Arc<RTCPeerConnection>> {
        let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        if peers
            .get(&peer_id)
            .is_some_and(|entry| entry.generation == generation)
        {
            peers.remove(&peer_id).map(|entry| entry.pc)
        } else {
            None
        }
    }

    fn install_common_callbacks(
        &self,
        pc: &Arc<RTCPeerConnection>,
        remote_peer_id: PeerId,
        generation: u64,
    ) {
        let ice_mgr = self.clone();
        pc.on_ice_candidate(Box::new(move |cand: Option<RTCIceCandidate>| {
            let ice_mgr = ice_mgr.clone();
            Box::pin(async move {
                let Some(candidate) = cand else {
                    return;
                };
                if !ice_mgr.is_generation_active(remote_peer_id, generation) {
                    return;
                }
                if let Ok(init) = candidate.to_json() {
                    (ice_mgr.on_event)(NativeAudioEvent::IceCandidate {
                        peer_id: remote_peer_id,
                        candidate: init.candidate,
                        sdp_mid: init.sdp_mid,
                        sdp_mline_index: init.sdp_mline_index,
                    });
                }
            })
        }));

        let state_mgr = self.clone();
        pc.on_peer_connection_state_change(Box::new(move |state: RTCPeerConnectionState| {
            let state_mgr = state_mgr.clone();
            Box::pin(async move {
                if matches!(
                    state,
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
                ) && let Some(pc) = state_mgr.remove_if_generation(remote_peer_id, generation)
                {
                    let _ = pc.close().await;
                    (state_mgr.on_event)(NativeAudioEvent::StreamClosed {
                        peer_id: remote_peer_id,
                    });
                }
            })
        }));
    }

    /// Sender side: create a dedicated audio-only `RTCPeerConnection`, attach an Opus track,
    /// and return `(offer_sdp, NativeAudioTrackHandle)`.
    pub(crate) async fn start_offer(
        &self,
        remote_peer_id: PeerId,
    ) -> Result<(String, NativeAudioTrackHandle), NativeTransportError> {
        let pc = self.build_audio_peer_connection().await?;
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);

        let track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_OPUS.to_owned(),
                clock_rate: 48_000,
                channels: 2,
                sdp_fmtp_line: MUSICAL_OPUS_FMTP.to_owned(),
                rtcp_feedback: Vec::new(),
            },
            AUDIO_TRACK_ID.to_owned(),
            AUDIO_STREAM_ID.to_owned(),
        ));

        let sender_track = Arc::clone(&track) as Arc<dyn TrackLocal + Send + Sync>;
        pc.add_track(sender_track).await?;

        let previous_pc = {
            let early = self
                .early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&remote_peer_id)
                .unwrap_or_default();
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            peers
                .insert(
                    remote_peer_id,
                    AudioPeerEntry {
                        generation,
                        pc: Arc::clone(&pc),
                        remote_desc_set: false,
                        pending_ice: early,
                    },
                )
                .map(|old| old.pc)
        };
        if let Some(old_pc) = previous_pc {
            let _ = old_pc.close().await;
        }

        self.install_common_callbacks(&pc, remote_peer_id, generation);

        let offer_result = async {
            let raw_offer = pc.create_offer(None).await?;
            let wire_sdp = prefer_musical_opus_sdp(&raw_offer.sdp);
            pc.set_local_description(raw_offer).await?;
            Ok::<String, NativeTransportError>(wire_sdp)
        }
        .await;

        match offer_result {
            Ok(sdp) => Ok((sdp, NativeAudioTrackHandle { track })),
            Err(err) => {
                if let Some(failed_pc) = self.remove_if_generation(remote_peer_id, generation) {
                    let _ = failed_pc.close().await;
                }
                Err(err)
            }
        }
    }

    /// Mixer side: accept a sender's audio Offer, subscribe to incoming Opus RTP frames,
    /// and return the Answer SDP.
    pub(crate) async fn accept_offer(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<String, NativeTransportError> {
        let pc = self.build_audio_peer_connection().await?;
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);

        let previous_pc = {
            let early = self
                .early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&remote_peer_id)
                .unwrap_or_default();
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            peers
                .insert(
                    remote_peer_id,
                    AudioPeerEntry {
                        generation,
                        pc: Arc::clone(&pc),
                        remote_desc_set: false,
                        pending_ice: early,
                    },
                )
                .map(|old| old.pc)
        };
        if let Some(old_pc) = previous_pc {
            let _ = old_pc.close().await;
        }

        self.install_common_callbacks(&pc, remote_peer_id, generation);

        let track_mgr = self.clone();
        pc.on_track(Box::new(
            move |track: Arc<TrackRemote>,
                  _receiver: Arc<RTCRtpReceiver>,
                  _transceiver: Arc<RTCRtpTransceiver>| {
                let track_mgr = track_mgr.clone();
                Box::pin(async move {
                    let reader_mgr = track_mgr.clone();
                    track_mgr.handle.spawn(async move {
                        while reader_mgr.is_generation_active(remote_peer_id, generation) {
                            match track.read_rtp().await {
                                Ok((rtp_pkt, _attrs)) => {
                                    if !reader_mgr.is_generation_active(remote_peer_id, generation)
                                    {
                                        break;
                                    }
                                    (reader_mgr.on_event)(NativeAudioEvent::PacketReceived(
                                        ReceivedAudioPacket {
                                            sender: remote_peer_id,
                                            sequence_number: rtp_pkt.header.sequence_number,
                                            timestamp: rtp_pkt.header.timestamp,
                                            payload: rtp_pkt.payload.to_vec(),
                                        },
                                    ));
                                }
                                Err(_) => break,
                            }
                        }
                    });
                })
            },
        ));

        let answer_result = async {
            let remote_desc = RTCSessionDescription::offer(remote_sdp.to_owned())?;
            pc.set_remote_description(remote_desc).await?;

            let buffered_ice = {
                let mut early = self
                    .early_ice
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&remote_peer_id)
                    .unwrap_or_default();
                let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = peers
                    .get_mut(&remote_peer_id)
                    .filter(|e| e.generation == generation)
                {
                    entry.remote_desc_set = true;
                    let mut all = std::mem::take(&mut entry.pending_ice);
                    all.append(&mut early);
                    all
                } else {
                    Vec::new()
                }
            };

            for ice in buffered_ice {
                let _ = pc.add_ice_candidate(ice).await;
            }

            let raw_answer = pc.create_answer(None).await?;
            let wire_sdp = prefer_musical_opus_sdp(&raw_answer.sdp);
            pc.set_local_description(raw_answer).await?;
            Ok::<String, NativeTransportError>(wire_sdp)
        }
        .await;

        match answer_result {
            Ok(sdp) => Ok(sdp),
            Err(err) => {
                if let Some(failed_pc) = self.remove_if_generation(remote_peer_id, generation) {
                    let _ = failed_pc.close().await;
                }
                Err(err)
            }
        }
    }

    /// Sender side: apply the Mixer's Answer SDP and flush buffered ICE candidates.
    pub(crate) async fn apply_answer(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<(), NativeTransportError> {
        let (pc, generation) = {
            let peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            let entry = peers
                .get(&remote_peer_id)
                .ok_or(NativeTransportError::UnknownPeer(remote_peer_id))?;
            (Arc::clone(&entry.pc), entry.generation)
        };

        let remote_desc = RTCSessionDescription::answer(remote_sdp.to_owned())?;
        pc.set_remote_description(remote_desc).await?;

        let buffered_ice = {
            let mut early = self
                .early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&remote_peer_id)
                .unwrap_or_default();
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = peers
                .get_mut(&remote_peer_id)
                .filter(|e| e.generation == generation)
            {
                entry.remote_desc_set = true;
                let mut all = std::mem::take(&mut entry.pending_ice);
                all.append(&mut early);
                all
            } else {
                Vec::new()
            }
        };

        for ice in buffered_ice {
            let _ = pc.add_ice_candidate(ice).await;
        }
        Ok(())
    }

    /// Apply or buffer a trickled ICE candidate for `remote_peer_id`.
    pub(crate) async fn add_ice_candidate(
        &self,
        remote_peer_id: PeerId,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    ) -> Result<(), NativeTransportError> {
        let init = RTCIceCandidateInit {
            candidate,
            sdp_mid,
            sdp_mline_index,
            username_fragment: None,
        };

        let ready_pc = {
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = peers.get_mut(&remote_peer_id) {
                if entry.remote_desc_set {
                    Some(Arc::clone(&entry.pc))
                } else {
                    entry.pending_ice.push(init);
                    return Ok(());
                }
            } else {
                None
            }
        };

        if let Some(pc) = ready_pc {
            pc.add_ice_candidate(init).await?;
        } else {
            self.early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entry(remote_peer_id)
                .or_default()
                .push(init);
        }
        Ok(())
    }

    /// Close a specific audio peer connection (and discard buffered early ICE).
    pub(crate) fn close_peer(&self, remote_peer_id: PeerId) {
        self.early_ice
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&remote_peer_id);
        let removed = self
            .peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&remote_peer_id)
            .map(|entry| entry.pc);
        if let Some(pc) = removed {
            self.handle.spawn(async move {
                let _ = pc.close().await;
            });
        }
    }

    /// Close all active audio peer connections.
    pub(crate) fn close_all(&self) {
        self.early_ice
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let pcs: Vec<Arc<RTCPeerConnection>> = {
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            peers.drain().map(|(_, entry)| entry.pc).collect()
        };
        if !pcs.is_empty() {
            self.handle.spawn(async move {
                for pc in pcs {
                    let _ = pc.close().await;
                }
            });
        }
    }
}

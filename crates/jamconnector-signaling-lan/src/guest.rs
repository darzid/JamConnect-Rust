//! Guest-side LAN discovery listener and one-click Offer/Answer client.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use jamconnector_core::{ServerlessQrSignaling, SignalingProvider};

use crate::protocol::{
    DEFAULT_DISCOVERY_PORT, DEFAULT_HOST_TTL_MS, DEFAULT_MAX_DISCOVERED_HOSTS,
    DEFAULT_MULTICAST_GROUP, DiscoveredHost, LanMessage, LanSignalingError, MAX_LABEL_BYTES,
    MAX_LAN_PACKET_BYTES, decode_lan_message, encode_lan_message, now_unix_ms, truncate_utf8,
};

/// Configuration for [`LanGuestDiscoverer`].
#[derive(Debug, Clone)]
pub struct LanGuestConfig {
    /// Local UDP address bound to listen for Host discovery beacons.
    pub discovery_bind_addr: SocketAddr,
    /// Optional IPv4 multicast group to join (best-effort if the OS/interface lacks multicast).
    pub multicast_group: Option<Ipv4Addr>,
    /// Maximum number of discovered Hosts retained in memory.
    pub max_hosts: usize,
    /// Stale entry expiration time.
    pub host_ttl: Duration,
}

impl Default for LanGuestConfig {
    fn default() -> Self {
        Self {
            discovery_bind_addr: SocketAddr::from((Ipv4Addr::UNSPECIFIED, DEFAULT_DISCOVERY_PORT)),
            multicast_group: Some(DEFAULT_MULTICAST_GROUP),
            max_hosts: DEFAULT_MAX_DISCOVERED_HOSTS,
            host_ttl: Duration::from_millis(DEFAULT_HOST_TTL_MS),
        }
    }
}

impl LanGuestConfig {
    /// Override the discovery bind address.
    #[must_use]
    pub fn with_discovery_bind_addr(mut self, addr: SocketAddr) -> Self {
        self.discovery_bind_addr = addr;
        self
    }

    /// Override or disable the IPv4 multicast group join.
    #[must_use]
    pub fn with_multicast_group(mut self, group: Option<Ipv4Addr>) -> Self {
        self.multicast_group = group;
        self
    }

    /// Override the maximum retained host entries.
    #[must_use]
    pub fn with_max_hosts(mut self, max_hosts: usize) -> Self {
        self.max_hosts = max_hosts.max(1);
        self
    }

    /// Override the stale-host TTL.
    #[must_use]
    pub fn with_host_ttl(mut self, ttl: Duration) -> Self {
        self.host_ttl = ttl;
        self
    }
}

/// Discovers nearby JamConnect Hosts over LAN and performs one-click Offer/Answer exchange.
pub struct LanGuestDiscoverer {
    discovery_socket: UdpSocket,
    config: LanGuestConfig,
    hosts: HashMap<(u64, SocketAddr), DiscoveredHost>,
    next_request_id: AtomicU64,
}

impl LanGuestDiscoverer {
    /// Bind the discovery listener socket and optionally join the multicast group.
    pub fn bind(config: LanGuestConfig) -> Result<Self, LanSignalingError> {
        let discovery_socket = UdpSocket::bind(config.discovery_bind_addr)?;
        discovery_socket.set_read_timeout(Some(Duration::from_millis(50)))?;
        if let Some(group) = config.multicast_group {
            // Best-effort multicast join: loopback and broadcast discovery still work if unsupported.
            let _ = discovery_socket.join_multicast_v4(&group, &Ipv4Addr::UNSPECIFIED);
        }

        Ok(Self {
            discovery_socket,
            config,
            hosts: HashMap::new(),
            next_request_id: AtomicU64::new(1),
        })
    }

    /// Return the actual local address bound for discovery beacons.
    pub fn discovery_addr(&self) -> Result<SocketAddr, LanSignalingError> {
        Ok(self.discovery_socket.local_addr()?)
    }

    /// Listen for Host beacons for up to `window`, prune expired entries, and return active Hosts.
    pub fn discover(&mut self, window: Duration) -> Result<Vec<DiscoveredHost>, LanSignalingError> {
        let deadline = Instant::now() + window;
        let mut buf = [0u8; MAX_LAN_PACKET_BYTES + 1];

        loop {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let remaining = deadline.saturating_duration_since(now);
            let slice = remaining.min(Duration::from_millis(50));
            let _ = self.discovery_socket.set_read_timeout(Some(slice));

            match self.discovery_socket.recv_from(&mut buf) {
                Ok((len, src)) => {
                    if let Ok(LanMessage::Beacon(beacon)) = decode_lan_message(&buf[..len]) {
                        let signal_addr = SocketAddr::new(src.ip(), beacon.signal_port);
                        let entry = DiscoveredHost {
                            session_id: beacon.session_id,
                            session_name: beacon.session_name,
                            host_name: beacon.host_name,
                            app_kind: beacon.app_kind,
                            protocol_version: beacon.protocol_version,
                            signal_addr,
                            peer_count: beacon.peer_count,
                            last_seen_ms: now_unix_ms(),
                        };
                        self.record_host(entry);
                    }
                }
                Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(err) => return Err(LanSignalingError::Io(err)),
            }
        }

        self.prune_expired(now_unix_ms());
        Ok(self.active_hosts())
    }

    /// Return currently cached, non-expired Hosts sorted by `session_name`, then `session_id`.
    pub fn active_hosts(&self) -> Vec<DiscoveredHost> {
        let mut list: Vec<DiscoveredHost> = self.hosts.values().cloned().collect();
        list.sort_by(|a, b| {
            a.session_name
                .cmp(&b.session_name)
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
        list
    }

    /// Remove expired host entries relative to `now_ms`.
    pub fn prune_expired(&mut self, now_ms: u64) {
        let ttl_ms = u64::try_from(self.config.host_ttl.as_millis()).unwrap_or(u64::MAX);
        self.hosts
            .retain(|_, host| now_ms.saturating_sub(host.last_seen_ms) <= ttl_ms);
    }

    /// Request a compressed `JC1:` SDP Offer from a discovered Host in one click.
    pub fn request_offer(
        &self,
        host: &DiscoveredHost,
        guest_name: &str,
        timeout: Duration,
    ) -> Result<(u64, String), LanSignalingError> {
        let request_id = self.next_request_id.fetch_add(1, Ordering::Relaxed);
        let socket = bind_ephemeral_like(host.signal_addr)?;
        socket.set_read_timeout(Some(Duration::from_millis(50)))?;

        let req = LanMessage::OfferRequest {
            request_id,
            guest_name: truncate_utf8(guest_name, MAX_LABEL_BYTES),
        };
        let encoded = encode_lan_message(&req)?;
        socket.send_to(&encoded, host.signal_addr)?;

        let retransmit_interval = Duration::from_millis(250);
        let mut next_send = Instant::now() + retransmit_interval;
        let deadline = Instant::now() + timeout;
        let mut buf = [0u8; MAX_LAN_PACKET_BYTES + 1];
        loop {
            let now = Instant::now();
            if now >= deadline {
                return Err(LanSignalingError::Timeout);
            }
            if now >= next_send {
                let _ = socket.send_to(&encoded, host.signal_addr);
                next_send = now + retransmit_interval;
            }
            let remaining = deadline.saturating_duration_since(now);
            let _ = socket.set_read_timeout(Some(remaining.min(Duration::from_millis(50))));

            match socket.recv_from(&mut buf) {
                Ok((len, src)) if src == host.signal_addr => {
                    if let Ok(LanMessage::OfferResponse {
                        request_id: resp_id,
                        session_id,
                        compact_offer,
                    }) = decode_lan_message(&buf[..len])
                        && resp_id == request_id
                        && session_id == host.session_id
                    {
                        ServerlessQrSignaling.decode_invite(&compact_offer)?;
                        return Ok((request_id, compact_offer));
                    }
                }
                Ok(_) => {}
                Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(err) => return Err(LanSignalingError::Io(err)),
            }
        }
    }

    /// Submit a compressed `JA1:` SDP Answer to the Host and wait for its acknowledgement.
    pub fn submit_answer(
        &self,
        host: &DiscoveredHost,
        request_id: u64,
        guest_name: &str,
        compact_answer: &str,
        timeout: Duration,
    ) -> Result<(), LanSignalingError> {
        ServerlessQrSignaling.decode_answer(&compact_answer.to_string())?;
        let socket = bind_ephemeral_like(host.signal_addr)?;
        socket.set_read_timeout(Some(Duration::from_millis(50)))?;

        let msg = LanMessage::AnswerSubmit {
            request_id,
            session_id: host.session_id,
            guest_name: truncate_utf8(guest_name, MAX_LABEL_BYTES),
            compact_answer: compact_answer.to_string(),
        };
        let encoded = encode_lan_message(&msg)?;
        socket.send_to(&encoded, host.signal_addr)?;

        let retransmit_interval = Duration::from_millis(250);
        let mut next_send = Instant::now() + retransmit_interval;
        let deadline = Instant::now() + timeout;
        let mut buf = [0u8; MAX_LAN_PACKET_BYTES + 1];
        loop {
            let now = Instant::now();
            if now >= deadline {
                return Err(LanSignalingError::Timeout);
            }
            if now >= next_send {
                let _ = socket.send_to(&encoded, host.signal_addr);
                next_send = now + retransmit_interval;
            }
            let remaining = deadline.saturating_duration_since(now);
            let _ = socket.set_read_timeout(Some(remaining.min(Duration::from_millis(50))));

            match socket.recv_from(&mut buf) {
                Ok((len, src)) if src == host.signal_addr => {
                    if let Ok(LanMessage::AnswerAck {
                        request_id: ack_id,
                        accepted,
                        reason,
                    }) = decode_lan_message(&buf[..len])
                        && ack_id == request_id
                    {
                        if accepted {
                            return Ok(());
                        }
                        return Err(LanSignalingError::Rejected(
                            reason.unwrap_or_else(|| "rejected by host".to_string()),
                        ));
                    }
                }
                Ok(_) => {}
                Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(err) => return Err(LanSignalingError::Io(err)),
            }
        }
    }

    fn record_host(&mut self, entry: DiscoveredHost) {
        let key = (entry.session_id, entry.signal_addr);
        if !self.hosts.contains_key(&key) && self.hosts.len() >= self.config.max_hosts {
            // Prune expired first; if still full, evict the oldest seen entry.
            self.prune_expired(now_unix_ms());
            if self.hosts.len() >= self.config.max_hosts
                && let Some(oldest_key) = self
                    .hosts
                    .iter()
                    .min_by_key(|(_, h)| h.last_seen_ms)
                    .map(|(k, _)| *k)
            {
                self.hosts.remove(&oldest_key);
            }
        }
        self.hosts.insert(key, entry);
    }
}

fn bind_ephemeral_like(target: SocketAddr) -> Result<UdpSocket, LanSignalingError> {
    let bind_addr = match target {
        SocketAddr::V4(v4) if v4.ip().is_loopback() => SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
        SocketAddr::V4(_) => SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0)),
        SocketAddr::V6(_) => SocketAddr::from(([0u16; 8], 0)),
    };
    Ok(UdpSocket::bind(bind_addr)?)
}

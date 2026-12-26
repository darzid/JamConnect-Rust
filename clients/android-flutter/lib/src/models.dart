/// Session role for a JamConnect peer.
enum JamRole {
  idle,
  host,
  guest,
}

/// Bitmask constants matching `jamconnector_core::Permissions`.
class JamPermissions {
  const JamPermissions._();

  static const int none = 0;
  static const int canTransport = 0x01;
  static const int canTempo = 0x02;
  static const int canSendCc = 0x04;
  static const int canSendNotes = 0x08;
  static const int canSendPattern = 0x10;
  static const int canStreamAudio = 0x20;
  static const int defaultGuest = canSendCc | canSendNotes;
  static const int all = 0x3F;
}

class JamPeerInfo {
  const JamPeerInfo({
    required this.peerId,
    required this.displayName,
    required this.appType,
    required this.permissions,
    this.rttUs = 0,
    this.patternSchema,
  });

  final int peerId;
  final String displayName;
  final String appType;
  final int permissions;
  final int rttUs;
  final String? patternSchema;

  JamPeerInfo copyWith({
    int? permissions,
    String? displayName,
    String? appType,
    int? rttUs,
    String? patternSchema,
  }) {
    return JamPeerInfo(
      peerId: peerId,
      displayName: displayName ?? this.displayName,
      appType: appType ?? this.appType,
      permissions: permissions ?? this.permissions,
      rttUs: rttUs ?? this.rttUs,
      patternSchema: patternSchema ?? this.patternSchema,
    );
  }

  factory JamPeerInfo.fromMap(Map<Object?, Object?> map) {
    return JamPeerInfo(
      peerId: (map['peerId'] as num?)?.toInt() ?? 0,
      displayName: (map['displayName'] as String?) ?? 'Jammer',
      appType: (map['appType'] as String?) ?? 'unknown',
      permissions: (map['permissions'] as num?)?.toInt() ?? 0,
      rttUs: (map['rttUs'] as num?)?.toInt() ?? 0,
      patternSchema: map['patternSchema'] as String?,
    );
  }
}

class JamSyncQuality {
  const JamSyncQuality({
    required this.locked,
    required this.rttUs,
    required this.jitterUs,
    required this.offsetUs,
  });

  final bool locked;
  final int rttUs;
  final int jitterUs;
  final int offsetUs;
}

class JamAudioRoutingState {
  const JamAudioRoutingState({
    this.enabled = false,
    this.mixerPeerId,
  });

  final bool enabled;
  final int? mixerPeerId;
}

class JamClockReading {
  const JamClockReading({
    required this.effectiveHostTimeUs,
    required this.isPlaying,
    required this.beat,
    required this.phase,
    required this.bpm,
    required this.quantum,
  });

  final int effectiveHostTimeUs;
  final bool isPlaying;
  final double beat;
  final double phase;
  final double bpm;
  final int quantum;
}

/// Square QR module matrix returned by Rust `jamconnect_ffi_qr_matrix`.
class JamQrMatrix {
  const JamQrMatrix({
    required this.side,
    required this.modules,
  });

  final int side;
  final List<bool> modules;

  bool isDark(int x, int y) {
    if (x < 0 || y < 0 || x >= side || y >= side) return false;
    return modules[y * side + x];
  }
}

/// Immutable snapshot of JamConnect session state for Flutter widgets.
class JamSessionState {
  const JamSessionState({
    this.role = JamRole.idle,
    this.connected = false,
    this.displayName = 'FlutterJammer',
    this.appType = 'flutter',
    this.sessionId = '',
    this.sessionName = '',
    this.assignedPeerId,
    this.localPermissions = JamPermissions.all,
    this.peers = const <JamPeerInfo>[],
    this.pendingInvitePeerId,
    this.pendingInvitePayload,
    this.pendingAnswerPayload,
    this.syncQuality,
    this.audioRouting = const JamAudioRoutingState(),
    this.latencyCompMs = 0.0,
    this.pendingParamRequests = const <int>{},
    this.activeParamGrants = const <int>{},
    this.connectorVersion = 'unknown',
    this.powerLocksHeld = false,
    this.errorMessage,
  });

  final JamRole role;
  final bool connected;
  final String displayName;
  final String appType;
  final String sessionId;
  final String sessionName;
  final int? assignedPeerId;
  final int localPermissions;
  final List<JamPeerInfo> peers;
  final int? pendingInvitePeerId;
  final String? pendingInvitePayload;
  final String? pendingAnswerPayload;
  final JamSyncQuality? syncQuality;
  final JamAudioRoutingState audioRouting;
  final double latencyCompMs;
  final Set<int> pendingParamRequests;
  final Set<int> activeParamGrants;
  final String connectorVersion;
  final bool powerLocksHeld;
  final String? errorMessage;

  bool get isLocalMixer =>
      connected &&
      assignedPeerId != null &&
      audioRouting.enabled &&
      audioRouting.mixerPeerId == assignedPeerId;

  JamSessionState copyWith({
    JamRole? role,
    bool? connected,
    String? displayName,
    String? appType,
    String? sessionId,
    String? sessionName,
    int? assignedPeerId,
    bool clearAssignedPeerId = false,
    int? localPermissions,
    List<JamPeerInfo>? peers,
    int? pendingInvitePeerId,
    bool clearPendingInvite = false,
    String? pendingInvitePayload,
    String? pendingAnswerPayload,
    bool clearPendingAnswer = false,
    JamSyncQuality? syncQuality,
    bool clearSyncQuality = false,
    JamAudioRoutingState? audioRouting,
    double? latencyCompMs,
    Set<int>? pendingParamRequests,
    Set<int>? activeParamGrants,
    String? connectorVersion,
    bool? powerLocksHeld,
    String? errorMessage,
    bool clearError = false,
  }) {
    return JamSessionState(
      role: role ?? this.role,
      connected: connected ?? this.connected,
      displayName: displayName ?? this.displayName,
      appType: appType ?? this.appType,
      sessionId: sessionId ?? this.sessionId,
      sessionName: sessionName ?? this.sessionName,
      assignedPeerId:
          clearAssignedPeerId ? null : (assignedPeerId ?? this.assignedPeerId),
      localPermissions: localPermissions ?? this.localPermissions,
      peers: peers ?? this.peers,
      pendingInvitePeerId: clearPendingInvite
          ? null
          : (pendingInvitePeerId ?? this.pendingInvitePeerId),
      pendingInvitePayload: clearPendingInvite
          ? null
          : (pendingInvitePayload ?? this.pendingInvitePayload),
      pendingAnswerPayload: clearPendingAnswer
          ? null
          : (pendingAnswerPayload ?? this.pendingAnswerPayload),
      syncQuality:
          clearSyncQuality ? null : (syncQuality ?? this.syncQuality),
      audioRouting: audioRouting ?? this.audioRouting,
      latencyCompMs: latencyCompMs ?? this.latencyCompMs,
      pendingParamRequests: pendingParamRequests ?? this.pendingParamRequests,
      activeParamGrants: activeParamGrants ?? this.activeParamGrants,
      connectorVersion: connectorVersion ?? this.connectorVersion,
      powerLocksHeld: powerLocksHeld ?? this.powerLocksHeld,
      errorMessage: clearError ? null : (errorMessage ?? this.errorMessage),
    );
  }
}

/// Validates and trims `JC1:` / `JA1:` signaling payloads.
String? extractJamPayload(String raw, {String? expectedPrefix}) {
  final trimmed = raw.trim();
  if (trimmed.isEmpty) return null;
  if (expectedPrefix != null) {
    return trimmed.startsWith(expectedPrefix) ? trimmed : null;
  }
  if (trimmed.startsWith('JC1:') || trimmed.startsWith('JA1:')) {
    return trimmed;
  }
  return null;
}

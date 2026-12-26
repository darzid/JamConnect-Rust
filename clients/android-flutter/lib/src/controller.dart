import 'dart:async';

import 'package:flutter/foundation.dart';

import 'models.dart';
import 'platform_channel.dart';

/// Stateful controller coordinating [JamConnectPlatform], `WakeLock`/`WifiLock`
/// lifecycle, permissions, Mixer role assignment, `#47` parameter control consent,
/// and Host→Guest session metadata sync.
class JamConnectController extends ChangeNotifier {
  JamConnectController({
    JamConnectPlatform? platform,
    String initialDisplayName = 'FlutterJammer',
    String appType = 'flutter',
    this.patternSchema,
  })  : _platform = platform ?? MethodChannelJamConnectPlatform(),
        _state = JamSessionState(
          displayName:
              initialDisplayName.trim().isEmpty ? 'FlutterJammer' : initialDisplayName.trim(),
          appType: appType,
        ) {
    _eventSub = _platform.events.listen(_handleEvent);
  }

  static const double minLatencyMs = -200.0;
  static const double maxLatencyMs = 200.0;

  final JamConnectPlatform _platform;
  final String? patternSchema;
  StreamSubscription<Map<Object?, Object?>>? _eventSub;
  JamSessionState _state;
  bool _disposed = false;

  JamSessionState get state => _state;

  JamQrMatrix? encodeQrMatrix(String payload) =>
      _platform.encodeQrMatrix(payload);

  void _update(JamSessionState next) {
    if (_disposed) return;
    _state = next;
    notifyListeners();
  }

  void clearError() {
    _update(_state.copyWith(clearError: true));
  }

  Future<void> initVersion() async {
    try {
      final version = await _platform.getVersion();
      _update(_state.copyWith(connectorVersion: version));
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<void> updateDisplayName(String name) async {
    final clean = name.trim().isEmpty ? 'FlutterJammer' : name.trim();
    _update(_state.copyWith(displayName: clean));
    if (_state.role == JamRole.idle) return;
    try {
      await _platform.updatePeerProfile(
        displayName: clean,
        appType: _state.appType,
        patternSchema: patternSchema,
      );
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<void> setSessionName(String name) async {
    final clean = name.trim();
    _update(_state.copyWith(sessionName: clean));
    if (_state.role == JamRole.host && _state.sessionId.isNotEmpty) {
      try {
        await _platform.setSessionMeta(_state.sessionId, clean);
      } catch (err) {
        _update(_state.copyWith(errorMessage: err.toString()));
      }
    }
  }

  Future<void> startHost({
    String? sessionId,
    String? sessionName,
    double initialBpm = 120.0,
  }) async {
    if (_state.role != JamRole.idle) return;
    final sid = sessionId ?? 'sess-${DateTime.now().millisecondsSinceEpoch}';
    final sname = (sessionName != null && sessionName.trim().isNotEmpty)
        ? sessionName.trim()
        : (_state.sessionName.isNotEmpty
            ? _state.sessionName
            : 'Flutter Jam Session');
    try {
      await _platform.startHost(
        displayName: _state.displayName,
        appType: _state.appType,
        sessionId: sid,
        sessionName: sname,
        initialBpm: initialBpm,
        audioLatencyCompMs: _state.latencyCompMs,
        patternSchema: patternSchema,
      );
      final held = await _platform.acquirePowerLocks();
      final version = await _platform.getVersion();
      _update(
        _state.copyWith(
          role: JamRole.host,
          connected: true,
          assignedPeerId: 0,
          localPermissions: JamPermissions.all,
          sessionId: sid,
          sessionName: sname,
          connectorVersion: version,
          powerLocksHeld: held,
          clearPendingInvite: true,
          clearPendingAnswer: true,
          clearError: true,
        ),
      );
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<void> startGuest() async {
    if (_state.role != JamRole.idle) return;
    try {
      await _platform.startGuest(
        displayName: _state.displayName,
        appType: _state.appType,
        audioLatencyCompMs: _state.latencyCompMs,
        patternSchema: patternSchema,
      );
      final held = await _platform.acquirePowerLocks();
      final version = await _platform.getVersion();
      _update(
        _state.copyWith(
          role: JamRole.guest,
          connected: true,
          clearAssignedPeerId: true,
          localPermissions: JamPermissions.none,
          sessionId: '',
          sessionName: '',
          connectorVersion: version,
          powerLocksHeld: held,
          clearPendingInvite: true,
          clearPendingAnswer: true,
          clearError: true,
        ),
      );
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<String?> createInvite() async {
    if (_state.role != JamRole.host) return null;
    try {
      final inv = await _platform.createInvite();
      _update(
        _state.copyWith(
          pendingInvitePeerId: inv.peerId,
          pendingInvitePayload: inv.payload,
          clearError: true,
        ),
      );
      return inv.payload;
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
      return null;
    }
  }

  Future<String?> acceptInvite(String rawInvite) async {
    if (_state.role != JamRole.guest) return null;
    final payload = extractJamPayload(rawInvite, expectedPrefix: 'JC1:');
    if (payload == null) {
      _update(
        _state.copyWith(
          errorMessage: 'Invalid invite: expected JC1: payload.',
        ),
      );
      return null;
    }
    try {
      final answer = await _platform.acceptInvite(payload);
      _update(
        _state.copyWith(
          pendingAnswerPayload: answer,
          clearError: true,
        ),
      );
      return answer;
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
      return null;
    }
  }

  Future<bool> completeHandshake(String rawAnswer) async {
    if (_state.role != JamRole.host) return false;
    final peerId = _state.pendingInvitePeerId;
    if (peerId == null) {
      _update(
        _state.copyWith(
          errorMessage: 'Create an invite (JC1) before completing a handshake.',
        ),
      );
      return false;
    }
    final payload = extractJamPayload(rawAnswer, expectedPrefix: 'JA1:');
    if (payload == null) {
      _update(
        _state.copyWith(
          errorMessage: 'Invalid answer: expected JA1: payload.',
        ),
      );
      return false;
    }
    try {
      await _platform.completeHandshake(peerId, payload);
      _update(
        _state.copyWith(
          clearPendingInvite: true,
          clearError: true,
        ),
      );
      return true;
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
      return false;
    }
  }

  Future<void> setAudioLatencyCompMs(double ms) async {
    final clamped = ms.clamp(minLatencyMs, maxLatencyMs);
    _update(_state.copyWith(latencyCompMs: clamped));
    try {
      await _platform.setAudioLatencyCompMs(clamped);
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<void> setPeerPermissionFlag(
    int peerId,
    int flag,
    bool enabled,
  ) async {
    final idx = _state.peers.indexWhere((p) => p.peerId == peerId);
    if (idx < 0) return;
    final peer = _state.peers[idx];
    final nextPerms =
        enabled ? (peer.permissions | flag) : (peer.permissions & ~flag);
    final updatedPeers = List<JamPeerInfo>.from(_state.peers);
    updatedPeers[idx] = peer.copyWith(permissions: nextPerms);
    _update(_state.copyWith(peers: updatedPeers));
    try {
      await _platform.setPeerPermissions(peerId, nextPerms);
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<void> assignMixerRole(int? mixerPeerId) async {
    final enabled = mixerPeerId != null;
    _update(
      _state.copyWith(
        audioRouting: JamAudioRoutingState(
          enabled: enabled,
          mixerPeerId: mixerPeerId,
        ),
      ),
    );
    try {
      await _platform.setAudioRouting(
        enabled: enabled,
        mixerPeerId: mixerPeerId,
      );
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<void> kickPeer(int peerId) async {
    try {
      await _platform.kickPeer(peerId);
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<void> respondParamControl(int requesterPeerId, bool accepted) async {
    final nextPending = Set<int>.from(_state.pendingParamRequests)
      ..remove(requesterPeerId);
    _update(_state.copyWith(pendingParamRequests: nextPending));
    try {
      await _platform.respondParamControl(requesterPeerId, accepted);
    } catch (err) {
      _update(_state.copyWith(errorMessage: err.toString()));
    }
  }

  Future<void> disconnect() async {
    try {
      await _platform.disconnect();
    } catch (_) {
      // Proceed with local cleanup.
    }
    try {
      await _platform.releasePowerLocks();
    } catch (_) {
      // Ignore lock release failures during teardown.
    }
    _resetState();
  }

  void _resetState() {
    _update(
      _state.copyWith(
        role: JamRole.idle,
        connected: false,
        clearAssignedPeerId: true,
        localPermissions: JamPermissions.all,
        peers: const <JamPeerInfo>[],
        clearPendingInvite: true,
        clearPendingAnswer: true,
        clearSyncQuality: true,
        audioRouting: const JamAudioRoutingState(),
        pendingParamRequests: const <int>{},
        activeParamGrants: const <int>{},
        powerLocksHeld: false,
      ),
    );
  }

  void _handleEvent(Map<Object?, Object?> event) {
    final type = event['type'] as String?;
    switch (type) {
      case 'welcomeReceived':
        _update(
          _state.copyWith(
            connected: true,
            assignedPeerId: (event['assignedPeerId'] as num?)?.toInt(),
            localPermissions: (event['permissions'] as num?)?.toInt() ?? 0,
          ),
        );
      case 'peerJoined':
        final rawPeer = event['peer'];
        if (rawPeer is Map<Object?, Object?>) {
          final peer = JamPeerInfo.fromMap(rawPeer);
          final next = _state.peers.where((p) => p.peerId != peer.peerId).toList()
            ..add(peer);
          _update(_state.copyWith(peers: next));
        }
      case 'peerLeft':
        final peerId = (event['peerId'] as num?)?.toInt();
        if (peerId != null) {
          _update(
            _state.copyWith(
              peers: _state.peers.where((p) => p.peerId != peerId).toList(),
              pendingParamRequests:
                  Set<int>.from(_state.pendingParamRequests)..remove(peerId),
              activeParamGrants:
                  Set<int>.from(_state.activeParamGrants)..remove(peerId),
            ),
          );
        }
      case 'hostDisconnected':
        unawaited(_platform.releasePowerLocks());
        _resetState();
      case 'rosterUpdated':
        final rawPeers = event['peers'];
        if (rawPeers is List) {
          final peers = rawPeers
              .whereType<Map<Object?, Object?>>()
              .map(JamPeerInfo.fromMap)
              .toList();
          _update(_state.copyWith(peers: peers));
        }
      case 'permissionsChanged':
        final peerId = (event['peerId'] as num?)?.toInt();
        final perms = (event['permissions'] as num?)?.toInt();
        if (peerId != null && perms != null) {
          final peers = _state.peers
              .map((p) => p.peerId == peerId ? p.copyWith(permissions: perms) : p)
              .toList();
          _update(
            _state.copyWith(
              peers: peers,
              localPermissions:
                  _state.assignedPeerId == peerId ? perms : _state.localPermissions,
            ),
          );
        }
      case 'audioRoutingChanged':
        _update(
          _state.copyWith(
            audioRouting: JamAudioRoutingState(
              enabled: (event['enabled'] as bool?) ?? false,
              mixerPeerId: (event['mixerPeerId'] as num?)?.toInt(),
            ),
          ),
        );
      case 'sessionMetaChanged':
        _update(
          _state.copyWith(
            sessionId: (event['sessionId'] as String?) ?? '',
            sessionName: (event['sessionName'] as String?) ?? '',
          ),
        );
      case 'syncQualityChanged':
        _update(
          _state.copyWith(
            syncQuality: JamSyncQuality(
              locked: (event['locked'] as bool?) ?? false,
              rttUs: (event['rttUs'] as num?)?.toInt() ?? 0,
              jitterUs: (event['jitterUs'] as num?)?.toInt() ?? 0,
              offsetUs: (event['offsetUs'] as num?)?.toInt() ?? 0,
            ),
          ),
        );
      case 'paramControlRequested':
        final reqId = (event['requesterPeerId'] as num?)?.toInt();
        if (reqId != null) {
          _update(
            _state.copyWith(
              pendingParamRequests:
                  Set<int>.from(_state.pendingParamRequests)..add(reqId),
            ),
          );
        }
      case 'paramControlResponded':
        final reqId = (event['requesterPeerId'] as num?)?.toInt();
        final targetId = (event['targetPeerId'] as num?)?.toInt();
        final accepted = (event['accepted'] as bool?) ?? false;
        final pending = Set<int>.from(_state.pendingParamRequests)
          ..remove(reqId);
        final grants = Set<int>.from(_state.activeParamGrants);
        if (accepted && reqId != null && targetId != null) {
          grants..add(reqId)..add(targetId);
        }
        _update(
          _state.copyWith(
            pendingParamRequests: pending,
            activeParamGrants: grants,
          ),
        );
      case 'paramControlRevoked':
        final reqId = (event['requesterPeerId'] as num?)?.toInt();
        final targetId = (event['targetPeerId'] as num?)?.toInt();
        _update(
          _state.copyWith(
            pendingParamRequests: Set<int>.from(_state.pendingParamRequests)
              ..remove(reqId)
              ..remove(targetId),
            activeParamGrants: Set<int>.from(_state.activeParamGrants)
              ..remove(reqId)
              ..remove(targetId),
          ),
        );
      case 'protocolError':
        _update(
          _state.copyWith(
            errorMessage: (event['detail'] as String?) ?? 'Protocol error',
          ),
        );
      default:
        break;
    }
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(_eventSub?.cancel());
    unawaited(_platform.releasePowerLocks());
    super.dispose();
  }
}

import 'dart:async';

import 'package:flutter/services.dart';

import 'models.dart';
import 'native_ffi.dart';

/// Testable platform abstraction combining Android `MethodChannel`/`EventChannel`
/// session control with direct `dart:ffi` helpers.
abstract class JamConnectPlatform {
  Stream<Map<Object?, Object?>> get events;

  Future<String> getVersion();
  Future<void> startHost({
    required String displayName,
    required String appType,
    required String sessionId,
    required String sessionName,
    double initialBpm = 120.0,
    int defaultGuestPermissions =
        JamPermissions.defaultGuest | JamPermissions.canStreamAudio,
    double audioLatencyCompMs = 0.0,
    String? patternSchema,
  });
  Future<void> startGuest({
    required String displayName,
    required String appType,
    double audioLatencyCompMs = 0.0,
    String? patternSchema,
  });
  Future<({int peerId, String payload})> createInvite();
  Future<String> acceptInvite(String inviteJc1);
  Future<void> completeHandshake(int peerId, String answerJa1);
  Future<void> setAudioLatencyCompMs(double compMs);
  Future<void> setPeerPermissions(int peerId, int permissions);
  Future<void> kickPeer(int peerId, {String reason = 'Removed by Host'});
  Future<void> setAudioRouting({required bool enabled, int? mixerPeerId});
  Future<void> setSessionMeta(String sessionId, String sessionName);
  Future<void> updatePeerProfile({
    required String displayName,
    required String appType,
    String? patternSchema,
  });
  Future<void> respondParamControl(int requesterPeerId, bool accepted);
  Future<bool> acquirePowerLocks();
  Future<void> releasePowerLocks();
  Future<void> disconnect();

  JamQrMatrix? encodeQrMatrix(String payload);
}

/// Default Android implementation using `MethodChannel`, `EventChannel`, and `dart:ffi`.
class MethodChannelJamConnectPlatform implements JamConnectPlatform {
  MethodChannelJamConnectPlatform({
    MethodChannel? methodChannel,
    EventChannel? eventChannel,
    JamConnectNativeFfi? nativeFfi,
  })  : _methods =
            methodChannel ?? const MethodChannel('com.jamconnect/methods'),
        _events = eventChannel ?? const EventChannel('com.jamconnect/events'),
        _ffi = nativeFfi ?? JamConnectNativeFfi.tryOpen();

  final MethodChannel _methods;
  final EventChannel _events;
  final JamConnectNativeFfi? _ffi;

  @override
  Stream<Map<Object?, Object?>> get events => _events
      .receiveBroadcastStream()
      .where((dynamic e) => e is Map)
      .map((dynamic e) => e as Map<Object?, Object?>);

  @override
  Future<String> getVersion() async {
    final ffiVersion = _ffi?.getVersion();
    if (ffiVersion != null && ffiVersion.isNotEmpty) return ffiVersion;
    final res = await _methods.invokeMethod<String>('getVersion');
    return res ?? 'unknown';
  }

  @override
  Future<void> startHost({
    required String displayName,
    required String appType,
    required String sessionId,
    required String sessionName,
    double initialBpm = 120.0,
    int defaultGuestPermissions =
        JamPermissions.defaultGuest | JamPermissions.canStreamAudio,
    double audioLatencyCompMs = 0.0,
    String? patternSchema,
  }) async {
    await _methods.invokeMethod<Object?>('startHost', <String, Object?>{
      'displayName': displayName,
      'appType': appType,
      'sessionId': sessionId,
      'sessionName': sessionName,
      'initialBpm': initialBpm,
      'defaultGuestPermissions': defaultGuestPermissions,
      'audioLatencyCompMs': audioLatencyCompMs,
      'patternSchema': patternSchema,
    });
  }

  @override
  Future<void> startGuest({
    required String displayName,
    required String appType,
    double audioLatencyCompMs = 0.0,
    String? patternSchema,
  }) async {
    await _methods.invokeMethod<Object?>('startGuest', <String, Object?>{
      'displayName': displayName,
      'appType': appType,
      'audioLatencyCompMs': audioLatencyCompMs,
      'patternSchema': patternSchema,
    });
  }

  @override
  Future<({int peerId, String payload})> createInvite() async {
    final res = await _methods.invokeMapMethod<String, Object?>('createInvite');
    return (
      peerId: (res?['peerId'] as num?)?.toInt() ?? 1,
      payload: (res?['payload'] as String?) ?? '',
    );
  }

  @override
  Future<String> acceptInvite(String inviteJc1) async {
    final res = await _methods.invokeMapMethod<String, Object?>(
      'acceptInvite',
      <String, Object?>{'payload': inviteJc1},
    );
    return (res?['payload'] as String?) ?? '';
  }

  @override
  Future<void> completeHandshake(int peerId, String answerJa1) async {
    await _methods.invokeMethod<Object?>(
      'completeHandshake',
      <String, Object?>{'peerId': peerId, 'payload': answerJa1},
    );
  }

  @override
  Future<void> setAudioLatencyCompMs(double compMs) async {
    await _methods.invokeMethod<Object?>(
      'setAudioLatencyCompMs',
      <String, Object?>{'compMs': compMs},
    );
  }

  @override
  Future<void> setPeerPermissions(int peerId, int permissions) async {
    await _methods.invokeMethod<Object?>(
      'setPeerPermissions',
      <String, Object?>{'peerId': peerId, 'permissions': permissions},
    );
  }

  @override
  Future<void> kickPeer(int peerId, {String reason = 'Removed by Host'}) async {
    await _methods.invokeMethod<Object?>(
      'kickPeer',
      <String, Object?>{'peerId': peerId, 'reason': reason},
    );
  }

  @override
  Future<void> setAudioRouting({required bool enabled, int? mixerPeerId}) async {
    await _methods.invokeMethod<Object?>(
      'setAudioRouting',
      <String, Object?>{'enabled': enabled, 'mixerPeerId': mixerPeerId},
    );
  }

  @override
  Future<void> setSessionMeta(String sessionId, String sessionName) async {
    await _methods.invokeMethod<Object?>(
      'setSessionMeta',
      <String, Object?>{'sessionId': sessionId, 'sessionName': sessionName},
    );
  }

  @override
  Future<void> updatePeerProfile({
    required String displayName,
    required String appType,
    String? patternSchema,
  }) async {
    await _methods.invokeMethod<Object?>(
      'updatePeerProfile',
      <String, Object?>{
        'displayName': displayName,
        'appType': appType,
        'patternSchema': patternSchema,
      },
    );
  }

  @override
  Future<void> respondParamControl(int requesterPeerId, bool accepted) async {
    await _methods.invokeMethod<Object?>(
      'respondParamControl',
      <String, Object?>{
        'requesterPeerId': requesterPeerId,
        'accepted': accepted,
      },
    );
  }

  @override
  Future<bool> acquirePowerLocks() async {
    final held = await _methods.invokeMethod<bool>('acquirePowerLocks');
    return held ?? false;
  }

  @override
  Future<void> releasePowerLocks() async {
    await _methods.invokeMethod<Object?>('releasePowerLocks');
  }

  @override
  Future<void> disconnect() async {
    await _methods.invokeMethod<Object?>('disconnect');
  }

  @override
  JamQrMatrix? encodeQrMatrix(String payload) => _ffi?.encodeQrMatrix(payload);
}

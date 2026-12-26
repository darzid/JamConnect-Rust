import 'dart:async';

// Keep package:flutter/material.dart for Flutter >=3.24.0 compatibility with zero extra pub deps.
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:jamconnect_android_flutter/jamconnect_android_flutter.dart';

class FakeJamConnectPlatform implements JamConnectPlatform {
  final StreamController<Map<Object?, Object?>> _eventsCtrl =
      StreamController<Map<Object?, Object?>>.broadcast();

  bool powerLocksHeld = false;
  int acquireCalls = 0;
  int releaseCalls = 0;
  double lastLatencyMs = 0;
  (int, int)? lastPermissionsSet;
  ({bool enabled, int? mixerPeerId})? lastAudioRouting;
  (int, bool)? lastParamResponse;
  bool disconnected = false;

  @override
  Stream<Map<Object?, Object?>> get events => _eventsCtrl.stream;

  void emit(Map<Object?, Object?> event) => _eventsCtrl.add(event);

  Future<void> dispose() => _eventsCtrl.close();

  @override
  Future<String> getVersion() async => '0.1.15';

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
  }) async {}

  @override
  Future<void> startGuest({
    required String displayName,
    required String appType,
    double audioLatencyCompMs = 0.0,
    String? patternSchema,
  }) async {}

  @override
  Future<({int peerId, String payload})> createInvite() async =>
      (peerId: 1, payload: 'JC1:FAKEINVITE');

  @override
  Future<String> acceptInvite(String inviteJc1) async => 'JA1:FAKEANSWER';

  @override
  Future<void> completeHandshake(int peerId, String answerJa1) async {}

  @override
  Future<void> setAudioLatencyCompMs(double compMs) async {
    lastLatencyMs = compMs;
  }

  @override
  Future<void> setPeerPermissions(int peerId, int permissions) async {
    lastPermissionsSet = (peerId, permissions);
  }

  @override
  Future<void> kickPeer(int peerId, {String reason = 'Removed by Host'}) async {}

  @override
  Future<void> setAudioRouting({required bool enabled, int? mixerPeerId}) async {
    lastAudioRouting = (enabled: enabled, mixerPeerId: mixerPeerId);
  }

  @override
  Future<void> setSessionMeta(String sessionId, String sessionName) async {}

  @override
  Future<void> updatePeerProfile({
    required String displayName,
    required String appType,
    String? patternSchema,
  }) async {}

  @override
  Future<void> respondParamControl(int requesterPeerId, bool accepted) async {
    lastParamResponse = (requesterPeerId, accepted);
  }

  @override
  Future<bool> acquirePowerLocks() async {
    acquireCalls += 1;
    powerLocksHeld = true;
    return true;
  }

  @override
  Future<void> releasePowerLocks() async {
    releaseCalls += 1;
    powerLocksHeld = false;
  }

  @override
  Future<void> disconnect() async {
    disconnected = true;
  }

  @override
  JamQrMatrix? encodeQrMatrix(String payload) => const JamQrMatrix(
        side: 3,
        modules: <bool>[
          true, false, true,
          false, true, false,
          true, false, true,
        ],
      );
}

void main() {
  testWidgets(
    'Host flow acquires locks, invites, manages permissions/mixer, and disconnects',
    (WidgetTester tester) async {
      final platform = FakeJamConnectPlatform();
      final controller = JamConnectController(
        platform: platform,
        initialDisplayName: 'PixelHost',
        appType: 'jam303',
      );
      addTearDown(() async {
        controller.dispose();
        await platform.dispose();
      });

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: JamConnectPanel(controller: controller),
          ),
        ),
      );

      expect(find.text('Host Jam'), findsOneWidget);
      expect(find.text('LOCK'), findsNothing);

      await tester.tap(find.byKey(const Key('jc_host_btn')));
      await tester.pumpAndSettle();

      expect(controller.state.role, JamRole.host);
      expect(platform.powerLocksHeld, isTrue);
      expect(find.text('LOCK'), findsOneWidget);

      await tester.tap(find.byKey(const Key('jc_create_invite_btn')));
      await tester.pumpAndSettle();
      expect(find.byType(JamQrMatrixView), findsOneWidget);

      await tester.ensureVisible(find.byKey(const Key('jc_paste_field')));
      await tester.enterText(
        find.byKey(const Key('jc_paste_field')),
        '  JA1:FAKEANSWER  ',
      );
      await tester.ensureVisible(find.byKey(const Key('jc_submit_payload_btn')));
      await tester.tap(find.byKey(const Key('jc_submit_payload_btn')));
      await tester.pumpAndSettle();
      expect(controller.state.pendingInvitePayload, isNull);

      platform.emit(<Object?, Object?>{
        'type': 'peerJoined',
        'peer': <Object?, Object?>{
          'peerId': 1,
          'displayName': 'Sam',
          'appType': 'jam909',
          'permissions': JamPermissions.defaultGuest,
          'rttUs': 14000,
        },
      });
      await tester.pumpAndSettle();
      expect(find.text('Sam (jam909) · 14 ms'), findsOneWidget);

      // Toggle Tempo permission on Guest 1
      await tester.ensureVisible(find.byKey(const Key('jc_perm_1_Tempo')));
      await tester.tap(find.byKey(const Key('jc_perm_1_Tempo')));
      await tester.pumpAndSettle();
      expect(
        platform.lastPermissionsSet,
        (1, JamPermissions.defaultGuest | JamPermissions.canTempo),
      );

      // Assign Mixer role to Guest 1
      await tester.ensureVisible(find.byKey(const Key('jc_mixer_1')));
      await tester.tap(find.byKey(const Key('jc_mixer_1')));
      await tester.pumpAndSettle();
      expect(platform.lastAudioRouting, (enabled: true, mixerPeerId: 1));
      expect(find.text('MIXER'), findsOneWidget);

      // Disconnect releases WakeLock/WifiLock and resets state
      await tester.ensureVisible(find.byKey(const Key('jc_disconnect_btn')));
      await tester.tap(find.byKey(const Key('jc_disconnect_btn')));
      await tester.pumpAndSettle();
      expect(platform.disconnected, isTrue);
      expect(platform.powerLocksHeld, isFalse);
      expect(controller.state.role, JamRole.idle);
    },
  );

  testWidgets(
    'Guest flow validates JC1 prefix, adopts session meta, responds to #47 request, and releases locks on HostDisconnected',
    (WidgetTester tester) async {
      final platform = FakeJamConnectPlatform();
      final controller = JamConnectController(
        platform: platform,
        initialDisplayName: 'PixelGuest',
        appType: 'jam909',
      );
      addTearDown(() async {
        controller.dispose();
        await platform.dispose();
      });

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: JamConnectPanel(controller: controller),
          ),
        ),
      );

      await tester.tap(find.byKey(const Key('jc_join_btn')));
      await tester.pumpAndSettle();
      expect(controller.state.role, JamRole.guest);
      expect(platform.powerLocksHeld, isTrue);

      // Reject wrong prefix
      await tester.enterText(
        find.byKey(const Key('jc_paste_field')),
        'JA1:BADPREFIX',
      );
      await tester.tap(find.byKey(const Key('jc_submit_payload_btn')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('jc_error_banner')), findsOneWidget);

      // Accept valid JC1 invite
      await tester.enterText(
        find.byKey(const Key('jc_paste_field')),
        'JC1:VALIDINVITE',
      );
      await tester.tap(find.byKey(const Key('jc_submit_payload_btn')));
      await tester.pumpAndSettle();
      expect(controller.state.pendingAnswerPayload, 'JA1:FAKEANSWER');
      expect(find.byType(JamQrMatrixView), findsOneWidget);

      platform.emit(<Object?, Object?>{
        'type': 'welcomeReceived',
        'assignedPeerId': 2,
        'permissions': JamPermissions.defaultGuest,
      });
      platform.emit(<Object?, Object?>{
        'type': 'sessionMetaChanged',
        'sessionId': 'sess-host',
        'sessionName': 'Studio Session',
      });
      platform.emit(<Object?, Object?>{
        'type': 'audioRoutingChanged',
        'enabled': true,
        'mixerPeerId': 2,
      });
      platform.emit(<Object?, Object?>{
        'type': 'paramControlRequested',
        'requesterPeerId': 0,
      });
      await tester.pumpAndSettle();

      expect(find.text('Session: Studio Session'), findsOneWidget);
      expect(controller.state.isLocalMixer, isTrue);
      expect(find.text('MIXER'), findsOneWidget);

      await tester.ensureVisible(find.byKey(const Key('jc_accept_param_0')));
      await tester.tap(find.byKey(const Key('jc_accept_param_0')));
      await tester.pumpAndSettle();
      expect(platform.lastParamResponse, (0, true));

      // Adjust latency slider
      await controller.setAudioLatencyCompMs(250);
      expect(controller.state.latencyCompMs, 200);
      expect(platform.lastLatencyMs, 200);

      // Host disconnect releases locks and returns to idle
      platform.emit(<Object?, Object?>{
        'type': 'hostDisconnected',
        'reason': 'timedOut',
      });
      await tester.pumpAndSettle();
      expect(controller.state.role, JamRole.idle);
      expect(platform.powerLocksHeld, isFalse);
      expect(controller.state.isLocalMixer, isFalse);
    },
  );
}

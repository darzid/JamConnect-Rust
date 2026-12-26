// Keep package:flutter/material.dart for Flutter >=3.24.0 compatibility with zero extra pub deps.
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'controller.dart';
import 'models.dart';

/// Paints a [JamQrMatrix] crisp at any display size with a 2-module quiet zone.
class JamQrMatrixView extends StatelessWidget {
  const JamQrMatrixView({
    super.key,
    required this.payload,
    this.matrix,
    this.size = 200,
  });

  final String payload;
  final JamQrMatrix? matrix;
  final double size;

  @override
  Widget build(BuildContext context) {
    final m = matrix;
    if (m == null || m.side <= 0) {
      return Container(
        width: size,
        height: size,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          border: Border.all(color: Theme.of(context).dividerColor),
          borderRadius: BorderRadius.circular(8),
        ),
        padding: const EdgeInsets.all(12),
        child: Text(
          payload,
          maxLines: 4,
          overflow: TextOverflow.ellipsis,
          textAlign: TextAlign.center,
          style: Theme.of(context).textTheme.bodySmall,
        ),
      );
    }

    return Container(
      width: size,
      height: size,
      color: Colors.white,
      child: CustomPaint(
        painter: _QrMatrixPainter(m),
      ),
    );
  }
}

class _QrMatrixPainter extends CustomPainter {
  const _QrMatrixPainter(this.matrix);

  final JamQrMatrix matrix;

  @override
  void paint(Canvas canvas, Size size) {
    const quietZone = 2;
    final total = matrix.side + quietZone * 2;
    final cell = size.width / total;
    final darkPaint = Paint()..color = const Color(0xFF0F172A);
    canvas.drawRect(
      Offset.zero & size,
      Paint()..color = Colors.white,
    );
    for (var y = 0; y < matrix.side; y++) {
      for (var x = 0; x < matrix.side; x++) {
        if (matrix.isDark(x, y)) {
          canvas.drawRect(
            Rect.fromLTWH(
              (x + quietZone) * cell,
              (y + quietZone) * cell,
              cell + 0.25,
              cell + 0.25,
            ),
            darkPaint,
          );
        }
      }
    }
  }

  @override
  bool shouldRepaint(covariant _QrMatrixPainter oldDelegate) =>
      oldDelegate.matrix != matrix;
}

/// Presents [JamConnectPanel] inside a Material modal bottom sheet.
Future<void> showJamConnectBottomSheet(
  BuildContext context,
  JamConnectController controller, {
  Future<String?> Function(String expectedPrefix)? onScanQr,
}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    builder: (BuildContext ctx) {
      return SafeArea(
        child: Padding(
          padding: EdgeInsets.only(
            left: 16,
            right: 16,
            top: 16,
            bottom: 16 + MediaQuery.of(ctx).viewInsets.bottom,
          ),
          child: JamConnectPanel(
            controller: controller,
            onScanQr: onScanQr,
          ),
        ),
      );
    },
  );
}

/// Reusable Flutter panel for Host/Guest pairing, QR display/paste/scan,
/// peer permissions, Mixer role assignment, `#47` param control consent,
/// WakeLock/WifiLock indicator, and `-200..+200 ms` latency compensation.
class JamConnectPanel extends StatefulWidget {
  const JamConnectPanel({
    super.key,
    required this.controller,
    this.onScanQr,
  });

  final JamConnectController controller;
  final Future<String?> Function(String expectedPrefix)? onScanQr;

  @override
  State<JamConnectPanel> createState() => _JamConnectPanelState();
}

class _JamConnectPanelState extends State<JamConnectPanel> {
  final TextEditingController _displayNameCtrl = TextEditingController();
  final TextEditingController _sessionNameCtrl = TextEditingController();
  final TextEditingController _pasteCtrl = TextEditingController();

  @override
  void initState() {
    super.initState();
    _displayNameCtrl.text = widget.controller.state.displayName;
    _sessionNameCtrl.text = widget.controller.state.sessionName;
  }

  @override
  void dispose() {
    _displayNameCtrl.dispose();
    _sessionNameCtrl.dispose();
    _pasteCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.controller,
      builder: (BuildContext context, _) {
        final state = widget.controller.state;
        final isHost = state.role == JamRole.host;
        final isGuest = state.role == JamRole.guest;

        return SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              // Header
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: <Widget>[
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        'JamConnect',
                        style: Theme.of(context).textTheme.titleLarge,
                      ),
                      Text(
                        'Role: ${state.role.name.toUpperCase()} · v${state.connectorVersion}',
                        style: Theme.of(context).textTheme.bodySmall,
                      ),
                    ],
                  ),
                  Wrap(
                    spacing: 6,
                    children: <Widget>[
                      if (state.isLocalMixer) const _Badge('MIXER'),
                      if (state.powerLocksHeld) const _Badge('LOCK'),
                      if (state.syncQuality != null)
                        _Badge('${state.syncQuality!.rttUs ~/ 1000} ms'),
                    ],
                  ),
                ],
              ),
              const SizedBox(height: 12),

              // Error banner
              if (state.errorMessage != null) ...<Widget>[
                Card(
                  key: const Key('jc_error_banner'),
                  child: Padding(
                    padding: const EdgeInsets.all(10),
                    child: Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            state.errorMessage!,
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.error,
                            ),
                          ),
                        ),
                        TextButton(
                          onPressed: widget.controller.clearError,
                          child: const Text('Dismiss'),
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 8),
              ],

              // Display name & session name
              TextField(
                key: const Key('jc_display_name_field'),
                controller: _displayNameCtrl,
                decoration: InputDecoration(
                  labelText: 'Display Name',
                  border: const OutlineInputBorder(),
                  suffixIcon: TextButton(
                    onPressed: () => widget.controller
                        .updateDisplayName(_displayNameCtrl.text),
                    child: const Text('Save'),
                  ),
                ),
              ),
              const SizedBox(height: 8),
              if (state.role != JamRole.guest)
                TextField(
                  key: const Key('jc_session_name_field'),
                  controller: _sessionNameCtrl,
                  decoration: InputDecoration(
                    labelText: 'Jam Session Name',
                    border: const OutlineInputBorder(),
                    suffixIcon: isHost
                        ? TextButton(
                            onPressed: () => widget.controller
                                .setSessionName(_sessionNameCtrl.text),
                            child: const Text('Sync'),
                          )
                        : null,
                  ),
                )
              else if (state.sessionName.isNotEmpty)
                Text('Session: ${state.sessionName}'),
              const SizedBox(height: 12),

              // Idle Host / Join buttons
              if (state.role == JamRole.idle)
                Row(
                  children: <Widget>[
                    Expanded(
                      child: ElevatedButton(
                        key: const Key('jc_host_btn'),
                        onPressed: () => widget.controller.startHost(
                          sessionName: _sessionNameCtrl.text,
                        ),
                        child: const Text('Host Jam'),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: OutlinedButton(
                        key: const Key('jc_join_btn'),
                        onPressed: widget.controller.startGuest,
                        child: const Text('Join Jam'),
                      ),
                    ),
                  ],
                )
              else
                OutlinedButton(
                  key: const Key('jc_disconnect_btn'),
                  onPressed: widget.controller.disconnect,
                  child: const Text('Disconnect'),
                ),

              // Signaling section
              if (isHost || isGuest) ...<Widget>[
                const Divider(height: 24),
                if (isHost)
                  ElevatedButton(
                    key: const Key('jc_create_invite_btn'),
                    onPressed: widget.controller.createInvite,
                    child: const Text('Create Invite (JC1)'),
                  ),
                if ((isHost ? state.pendingInvitePayload : state.pendingAnswerPayload) !=
                    null) ...<Widget>[
                  const SizedBox(height: 8),
                  _QrCard(
                    label: isHost ? 'Invite QR (JC1)' : 'Answer QR (JA1)',
                    payload: isHost
                        ? state.pendingInvitePayload!
                        : state.pendingAnswerPayload!,
                    matrix: widget.controller.encodeQrMatrix(
                      isHost
                          ? state.pendingInvitePayload!
                          : state.pendingAnswerPayload!,
                    ),
                  ),
                ],
                if (widget.onScanQr != null) ...<Widget>[
                  const SizedBox(height: 8),
                  OutlinedButton(
                    key: const Key('jc_scan_qr_btn'),
                    onPressed: () async {
                      final prefix = isHost ? 'JA1:' : 'JC1:';
                      final scanned = await widget.onScanQr!(prefix);
                      if (scanned == null || scanned.isEmpty) return;
                      if (isHost) {
                        await widget.controller.completeHandshake(scanned);
                      } else {
                        await widget.controller.acceptInvite(scanned);
                      }
                    },
                    child: Text(isHost ? 'Scan Guest QR' : 'Scan Host QR'),
                  ),
                ],
                const SizedBox(height: 8),
                TextField(
                  key: const Key('jc_paste_field'),
                  controller: _pasteCtrl,
                  decoration: InputDecoration(
                    labelText: isHost
                        ? 'Paste Guest Answer (JA1:...)'
                        : 'Paste Host Invite (JC1:...)',
                    border: const OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 8),
                ElevatedButton(
                  key: const Key('jc_submit_payload_btn'),
                  onPressed: () async {
                    final value = _pasteCtrl.text;
                    _pasteCtrl.clear();
                    if (isHost) {
                      await widget.controller.completeHandshake(value);
                    } else {
                      await widget.controller.acceptInvite(value);
                    }
                  },
                  child: Text(isHost ? 'Complete Handshake' : 'Accept Invite'),
                ),
              ],

              // Audio Latency Compensation (-200..+200 ms)
              const Divider(height: 24),
              Text(
                'Audio Latency Compensation: ${state.latencyCompMs.round()} ms',
              ),
              Slider(
                key: const Key('jc_latency_slider'),
                min: JamConnectController.minLatencyMs,
                max: JamConnectController.maxLatencyMs,
                value: state.latencyCompMs.clamp(
                  JamConnectController.minLatencyMs,
                  JamConnectController.maxLatencyMs,
                ),
                onChanged: widget.controller.setAudioLatencyCompMs,
              ),

              // Pending #47 param control requests
              if (state.pendingParamRequests.isNotEmpty) ...<Widget>[
                const Divider(height: 24),
                Text(
                  'Parameter Control Requests',
                  style: Theme.of(context).textTheme.titleSmall,
                ),
                ...state.pendingParamRequests.map((int requesterId) {
                  return Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: <Widget>[
                      Text('Peer #$requesterId'),
                      Row(
                        children: <Widget>[
                          ElevatedButton(
                            key: Key('jc_accept_param_$requesterId'),
                            onPressed: () => widget.controller
                                .respondParamControl(requesterId, true),
                            child: const Text('Accept'),
                          ),
                          const SizedBox(width: 6),
                          OutlinedButton(
                            key: Key('jc_decline_param_$requesterId'),
                            onPressed: () => widget.controller
                                .respondParamControl(requesterId, false),
                            child: const Text('Decline'),
                          ),
                        ],
                      ),
                    ],
                  );
                }),
              ],

              // Peer roster
              if (state.peers.isNotEmpty) ...<Widget>[
                const Divider(height: 24),
                Text(
                  'Peers (${state.peers.length})',
                  style: Theme.of(context).textTheme.titleSmall,
                ),
                const SizedBox(height: 6),
                ...state.peers.map((JamPeerInfo peer) {
                  final isMixer = state.audioRouting.enabled &&
                      state.audioRouting.mixerPeerId == peer.peerId;
                  return Card(
                    key: Key('jc_peer_${peer.peerId}'),
                    child: Padding(
                      padding: const EdgeInsets.all(10),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Row(
                            mainAxisAlignment: MainAxisAlignment.spaceBetween,
                            children: <Widget>[
                              Expanded(
                                child: Text(
                                  '${peer.displayName} (${peer.appType}) · ${peer.rttUs ~/ 1000} ms',
                                  style:
                                      Theme.of(context).textTheme.titleSmall,
                                ),
                              ),
                              if (isMixer) const _Badge('MIXER'),
                            ],
                          ),
                          if (isHost) ...<Widget>[
                            const SizedBox(height: 6),
                            Wrap(
                              spacing: 6,
                              runSpacing: 4,
                              children: <Widget>[
                                if (peer.peerId != 0)
                                  ..._permissionSpecs.map(
                                    ((String label, int bit) spec) {
                                      final enabled =
                                          (peer.permissions & spec.$2) != 0;
                                      return FilterChip(
                                        key: Key(
                                          'jc_perm_${peer.peerId}_${spec.$1}',
                                        ),
                                        label: Text(spec.$1),
                                        selected: enabled,
                                        onSelected: (bool next) =>
                                            widget.controller
                                                .setPeerPermissionFlag(
                                          peer.peerId,
                                          spec.$2,
                                          next,
                                        ),
                                      );
                                    },
                                  ),
                                OutlinedButton(
                                  key: Key('jc_mixer_${peer.peerId}'),
                                  onPressed: () =>
                                      widget.controller.assignMixerRole(
                                    isMixer ? null : peer.peerId,
                                  ),
                                  child: Text(
                                    isMixer ? 'Unassign Mixer' : 'Assign Mixer',
                                  ),
                                ),
                                if (peer.peerId != 0)
                                  TextButton(
                                    key: Key('jc_kick_${peer.peerId}'),
                                    onPressed: () =>
                                        widget.controller.kickPeer(peer.peerId),
                                    child: const Text('Kick'),
                                  ),
                              ],
                            ),
                          ],
                        ],
                      ),
                    ),
                  );
                }),
              ],
            ],
          ),
        );
      },
    );
  }
}

const List<(String, int)> _permissionSpecs = <(String, int)>[
  ('Transport', JamPermissions.canTransport),
  ('Tempo', JamPermissions.canTempo),
  ('CC', JamPermissions.canSendCc),
  ('Notes', JamPermissions.canSendNotes),
  ('Pattern', JamPermissions.canSendPattern),
  ('Audio', JamPermissions.canStreamAudio),
];

class _Badge extends StatelessWidget {
  const _Badge(this.label);

  final String label;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.secondaryContainer,
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(label, style: Theme.of(context).textTheme.labelSmall),
    );
  }
}

class _QrCard extends StatelessWidget {
  const _QrCard({
    required this.label,
    required this.payload,
    required this.matrix,
  });

  final String label;
  final String payload;
  final JamQrMatrix? matrix;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          children: <Widget>[
            Text(label, style: Theme.of(context).textTheme.titleSmall),
            const SizedBox(height: 8),
            JamQrMatrixView(payload: payload, matrix: matrix, size: 180),
            const SizedBox(height: 8),
            OutlinedButton(
              onPressed: () => Clipboard.setData(ClipboardData(text: payload)),
              child: const Text('Copy Text Payload'),
            ),
          ],
        ),
      ),
    );
  }
}

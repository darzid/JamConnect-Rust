import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:jamconnect_android_flutter/jamconnect_android_flutter.dart';

void main() {
  test('dart:ffi loads libjamconnector_bindings_uniffi.so and round-trips QR', () {
    final candidates = <String>[
      '../../target/debug/libjamconnector_bindings_uniffi.so',
      '../../target/release/libjamconnector_bindings_uniffi.so',
    ];
    String? libPath;
    for (final path in candidates) {
      if (File(path).existsSync()) {
        libPath = path;
        break;
      }
    }
    expect(
      libPath,
      isNotNull,
      reason: 'Build host library with `cargo build -p jamconnector-bindings-uniffi --lib` before running FFI test.',
    );

    final ffi = JamConnectNativeFfi.tryOpen(libraryPath: libPath);
    expect(ffi, isNotNull);

    final version = ffi!.getVersion();
    expect(version, matches(RegExp(r'^\d+\.\d+\.\d+')));
    expect(ffi.permissionAll(), JamPermissions.all);
    expect(ffi.permissionDefaultGuest(), JamPermissions.defaultGuest);

    const payload = 'JC1:FLUTTERFFITEST12345';
    final matrix = ffi.encodeQrMatrix(payload);
    expect(matrix, isNotNull);
    expect(matrix!.side, greaterThan(0));
    expect(matrix.modules.length, matrix.side * matrix.side);
    expect(matrix.modules.any((m) => m), isTrue);
    expect(matrix.modules.any((m) => !m), isTrue);

    // Render to RGBA8 with quiet zone and decode back across dart:ffi -> Rust rqrr
    const qz = 4;
    const scale = 4;
    final dim = (matrix.side + qz * 2) * scale;
    final rgba = Uint8List(dim * dim * 4);
    rgba.fillRange(0, rgba.length, 255);
    for (var y = 0; y < matrix.side; y++) {
      for (var x = 0; x < matrix.side; x++) {
        if (matrix.isDark(x, y)) {
          for (var dy = 0; dy < scale; dy++) {
            for (var dx = 0; dx < scale; dx++) {
              final px = (x + qz) * scale + dx;
              final py = (y + qz) * scale + dy;
              final idx = (py * dim + px) * 4;
              rgba[idx] = 0;
              rgba[idx + 1] = 0;
              rgba[idx + 2] = 0;
              rgba[idx + 3] = 255;
            }
          }
        }
      }
    }
    expect(ffi.decodeQrRgba(rgba, dim, dim), payload);
  });
}

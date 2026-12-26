import 'dart:convert';
import 'dart:ffi' as ffi;
import 'dart:io';
import 'dart:typed_data';

import 'models.dart';

typedef _AllocNative = ffi.Pointer<ffi.Uint8> Function(ffi.Size len);
typedef _AllocDart = ffi.Pointer<ffi.Uint8> Function(int len);

typedef _DeallocNative = ffi.Void Function(
  ffi.Pointer<ffi.Uint8> ptr,
  ffi.Size len,
);
typedef _DeallocDart = void Function(ffi.Pointer<ffi.Uint8> ptr, int len);

typedef _VersionLenNative = ffi.Size Function();
typedef _VersionLenDart = int Function();

typedef _VersionCopyNative = ffi.Size Function(
  ffi.Pointer<ffi.Uint8> outBuf,
  ffi.Size cap,
);
typedef _VersionCopyDart = int Function(ffi.Pointer<ffi.Uint8> outBuf, int cap);

typedef _PermNative = ffi.Uint32 Function();
typedef _PermDart = int Function();

typedef _QrMatrixNative = ffi.Int32 Function(
  ffi.Pointer<ffi.Uint8> payloadPtr,
  ffi.Size payloadLen,
  ffi.Pointer<ffi.Uint32> outSide,
  ffi.Pointer<ffi.Uint8> outBuf,
  ffi.Size outCap,
);
typedef _QrMatrixDart = int Function(
  ffi.Pointer<ffi.Uint8> payloadPtr,
  int payloadLen,
  ffi.Pointer<ffi.Uint32> outSide,
  ffi.Pointer<ffi.Uint8> outBuf,
  int outCap,
);

typedef _DecodeQrNative = ffi.Int32 Function(
  ffi.Pointer<ffi.Uint8> rgbaPtr,
  ffi.Size rgbaLen,
  ffi.Uint32 width,
  ffi.Uint32 height,
  ffi.Pointer<ffi.Uint8> outBuf,
  ffi.Size outCap,
);
typedef _DecodeQrDart = int Function(
  ffi.Pointer<ffi.Uint8> rgbaPtr,
  int rgbaLen,
  int width,
  int height,
  ffi.Pointer<ffi.Uint8> outBuf,
  int outCap,
);

/// Zero-dependency `dart:ffi` binding to `libjamconnector_bindings_uniffi.so`.
class JamConnectNativeFfi {
  JamConnectNativeFfi._(ffi.DynamicLibrary lib)
      : _alloc = lib.lookupFunction<_AllocNative, _AllocDart>(
          'jamconnect_ffi_alloc',
        ),
        _dealloc = lib.lookupFunction<_DeallocNative, _DeallocDart>(
          'jamconnect_ffi_dealloc',
        ),
        _versionLen = lib.lookupFunction<_VersionLenNative, _VersionLenDart>(
          'jamconnect_ffi_version_len',
        ),
        _versionCopy = lib.lookupFunction<_VersionCopyNative, _VersionCopyDart>(
          'jamconnect_ffi_version_copy',
        ),
        _permAll = lib.lookupFunction<_PermNative, _PermDart>(
          'jamconnect_ffi_permission_all',
        ),
        _permDefaultGuest = lib.lookupFunction<_PermNative, _PermDart>(
          'jamconnect_ffi_permission_default_guest',
        ),
        _qrMatrix = lib.lookupFunction<_QrMatrixNative, _QrMatrixDart>(
          'jamconnect_ffi_qr_matrix',
        ),
        _decodeQrRgba = lib.lookupFunction<_DecodeQrNative, _DecodeQrDart>(
          'jamconnect_ffi_decode_qr_rgba',
        );

  final _AllocDart _alloc;
  final _DeallocDart _dealloc;
  final _VersionLenDart _versionLen;
  final _VersionCopyDart _versionCopy;
  final _PermDart _permAll;
  final _PermDart _permDefaultGuest;
  final _QrMatrixDart _qrMatrix;
  final _DecodeQrDart _decodeQrRgba;

  /// Attempts to open the shared Rust library, returning `null` if unavailable.
  static JamConnectNativeFfi? tryOpen({String? libraryPath}) {
    try {
      final path = libraryPath ??
          ((Platform.isAndroid || Platform.isLinux)
              ? 'libjamconnector_bindings_uniffi.so'
              : null);
      if (path == null) return null;
      return JamConnectNativeFfi._(ffi.DynamicLibrary.open(path));
    } catch (_) {
      return null;
    }
  }

  /// Returns the embedded `JamConnector` SemVer version string via `dart:ffi`.
  String getVersion() {
    final len = _versionLen();
    if (len <= 0) return 'unknown';
    final buf = _alloc(len);
    if (buf == ffi.nullptr) return 'unknown';
    try {
      final written = _versionCopy(buf, len);
      return utf8.decode(buf.asTypedList(written));
    } finally {
      _dealloc(buf, len);
    }
  }

  int permissionAll() => _permAll();

  int permissionDefaultGuest() => _permDefaultGuest();

  /// Encodes [payload] into a square [JamQrMatrix] using Rust `qrcode` (EC Level L).
  JamQrMatrix? encodeQrMatrix(String payload) {
    final encoded = utf8.encode(payload);
    if (encoded.isEmpty) return null;

    final payloadPtr = _alloc(encoded.length);
    final sidePtr = _alloc(4).cast<ffi.Uint32>();
    if (payloadPtr == ffi.nullptr || sidePtr == ffi.nullptr) {
      if (payloadPtr != ffi.nullptr) _dealloc(payloadPtr, encoded.length);
      if (sidePtr != ffi.nullptr) _dealloc(sidePtr.cast<ffi.Uint8>(), 4);
      return null;
    }
    try {
      payloadPtr.asTypedList(encoded.length).setAll(0, encoded);
      final needed = _qrMatrix(
        payloadPtr,
        encoded.length,
        sidePtr,
        ffi.nullptr,
        0,
      );
      if (needed <= 0) return null;

      final outPtr = _alloc(needed);
      if (outPtr == ffi.nullptr) return null;
      try {
        final written = _qrMatrix(
          payloadPtr,
          encoded.length,
          sidePtr,
          outPtr,
          needed,
        );
        if (written <= 0) return null;
        final side = sidePtr.value;
        final bytes = outPtr.asTypedList(written);
        return JamQrMatrix(
          side: side,
          modules: List<bool>.generate(written, (i) => bytes[i] != 0),
        );
      } finally {
        _dealloc(outPtr, needed);
      }
    } finally {
      _dealloc(payloadPtr, encoded.length);
      _dealloc(sidePtr.cast<ffi.Uint8>(), 4);
    }
  }

  /// Decodes a QR payload directly from an RGBA8 pixel buffer via Rust `rqrr`.
  String? decodeQrRgba(Uint8List rgba, int width, int height) {
    if (rgba.isEmpty || width <= 0 || height <= 0) return null;
    const outCap = 2048;
    final rgbaPtr = _alloc(rgba.length);
    final outPtr = _alloc(outCap);
    if (rgbaPtr == ffi.nullptr || outPtr == ffi.nullptr) {
      if (rgbaPtr != ffi.nullptr) _dealloc(rgbaPtr, rgba.length);
      if (outPtr != ffi.nullptr) _dealloc(outPtr, outCap);
      return null;
    }
    try {
      rgbaPtr.asTypedList(rgba.length).setAll(0, rgba);
      final len = _decodeQrRgba(
        rgbaPtr,
        rgba.length,
        width,
        height,
        outPtr,
        outCap,
      );
      if (len <= 0) return null;
      return utf8.decode(outPtr.asTypedList(len));
    } finally {
      _dealloc(rgbaPtr, rgba.length);
      _dealloc(outPtr, outCap);
    }
  }
}

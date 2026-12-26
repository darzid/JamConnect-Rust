//! Minimal `extern "C"` symbols enabling zero-dependency `dart:ffi` access from
//! `clients/android-flutter/` over the same `libjamconnector_bindings_uniffi.so`.

use jamconnector_core::{Permissions, connector_version};
use qrcode::{Color, EcLevel, QrCode};
use std::alloc::{Layout, alloc, dealloc};
use std::ptr;
use std::slice;

/// Allocate a byte buffer on the Rust heap for caller-managed `dart:ffi` calls.
///
/// Must be freed with [`jamconnect_ffi_dealloc`] using the exact same `len`.
#[unsafe(no_mangle)]
pub extern "C" fn jamconnect_ffi_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return ptr::null_mut();
    }
    let Ok(layout) = Layout::array::<u8>(len) else {
        return ptr::null_mut();
    };
    // SAFETY: `layout` has non-zero size validated via `Layout::array`.
    unsafe { alloc(layout) }
}

/// Free a byte buffer previously allocated with [`jamconnect_ffi_alloc`].
///
/// # Safety
/// `ptr` must be null or have been returned by `jamconnect_ffi_alloc(len)` and not yet freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jamconnect_ffi_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::array::<u8>(len) {
        // SAFETY: Caller guarantees `ptr` came from `jamconnect_ffi_alloc(len)`.
        unsafe { dealloc(ptr, layout) };
    }
}

/// Length in bytes of the UTF-8 `JamConnector` build version string.
#[unsafe(no_mangle)]
pub extern "C" fn jamconnect_ffi_version_len() -> usize {
    connector_version().len()
}

/// Copy the UTF-8 `JamConnector` version bytes into `out_buf` (zero heap allocation).
///
/// Returns the number of bytes written.
///
/// # Safety
/// When `out_buf` is non-null, it must be valid for writes of `cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jamconnect_ffi_version_copy(out_buf: *mut u8, cap: usize) -> usize {
    if out_buf.is_null() || cap == 0 {
        return 0;
    }
    let bytes = connector_version().as_bytes();
    let count = bytes.len().min(cap);
    // SAFETY: Caller guarantees `out_buf` is valid for `cap >= count` bytes and non-overlapping.
    unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf, count) };
    count
}

/// Return `Permissions::ALL` bitmask value.
#[unsafe(no_mangle)]
pub extern "C" fn jamconnect_ffi_permission_all() -> u32 {
    Permissions::ALL.bits()
}

/// Return `Permissions::DEFAULT_GUEST` bitmask value.
#[unsafe(no_mangle)]
pub extern "C" fn jamconnect_ffi_permission_default_guest() -> u32 {
    Permissions::DEFAULT_GUEST.bits()
}

/// Encode a UTF-8 QR payload into a flat module matrix (`1` = dark, `0` = light) using EC Level L.
///
/// - Pass `out_buf = null` to query the required byte length (`side * side`) and write `side`.
/// - Returns required/written byte count (`> 0`), `-2` if `out_cap < side * side`, or `-1` on error.
///
/// # Safety
/// - `payload_ptr` must be valid for reads of `payload_len` bytes.
/// - `out_side` must be non-null and aligned for writes of one `u32`.
/// - If `out_buf` is non-null, it must be valid for writes of `out_cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jamconnect_ffi_qr_matrix(
    payload_ptr: *const u8,
    payload_len: usize,
    out_side: *mut u32,
    out_buf: *mut u8,
    out_cap: usize,
) -> i32 {
    if payload_ptr.is_null() || payload_len == 0 || out_side.is_null() {
        return -1;
    }
    // SAFETY: Caller guarantees `payload_ptr` is valid for `payload_len` bytes.
    let payload = unsafe { slice::from_raw_parts(payload_ptr, payload_len) };
    let Ok(code) = QrCode::with_error_correction_level(payload, EcLevel::L) else {
        return -1;
    };
    let side = code.width();
    let Some(total) = side.checked_mul(side) else {
        return -1;
    };
    let Ok(side_u32) = u32::try_from(side) else {
        return -1;
    };
    let Ok(total_i32) = i32::try_from(total) else {
        return -1;
    };
    // SAFETY: Caller guarantees `out_side` is valid and aligned for writing a `u32`.
    unsafe { out_side.write(side_u32) };

    if out_buf.is_null() {
        return total_i32;
    }
    if out_cap < total {
        return -2;
    }
    // SAFETY: Caller guarantees `out_buf` is valid for writes of `out_cap >= total` bytes.
    let dest = unsafe { slice::from_raw_parts_mut(out_buf, total) };
    for y in 0..side {
        let row_offset = y * side;
        for x in 0..side {
            dest[row_offset + x] = u8::from(code[(x, y)] == Color::Dark);
        }
    }
    total_i32
}

/// Decode a QR code directly from an RGBA8 pixel buffer into `out_buf` as UTF-8 bytes.
///
/// Returns:
/// - `> 0`: number of UTF-8 bytes written to `out_buf`.
/// - `0`: no QR code detected in the frame.
/// - `-1`: invalid pointer/dimensions or `out_cap` smaller than the decoded UTF-8 length.
///
/// # Safety
/// - `rgba_ptr` must be valid for reads of `rgba_len` bytes.
/// - `out_buf` must be valid for writes of `out_cap` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jamconnect_ffi_decode_qr_rgba(
    rgba_ptr: *const u8,
    rgba_len: usize,
    width: u32,
    height: u32,
    out_buf: *mut u8,
    out_cap: usize,
) -> i32 {
    if rgba_ptr.is_null() || rgba_len == 0 || out_buf.is_null() {
        return -1;
    }
    // SAFETY: Caller guarantees `rgba_ptr` is valid for reads of `rgba_len` bytes.
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, rgba_len) };
    let Some(decoded) = crate::decode_qr_rgba(rgba.to_vec(), width, height) else {
        return 0;
    };
    let bytes = decoded.as_bytes();
    if bytes.len() > out_cap {
        return -1;
    }
    let Ok(len_i32) = i32::try_from(bytes.len()) else {
        return -1;
    };
    // SAFETY: Caller guarantees `out_buf` is valid for writes of `out_cap >= bytes.len()` bytes.
    unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf, bytes.len()) };
    len_i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ffi_alloc_version_and_permissions_work() {
        let len = jamconnect_ffi_version_len();
        assert!(len > 0);
        let buf = jamconnect_ffi_alloc(len);
        assert!(!buf.is_null());
        // SAFETY: `buf` was allocated with `len` bytes by `jamconnect_ffi_alloc`.
        let written = unsafe { jamconnect_ffi_version_copy(buf, len) };
        assert_eq!(written, len);
        // SAFETY: `buf` holds `written` initialized UTF-8 bytes.
        let version = unsafe { std::str::from_utf8(slice::from_raw_parts(buf, written)).unwrap() };
        assert_eq!(version, connector_version());
        // SAFETY: `buf` was allocated by `jamconnect_ffi_alloc(len)`.
        unsafe { jamconnect_ffi_dealloc(buf, len) };

        assert_eq!(jamconnect_ffi_permission_all(), Permissions::ALL.bits());
        assert_eq!(
            jamconnect_ffi_permission_default_guest(),
            Permissions::DEFAULT_GUEST.bits()
        );
    }

    #[test]
    fn ffi_qr_matrix_and_decode_rgba_round_trip() {
        let payload = b"JC1:FLUTTERFFITEST12345";
        let mut side: u32 = 0;

        // Query required size first
        // SAFETY: `payload` is valid, `side` is valid, `out_buf` is null query mode.
        let needed = unsafe {
            jamconnect_ffi_qr_matrix(
                payload.as_ptr(),
                payload.len(),
                &mut side,
                ptr::null_mut(),
                0,
            )
        };
        assert!(needed > 0);
        assert_eq!(needed as usize, (side as usize) * (side as usize));

        // Insufficient buffer returns -2
        let mut tiny = [0u8; 4];
        // SAFETY: `tiny` has capacity 4.
        assert_eq!(
            unsafe {
                jamconnect_ffi_qr_matrix(
                    payload.as_ptr(),
                    payload.len(),
                    &mut side,
                    tiny.as_mut_ptr(),
                    tiny.len(),
                )
            },
            -2
        );

        // Full matrix fill
        let mut modules = vec![0u8; needed as usize];
        // SAFETY: `modules` has capacity `needed`.
        let written = unsafe {
            jamconnect_ffi_qr_matrix(
                payload.as_ptr(),
                payload.len(),
                &mut side,
                modules.as_mut_ptr(),
                modules.len(),
            )
        };
        assert_eq!(written, needed);

        // Render modules to RGBA8 with quiet zone and decode back over FFI
        let qz = 4usize;
        let scale = 4usize;
        let s = side as usize;
        let dim = (s + qz * 2) * scale;
        let mut rgba = vec![255u8; dim * dim * 4];
        for y in 0..s {
            for x in 0..s {
                if modules[y * s + x] == 1 {
                    for dy in 0..scale {
                        for dx in 0..scale {
                            let px = (x + qz) * scale + dx;
                            let py = (y + qz) * scale + dy;
                            let idx = (py * dim + px) * 4;
                            rgba[idx] = 0;
                            rgba[idx + 1] = 0;
                            rgba[idx + 2] = 0;
                            rgba[idx + 3] = 255;
                        }
                    }
                }
            }
        }

        let mut out = vec![0u8; 128];
        // SAFETY: `rgba` and `out` are valid buffers of their declared lengths.
        let decoded_len = unsafe {
            jamconnect_ffi_decode_qr_rgba(
                rgba.as_ptr(),
                rgba.len(),
                dim as u32,
                dim as u32,
                out.as_mut_ptr(),
                out.len(),
            )
        };
        assert_eq!(decoded_len as usize, payload.len());
        assert_eq!(&out[..decoded_len as usize], payload);
    }
}

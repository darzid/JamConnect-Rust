import type { QrFrameDecoder, RgbaQrDecoder } from './types.ts';

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

export interface Canvas2DContextLike {
  drawImage(image: HTMLVideoElement, dx: number, dy: number, dWidth: number, dHeight: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): {
    data: Uint8ClampedArray | Uint8Array;
    width: number;
    height: number;
  };
}

export interface CanvasLike {
  width: number;
  height: number;
  getContext(
    contextId: '2d',
    options?: { willReadFrequently?: boolean },
  ): Canvas2DContextLike | null;
}

export interface CanvasQrDecoderOptions {
  /** Maximum width or height (in pixels) for downscaling camera frames before decoding. */
  maxDimension?: number;
  /** Optional canvas factory override (defaults to `document.createElement('canvas')`). */
  createCanvas?: () => CanvasLike | null;
}

export interface BrowserQrScannerOptions {
  /** Optional explicit fallback decoder when `BarcodeDetector` is unavailable. */
  fallbackDecoder?: QrFrameDecoder | null;
  /** Optional async resolver returning a fallback `QrFrameDecoder` if none is registered yet. */
  fallbackLoader?: (() => Promise<QrFrameDecoder | null>) | null;
  /** Minimum interval (ms) between fallback frame decode attempts (default: 100 ms). */
  frameIntervalMs?: number;
}

const DEFAULT_MAX_CANVAS_DIMENSION = 640;
const DEFAULT_FALLBACK_INTERVAL_MS = 100;

let registeredBuiltinDecoder: QrFrameDecoder | null = null;
let registeredBuiltinLoader: (() => Promise<QrFrameDecoder | null>) | null = null;

/**
 * Register the default built-in fallback `QrFrameDecoder` (wired automatically by `initJamConnector()`
 * using the compiled Rust/WASM `decodeQrRgba` function).
 */
export function registerBuiltinQrDecoder(decoder: QrFrameDecoder | null): void {
  registeredBuiltinDecoder = decoder;
}

/**
 * Return the currently registered built-in fallback `QrFrameDecoder`, if any.
 */
export function getBuiltinQrDecoder(): QrFrameDecoder | null {
  return registeredBuiltinDecoder;
}

/**
 * Register a lazy fallback decoder loader invoked if `BrowserQrScanner` starts without
 * `BarcodeDetector` before `initJamConnector()` has been called.
 */
export function registerBuiltinQrDecoderLoader(
  loader: (() => Promise<QrFrameDecoder | null>) | null,
): void {
  registeredBuiltinLoader = loader;
}

/**
 * Build a `QrFrameDecoder` that captures frames from an `HTMLVideoElement` onto a reused
 * offscreen `<canvas>` (scaled down to `maxDimension` for fast decoding) and feeds RGBA8
 * pixels into `decodeRgba` (such as the Rust/WASM `decodeQrRgba` binding powered by `rqrr`).
 */
export function createCanvasQrFrameDecoder(
  decodeRgba: RgbaQrDecoder,
  options: CanvasQrDecoderOptions = {},
): QrFrameDecoder {
  const maxDim = Math.max(64, Math.round(options.maxDimension ?? DEFAULT_MAX_CANVAS_DIMENSION));
  const createCanvas =
    options.createCanvas ??
    (() => {
      if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        return document.createElement('canvas') as unknown as CanvasLike;
      }
      return null;
    });

  let canvas: CanvasLike | null = null;
  let ctx: Canvas2DContextLike | null = null;

  return (video: HTMLVideoElement): string | null => {
    const rawW = Number(video.videoWidth ?? 0);
    const rawH = Number(video.videoHeight ?? 0);
    if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) {
      return null;
    }

    if (!canvas) {
      canvas = createCanvas();
      ctx = canvas ? canvas.getContext('2d', { willReadFrequently: true }) : null;
    }
    if (!canvas || !ctx) {
      return null;
    }

    const scale = Math.min(1, maxDim / Math.max(rawW, rawH));
    const width = Math.max(1, Math.round(rawW * scale));
    const height = Math.max(1, Math.round(rawH * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    ctx.drawImage(video, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    const rgba =
      imageData.data instanceof Uint8Array
        ? imageData.data
        : new Uint8Array(
            imageData.data.buffer,
            imageData.data.byteOffset,
            imageData.data.byteLength,
          );

    const decoded = decodeRgba(rgba, width, height);
    return typeof decoded === 'string' && decoded.length > 0 ? decoded : null;
  };
}

/**
 * Lightweight browser webcam QR scanner using `getUserMedia` + native `BarcodeDetector`,
 * with an automatic built-in Rust/WASM (`rqrr`) fallback decoder for Firefox and Safari.
 */
export class BrowserQrScanner {
  private stream: MediaStream | null = null;
  private rafId: number | null = null;
  private running = false;
  private customDecoder: QrFrameDecoder | null;
  private fallbackDecoder: QrFrameDecoder | null;
  private fallbackLoader: (() => Promise<QrFrameDecoder | null>) | null;
  private frameIntervalMs: number;

  constructor(
    customDecoder: QrFrameDecoder | null = null,
    options: BrowserQrScannerOptions = {},
  ) {
    this.customDecoder = customDecoder;
    this.fallbackDecoder = options.fallbackDecoder ?? null;
    this.fallbackLoader = options.fallbackLoader ?? null;
    this.frameIntervalMs = Math.max(0, options.frameIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS);
  }

  get isRunning(): boolean {
    return this.running;
  }

  private async resolveFallbackDecoder(): Promise<QrFrameDecoder | null> {
    if (this.customDecoder) {
      return this.customDecoder;
    }
    if (this.fallbackDecoder) {
      return this.fallbackDecoder;
    }
    if (registeredBuiltinDecoder) {
      return registeredBuiltinDecoder;
    }
    const loader = this.fallbackLoader ?? registeredBuiltinLoader;
    if (loader) {
      try {
        const loaded = await loader();
        if (loaded) {
          this.fallbackDecoder = loaded;
          return loaded;
        }
      } catch {
        // Fall through to unavailable error below.
      }
    }
    return null;
  }

  async start(
    videoElement: HTMLVideoElement,
    onDecoded: (payload: string) => void,
    onError?: (message: string) => void,
  ): Promise<void> {
    this.stop(videoElement);

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      onError?.('Camera unavailable in this browser. Paste the invite/answer text instead.');
      return;
    }

    const detectorCtor = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    let detector: BarcodeDetectorLike | null = null;
    if (detectorCtor) {
      try {
        detector = new detectorCtor({ formats: ['qr_code'] });
      } catch {
        detector = null;
      }
    }

    const fallback = detector ? null : await this.resolveFallbackDecoder();
    if (!detector && !fallback) {
      onError?.('QR decoding is unavailable in this browser. Paste the text payload instead.');
      return;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      videoElement.srcObject = this.stream;
      videoElement.playsInline = true;
      await videoElement.play();
      this.running = true;

      let lastFallbackDecodeAt = -Infinity;

      const scanFrame = async () => {
        if (!this.running) {
          return;
        }
        try {
          let decoded: string | null = null;
          if (videoElement.readyState >= 2) {
            if (detector) {
              const codes = await detector.detect(videoElement);
              decoded = codes.find((c) => c.rawValue)?.rawValue ?? null;
            } else if (fallback) {
              const now =
                typeof performance !== 'undefined' && typeof performance.now === 'function'
                  ? performance.now()
                  : Date.now();
              if (now - lastFallbackDecodeAt >= this.frameIntervalMs) {
                lastFallbackDecodeAt = now;
                decoded = await fallback(videoElement);
              }
            }
          }
          if (decoded && this.running) {
            this.stop(videoElement);
            onDecoded(decoded);
            return;
          }
        } catch {
          // Ignore transient per-frame decode errors.
        }
        if (this.running && typeof requestAnimationFrame === 'function') {
          this.rafId = requestAnimationFrame(() => {
            void scanFrame();
          });
        }
      };

      void scanFrame();
    } catch {
      this.stop(videoElement);
      onError?.('Camera permission denied or unavailable. Paste the invite/answer text instead.');
    }
  }

  stop(videoElement?: HTMLVideoElement | null): void {
    this.running = false;
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (videoElement) {
      if (typeof videoElement.pause === 'function') {
        videoElement.pause();
      }
      videoElement.srcObject = null;
    }
  }
}

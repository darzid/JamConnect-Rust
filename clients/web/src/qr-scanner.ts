import type { QrFrameDecoder } from './types.ts';

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

/**
 * Lightweight browser webcam QR scanner using `getUserMedia` + native `BarcodeDetector`
 * with an optional pluggable decoder fallback for browsers without `BarcodeDetector`.
 */
export class BrowserQrScanner {
  private stream: MediaStream | null = null;
  private rafId: number | null = null;
  private running = false;
  private customDecoder: QrFrameDecoder | null;

  constructor(customDecoder: QrFrameDecoder | null = null) {
    this.customDecoder = customDecoder;
  }

  get isRunning(): boolean {
    return this.running;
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
    const detector = detectorCtor ? new detectorCtor({ formats: ['qr_code'] }) : null;
    if (!detector && !this.customDecoder) {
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
            } else if (this.customDecoder) {
              decoded = await this.customDecoder(videoElement);
            }
          }
          if (decoded) {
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
      videoElement.srcObject = null;
    }
  }
}

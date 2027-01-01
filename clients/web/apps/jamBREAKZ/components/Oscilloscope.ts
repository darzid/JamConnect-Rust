/**
 * Zero-Reflow, Auto-Idling, HiDPI Master Oscilloscope (OLED Styled)
 */

export interface OscilloscopeOptions {
  canvasId: string;
  getWaveform: () => ToneAnalyserLike | null;
  isPlaying: () => boolean;
  isAudioReady: () => boolean;
}

export const OSCILLOSCOPE_MAX_FPS = 30;
const OSCILLOSCOPE_FRAME_INTERVAL_MS = 1000 / OSCILLOSCOPE_MAX_FPS;
const OSCILLOSCOPE_SILENT_IDLE_FRAMES = 12; // ~0.4s at 30fps

export class Oscilloscope {
  private readonly canvasId: string;
  private readonly getWaveform: () => ToneAnalyserLike | null;
  private readonly isPlaying: () => boolean;
  private readonly isAudioReady: () => boolean;

  private observerReady = false;
  private rafId = 0;
  private lastDrawTs = 0;
  private silentFrames = 0;
  private width = 180;
  private height = 44;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private readonly _onVisibilityChange: () => void;

  constructor(options: OscilloscopeOptions) {
    this.canvasId = options.canvasId;
    this.getWaveform = options.getWaveform;
    this.isPlaying = options.isPlaying;
    this.isAudioReady = options.isAudioReady;

    this._renderFrame = this._renderFrame.bind(this);
    this._onVisibilityChange = () => {
      if (!document.hidden && this.isPlaying()) {
        this.wake();
      }
    };
  }

  init(): void {
    if (this.observerReady) return;
    this.observerReady = true;
    const el = document.getElementById(this.canvasId);
    this.canvas = el instanceof HTMLCanvasElement ? el : null;
    this.syncDimensions();

    if (typeof ResizeObserver !== 'undefined' && this.canvas) {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncDimensions();
        if (!this.rafId) this.drawFlatline();
      });
      this.resizeObserver.observe(this.canvas);
    }

    document.addEventListener('visibilitychange', this._onVisibilityChange);

    this.drawFlatline();
  }

  dispose(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }
    this.observerReady = false;
  }

  syncDimensions(): void {
    if (!this.canvas) {
      const el = document.getElementById(this.canvasId);
      this.canvas = el instanceof HTMLCanvasElement ? el : null;
    }
    if (!this.canvas) return;
    if (!this.ctx) this.ctx = this.canvas.getContext('2d');
    if (!this.ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = this.canvas.getBoundingClientRect();
    this.width = Math.max(100, Math.floor(rect.width || 180));
    this.height = Math.max(32, Math.floor(rect.height || 44));
    const targetW = Math.floor(this.width * dpr);
    const targetH = Math.floor(this.height * dpr);

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  private _drawBackground(w: number, h: number): void {
    if (!this.ctx) return;
    this.ctx.fillStyle = '#151B24';
    this.ctx.fillRect(0, 0, w, h);
    this.ctx.fillStyle = '#242E3D';
    this.ctx.fillRect(0, Math.floor(h / 2), w, 1);
  }

  drawFlatline(): void {
    if (!this.ctx) return;
    this._drawBackground(this.width, this.height);
  }

  private _renderFrame(ts: number): void {
    this.rafId = 0;
    const waveform = this.getWaveform();
    if (document.hidden || !this.ctx || !waveform) return;

    if (this.lastDrawTs > 0 && ts - this.lastDrawTs < OSCILLOSCOPE_FRAME_INTERVAL_MS) {
      this.rafId = requestAnimationFrame(this._renderFrame);
      return;
    }
    this.lastDrawTs = ts;

    const values = waveform.getValue();
    const w = this.width;
    const h = this.height;

    this._drawBackground(w, h);

    this.ctx.strokeStyle = '#FBBF24';
    this.ctx.lineWidth = 1.75;
    this.ctx.beginPath();

    let peak = 0;
    const denom = Math.max(1, values.length - 1);
    const invLen = 1 / denom;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      const av = v < 0 ? -v : v;
      if (av > peak) peak = av;
      const x = i * invLen * w;
      const y = (0.5 - v * 0.46) * h;
      if (i === 0) this.ctx.moveTo(x, y);
      else this.ctx.lineTo(x, y);
    }
    this.ctx.stroke();

    if (!this.isPlaying() && peak < 0.0012) {
      this.silentFrames++;
      if (this.silentFrames > OSCILLOSCOPE_SILENT_IDLE_FRAMES) {
        this.drawFlatline();
        return;
      }
    } else {
      this.silentFrames = 0;
    }

    this.rafId = requestAnimationFrame(this._renderFrame);
  }

  wake(): void {
    if (!this.isAudioReady() || (typeof document !== 'undefined' && document.hidden)) return;
    this.silentFrames = 0;
    if (!this.rafId) {
      this.lastDrawTs = 0;
      this.rafId = requestAnimationFrame(this._renderFrame);
    }
  }
}

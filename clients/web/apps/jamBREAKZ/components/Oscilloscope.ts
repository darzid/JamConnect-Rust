/**
 * Zero-Reflow, Auto-Idling, HiDPI Master Oscilloscope (OLED Styled)
 */

export interface OscilloscopeOptions {
  canvasId: string;
  getWaveform: () => ToneAnalyserLike | null;
  isPlaying: () => boolean;
  isAudioReady: () => boolean;
}

export class Oscilloscope {
  private readonly canvasId: string;
  private readonly getWaveform: () => ToneAnalyserLike | null;
  private readonly isPlaying: () => boolean;
  private readonly isAudioReady: () => boolean;

  private observerReady = false;
  private rafId = 0;
  private silentFrames = 0;
  private width = 180;
  private height = 44;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;

  constructor(options: OscilloscopeOptions) {
    this.canvasId = options.canvasId;
    this.getWaveform = options.getWaveform;
    this.isPlaying = options.isPlaying;
    this.isAudioReady = options.isAudioReady;

    this._renderFrame = this._renderFrame.bind(this);
  }

  init(): void {
    if (this.observerReady) return;
    this.observerReady = true;
    const el = document.getElementById(this.canvasId);
    this.canvas = el instanceof HTMLCanvasElement ? el : null;
    this.syncDimensions();

    if (typeof ResizeObserver !== 'undefined' && this.canvas) {
      const ro = new ResizeObserver(() => {
        this.syncDimensions();
        if (!this.rafId) this.drawFlatline();
      });
      ro.observe(this.canvas);
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.isPlaying()) {
        this.wake();
      }
    });

    this.drawFlatline();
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

  drawFlatline(): void {
    if (!this.ctx) return;
    this.ctx.fillStyle = '#151B24';
    this.ctx.fillRect(0, 0, this.width, this.height);
    this.ctx.strokeStyle = '#283242';
    this.ctx.lineWidth = 1;
    this.ctx.setLineDash([3, 3]);
    this.ctx.beginPath();
    this.ctx.moveTo(0, this.height / 2);
    this.ctx.lineTo(this.width, this.height / 2);
    this.ctx.stroke();
    this.ctx.setLineDash([]);
  }

  private _renderFrame(): void {
    this.rafId = 0;
    const waveform = this.getWaveform();
    if (document.hidden || !this.ctx || !waveform) return;

    const values = waveform.getValue();
    const w = this.width;
    const h = this.height;

    this.ctx.fillStyle = '#151B24';
    this.ctx.fillRect(0, 0, w, h);

    this.ctx.strokeStyle = '#283242';
    this.ctx.lineWidth = 1;
    this.ctx.setLineDash([3, 3]);
    this.ctx.beginPath();
    this.ctx.moveTo(0, h / 2);
    this.ctx.lineTo(w, h / 2);
    this.ctx.stroke();
    this.ctx.setLineDash([]);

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
      if (this.silentFrames > 24) {
        this.drawFlatline();
        return;
      }
    } else {
      this.silentFrames = 0;
    }

    this.rafId = requestAnimationFrame(this._renderFrame);
  }

  wake(): void {
    if (!this.isAudioReady() || document.hidden) return;
    this.silentFrames = 0;
    if (!this.rafId) {
      this.rafId = requestAnimationFrame(this._renderFrame);
    }
  }
}

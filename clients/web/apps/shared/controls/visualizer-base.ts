export interface VisualizerBaseOptions {
  bgColor?: string;
  targetFps?: number;
}

export interface ConnectableAudioSource {
  connect(destination: unknown): unknown;
  reduction?: number | number[];
}

const DEFAULT_TARGET_FPS = 30;

export class VisualizerBase {
  protected _rafId: number | null = null;
  input: ConnectableAudioSource;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  protected _bgColor: string;

  private _frameIntervalMs: number;
  private _lastDrawMs = 0;
  private _resizeObserver: ResizeObserver | null = null;
  private _observedWidth: number | null = null;
  private _observedHeight: number | null = null;
  private _sizeDirty = true;
  private _boundLoop: (timestamp: number) => void;

  constructor(
    input: ConnectableAudioSource,
    canvasElementId: string,
    options: VisualizerBaseOptions = {},
  ) {
    this.input = input;
    const canvas = document.getElementById(canvasElementId) as HTMLCanvasElement | null;
    if (!canvas) {
      throw new Error(`No canvas element found with id "${canvasElementId}"`);
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error(`Could not obtain 2D context for canvas "${canvasElementId}"`);
    }
    this.canvas = canvas;
    this.ctx = ctx;
    this._bgColor = options.bgColor || '#091209';
    const fps = options.targetFps ?? DEFAULT_TARGET_FPS;
    this._frameIntervalMs = fps > 0 ? 1000 / fps : 0;

    this._boundLoop = (timestamp: number) => {
      if (this._rafId === null) return;
      this._rafId = requestAnimationFrame(this._boundLoop);
      if (this._frameIntervalMs > 0 && timestamp - this._lastDrawMs < this._frameIntervalMs) {
        return;
      }
      this._lastDrawMs = timestamp;
      this._renderFrame();
    };

    if (typeof ResizeObserver !== 'undefined') {
      try {
        this._resizeObserver = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (!entry) return;
          this._observedWidth = entry.contentRect.width;
          this._observedHeight = entry.contentRect.height;
          this._sizeDirty = true;
        });
        this._resizeObserver.observe(this.canvas);
      } catch {
        this._resizeObserver = null;
      }
    }

    this.syncCanvasSize();
  }

  /**
   * Forces a fresh layout measurement on the next frame (e.g., when a hidden tab becomes visible).
   */
  invalidateSize(): void {
    this._observedWidth = null;
    this._observedHeight = null;
    this._sizeDirty = true;
  }

  syncCanvasSize(): boolean {
    if (this._resizeObserver && !this._sizeDirty && this._observedWidth !== null && this._observedHeight !== null) {
      return this._observedWidth > 0 && this._observedHeight > 0;
    }

    let width: number;
    let height: number;
    if (this._resizeObserver && this._observedWidth !== null && this._observedHeight !== null) {
      width = this._observedWidth;
      height = this._observedHeight;
    } else {
      const rect: DOMRect = this.canvas.getBoundingClientRect();
      width = rect.width || this.canvas.clientWidth;
      height = rect.height || this.canvas.clientHeight;
      if (this._resizeObserver) {
        this._observedWidth = width;
        this._observedHeight = height;
      }
    }

    this._sizeDirty = false;
    if (width <= 0 || height <= 0) {
      return false;
    }
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const targetWidth = Math.max(1, Math.round(width * dpr));
    const targetHeight = Math.max(1, Math.round(height * dpr));
    if (this.canvas.width !== targetWidth) {
      this.canvas.width = targetWidth;
    }
    if (this.canvas.height !== targetHeight) {
      this.canvas.height = targetHeight;
    }
    return true;
  }

  start(): void {
    if (this._rafId !== null) return;
    this._lastDrawMs = 0;
    this._renderFrame();
    this._rafId = requestAnimationFrame(this._boundLoop);
  }

  stop(): void {
    if (this._rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._rafId);
      }
      this._rafId = null;
    }
  }

  dispose(): void {
    this.stop();
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
  }

  private _renderFrame(): void {
    if (this.syncCanvasSize() && this.shouldDraw()) {
      this.clearCanvas();
      this.draw();
    }
  }

  drawVisualizer(): void {
    this._renderFrame();
    this._rafId = requestAnimationFrame(this._boundLoop);
  }

  /** Subclasses can return `false` to skip redundant canvas clears/redraws when idle. */
  shouldDraw(): boolean {
    return true;
  }

  draw(): void {}

  clearCanvas(): void {
    this.ctx.fillStyle = this._bgColor;
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }
}

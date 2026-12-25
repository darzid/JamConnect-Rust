export interface VisualizerBaseOptions {
  bgColor?: string;
}

export interface ConnectableAudioSource {
  connect(destination: unknown): unknown;
  reduction?: number | number[];
}

export class VisualizerBase {
  protected _rafId: number | null = null;
  input: ConnectableAudioSource;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  protected _bgColor: string;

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
    this.syncCanvasSize();
  }

  syncCanvasSize(): boolean {
    const rect: DOMRect = this.canvas.getBoundingClientRect();
    const width = rect.width || this.canvas.clientWidth;
    const height = rect.height || this.canvas.clientHeight;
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
    this.drawVisualizer();
  }

  stop(): void {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  drawVisualizer(): void {
    if (this.syncCanvasSize()) {
      this.clearCanvas();
      this.draw();
    }
    this._rafId = requestAnimationFrame(() => this.drawVisualizer());
  }

  draw(): void {}

  clearCanvas(): void {
    this.ctx.fillStyle = this._bgColor;
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }
}

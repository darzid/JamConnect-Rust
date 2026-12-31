import {
  VisualizerBase,
  type ConnectableAudioSource,
  type VisualizerBaseOptions,
} from './visualizer-base.ts';

export const Direction = {
  Horizontal: 'Horizontal',
  Vertical: 'Vertical',
} as const;

export type LevelMeterDirection = (typeof Direction)[keyof typeof Direction];

export interface LevelMeterOptions extends VisualizerBaseOptions {
  direction?: LevelMeterDirection;
}

export class LevelMeter extends VisualizerBase {
  TOTAL_BLOCKS: number;
  MIN_DB: number;
  MAX_DB: number;
  GAP: number;
  meter: ToneMeterLike;
  private _direction: LevelMeterDirection;
  private _pendingActiveBlocks = 0;
  private _lastDrawnActiveBlocks = -1;
  private _lastSizeKey = '';

  constructor(
    input: ConnectableAudioSource,
    canvasElementId: string,
    options: LevelMeterOptions = {},
  ) {
    super(input, canvasElementId, options);

    this.TOTAL_BLOCKS = 24;
    this.MIN_DB = -48;
    this.MAX_DB = 6;
    this.GAP = 2;

    this.meter = new Tone.Meter({ smoothing: 0.8 });
    this.input.connect(this.meter);

    this._direction = options.direction || Direction.Horizontal;
  }

  private _sampleActiveBlocks(): number {
    const rawValue = this.meter.getValue();
    const value = Array.isArray(rawValue) ? Math.max(...rawValue) : rawValue;
    if (!Number.isFinite(value) || value < this.MIN_DB) return 0;
    const span = this.MAX_DB - this.MIN_DB;
    if (span <= 0) return this.TOTAL_BLOCKS;
    const ratio = (value - this.MIN_DB) / span;
    return Math.min(this.TOTAL_BLOCKS, Math.max(0, Math.floor(ratio * (this.TOTAL_BLOCKS - 1)) + 1));
  }

  override shouldDraw(): boolean {
    const activeBlocks = this._sampleActiveBlocks();
    this._pendingActiveBlocks = activeBlocks;
    const sizeKey = `${this.canvas.width}x${this.canvas.height}`;
    if (activeBlocks === this._lastDrawnActiveBlocks && sizeKey === this._lastSizeKey) {
      return false;
    }
    this._lastDrawnActiveBlocks = activeBlocks;
    this._lastSizeKey = sizeKey;
    return true;
  }

  override draw(): void {
    const activeBlocks = this._pendingActiveBlocks;

    const blockWidth =
      this._direction === Direction.Horizontal
        ? (this.canvas.width - (this.TOTAL_BLOCKS - 1) * this.GAP) / this.TOTAL_BLOCKS
        : this.canvas.width;

    const blockHeight =
      this._direction === Direction.Horizontal
        ? this.canvas.height
        : (this.canvas.height - (this.TOTAL_BLOCKS - 1) * this.GAP) / this.TOTAL_BLOCKS;

    for (let i = 0; i < this.TOTAL_BLOCKS; i++) {
      const blockDb = this.MIN_DB + (i / (this.TOTAL_BLOCKS - 1)) * (this.MAX_DB - this.MIN_DB);
      const isActive = i < activeBlocks;

      this.setFillStyle(blockDb, isActive);

      if (this._direction === Direction.Horizontal) {
        const x = i * (blockWidth + this.GAP);
        this.ctx.fillRect(x, 0, blockWidth, blockHeight);
      } else {
        const y = i * (blockHeight + this.GAP);
        this.ctx.fillRect(0, this.canvas.height - y, blockWidth, blockHeight);
      }
    }
  }

  setFillStyle(blockDb: number, blockIsActive: boolean): void {
    let onColor: string;
    let offColor: string;
    if (blockDb > 0) {
      onColor = '#ef4444';
      offColor = '#3b1111';
    } else if (blockDb >= -9) {
      onColor = '#eab308';
      offColor = '#3d320b';
    } else {
      onColor = '#22c55e';
      offColor = '#0f2e1b';
    }

    this.ctx.fillStyle = blockIsActive ? onColor : offColor;
  }
}

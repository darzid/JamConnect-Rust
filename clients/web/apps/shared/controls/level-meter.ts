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

  override draw(): void {
    const rawValue = this.meter.getValue();
    const value = Array.isArray(rawValue) ? Math.max(...rawValue) : rawValue;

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
      const isActive = value >= blockDb;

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

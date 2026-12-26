import {
  VisualizerBase,
  type ConnectableAudioSource,
  type VisualizerBaseOptions,
} from './visualizer-base.ts';

export const Direction = {
  Horizontal: 'Horizontal',
  Vertical: 'Vertical',
} as const;

export type ReductionMeterDirection = (typeof Direction)[keyof typeof Direction];

export interface ReductionMeterOptions extends VisualizerBaseOptions {
  direction?: ReductionMeterDirection;
}

export class ReductionMeter extends VisualizerBase {
  TOTAL_BLOCKS: number;
  MIN_DB: number;
  MAX_DB: number;
  GAP: number;
  private _direction: ReductionMeterDirection;

  constructor(
    input: ConnectableAudioSource,
    canvasElementId: string,
    options: ReductionMeterOptions = {},
  ) {
    super(input, canvasElementId, options);

    this.TOTAL_BLOCKS = 24;
    this.MIN_DB = 0;
    this.MAX_DB = -48;
    this.GAP = 1;

    this._direction = options.direction || Direction.Horizontal;
  }

  override draw(): void {
    const rawValue = this.input.reduction ?? 0;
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
      this.ctx.beginPath();
      if (this._direction === Direction.Horizontal) {
        const x = i * (blockWidth + this.GAP);
        const rx = blockWidth / 2;
        const ry = blockHeight / 2;
        this.ctx.ellipse(x + rx, ry, rx, ry, 0, 0, Math.PI * 2);
      } else {
        const y = i * (blockHeight + this.GAP);
        const rx = blockWidth / 2;
        const ry = blockHeight / 2;
        this.ctx.ellipse(rx, y + ry, rx, ry, 0, 0, Math.PI * 2);
      }
      this.ctx.fill();
    }
  }

  setFillStyle(_blockDb: number, blockIsActive: boolean): void {
    const offColor = '#7DD3FC';
    const onColor = '#0D638C';
    this.ctx.fillStyle = blockIsActive ? onColor : offColor;
  }
}

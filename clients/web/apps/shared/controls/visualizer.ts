import {
  VisualizerBase,
  type ConnectableAudioSource,
  type VisualizerBaseOptions,
} from './visualizer-base.ts';

export const VisualizerType = {
  Oscilloscope: 'Oscilloscope',
  SpectrumAnalyser: 'SpectrumAnalyser',
} as const;

export type VisualizerTypeValue = (typeof VisualizerType)[keyof typeof VisualizerType];

export interface VisualizerOptions extends VisualizerBaseOptions {
  strokeColor?: string;
  oscillatorFrequency?: number;
  spectrumBars?: number;
  spectrumBarSpacing?: number;
  type?: VisualizerTypeValue;
}

export class Visualizer extends VisualizerBase {
  strokeColor: string;
  waveAnalyser!: ToneAnalyserLike;

  private _analyserGain: ToneGainLike | null = null;
  private _oscillatorFrequency: number;
  private _spectrumBars: number;
  private _spectrumBarSpacing: number;
  private _type!: VisualizerTypeValue;

  constructor(
    input: ConnectableAudioSource,
    canvasElementId: string,
    options: VisualizerOptions = {},
  ) {
    super(input, canvasElementId, options);

    this.strokeColor = options.strokeColor || '#22c55e';
    this._oscillatorFrequency = options.oscillatorFrequency || 512;
    this._spectrumBars = options.spectrumBars || 16;
    this._spectrumBarSpacing = options.spectrumBarSpacing || 2;
    this.type = options.type || VisualizerType.Oscilloscope;

    this.canvas.addEventListener('dblclick', () => this.toggleType());
  }

  get type(): VisualizerTypeValue {
    return this._type;
  }
  set type(value: VisualizerTypeValue) {
    if (value !== VisualizerType.Oscilloscope && value !== VisualizerType.SpectrumAnalyser) {
      throw new Error('Invalid visualizer type ' + String(value));
    }

    this._type = value;
    this.createAnalyser();
  }

  toggleType(): void {
    this.type =
      this.type === VisualizerType.Oscilloscope
        ? VisualizerType.SpectrumAnalyser
        : VisualizerType.Oscilloscope;
  }

  private _disposeAnalyser(): void {
    if (this._analyserGain) {
      try {
        (this.input as { disconnect?: (dest?: unknown) => void }).disconnect?.(this._analyserGain);
      } catch {
        // Ignore if source does not support selective disconnect.
      }
      try {
        this._analyserGain.disconnect?.();
        (this._analyserGain as { dispose?: () => void }).dispose?.();
      } catch {
        // Ignore cleanup errors.
      }
      this._analyserGain = null;
    }
    if (this.waveAnalyser) {
      try {
        this.waveAnalyser.disconnect?.();
        (this.waveAnalyser as { dispose?: () => void }).dispose?.();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  createAnalyser(): void {
    this._disposeAnalyser();

    this.waveAnalyser =
      this._type === VisualizerType.Oscilloscope
        ? new Tone.Waveform(this._oscillatorFrequency)
        : new Tone.FFT({ size: this._spectrumBars, normalRange: true, smoothing: 0.8 });

    const volumeBoost = this._type === VisualizerType.SpectrumAnalyser ? 10 : 1;
    const gain = new Tone.Gain(volumeBoost);
    this._analyserGain = gain;
    this.input.connect(gain);
    gain.connect(this.waveAnalyser);
  }

  override dispose(): void {
    super.dispose();
    this._disposeAnalyser();
  }

  override draw(): void {
    const values = this.waveAnalyser.getValue();
    if (this.type === VisualizerType.Oscilloscope) {
      this.drawOscillator(values);
    } else {
      this.drawSpectrum(values);
    }
  }

  drawOscillator(values: Float32Array): void {
    this.ctx.lineWidth = 2;
    this.ctx.strokeStyle = this.strokeColor;
    this.ctx.beginPath();

    const sliceWidth = this.canvas.width / values.length;
    let x = 0;

    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      const y = ((v + 1) / 2) * this.canvas.height;

      if (i === 0) {
        this.ctx.moveTo(x, y);
      } else {
        this.ctx.lineTo(x, y);
      }
      x += sliceWidth;
    }

    this.ctx.stroke();
  }

  drawSpectrum(values: Float32Array): void {
    const bufferLength = values.length;
    const barWidth = this.canvas.width / bufferLength - this._spectrumBarSpacing;

    for (let i = 0; i < bufferLength; i++) {
      const magnitude = values[i];
      const barHeight = magnitude * this.canvas.height;

      const x = i * (barWidth + this._spectrumBarSpacing);
      const y = this.canvas.height - barHeight;

      const hue = (i / bufferLength) * 260;
      this.ctx.fillStyle = `hsl(${hue}, 80%, 55%)`;
      this.ctx.fillRect(x, y, barWidth, barHeight);
    }
  }
}

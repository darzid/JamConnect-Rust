export class Knob {
  id: string;
  knob: HTMLElement;
  onChange: (value: number) => void;
  min: number;
  max: number;
  range: number;
  step: number | null;

  isDragging: boolean;
  activePointerId: number | null;
  startY: number;

  private _disableOnDoubleClick: boolean;
  private _notDisabledValue: number;
  private _isDisabled: boolean;
  private _boundPointerMove: (e: PointerEvent) => void;
  private _boundPointerUp: (e: PointerEvent) => void;

  constructor(
    id: string,
    onChange: (value: number) => void,
    defaultValue: number,
    min: number,
    max: number,
    step: number | null,
  ) {
    this.id = id;
    const el = document.getElementById(id);
    if (!el) throw new Error('No knob found for parameter ' + id);
    this.knob = el;

    this.onChange = onChange;
    this.min = min;
    this.max = max;
    this.range = Math.abs(max - min);
    this.step = step;

    this._disableOnDoubleClick = el.classList.contains('can-disable');
    this._notDisabledValue = defaultValue;
    this.isDragging = false;
    this.activePointerId = null;
    this.startY = 0;
    this._isDisabled = false;

    this._boundPointerMove = (e: PointerEvent) => this.onPointerMove(e);
    this._boundPointerUp = (e: PointerEvent) => this.onPointerUp(e);

    this.knob.addEventListener('pointerdown', (e: PointerEvent) => this.onPointerDown(e));
    this.knob.addEventListener('dblclick', (e: MouseEvent) => this.onDblClick(e));
    this.value = defaultValue;
  }

  get value(): number {
    return parseFloat(this.knob.dataset.value ?? '0');
  }
  set value(value: number) {
    let clamped = Math.min(this.max, Math.max(this.min, value));
    if (this.step) {
      clamped = Math.round(clamped / this.step) * this.step;
      clamped = Math.min(this.max, Math.max(this.min, clamped));
    }
    this.knob.dataset.value = String(clamped);
    this.updateRotation();
    this.onChange(clamped);
  }

  get normalizedValue(): number {
    return this.range === 0 ? 0 : (this.value - this.min) / this.range;
  }
  set normalizedValue(value: number) {
    this.value = this.min + value * this.range;
  }

  get angle(): number {
    return -135 + this.normalizedValue * 270;
  }

  get isDisabled(): boolean {
    return this._isDisabled;
  }
  set isDisabled(disabled: boolean) {
    if (disabled === this._isDisabled) return;
    if (disabled) {
      this._notDisabledValue = this.value;
      this.value = this.min;
    } else {
      this.value = this._notDisabledValue;
    }
    this._isDisabled = disabled;
  }

  updateRotation(): void {
    this.knob.style.transform = `rotate(${this.angle}deg)`;
  }

  onPointerDown(e: PointerEvent): void {
    if (this.activePointerId !== null || this.isDisabled) return;

    this.isDragging = true;
    this.activePointerId = e.pointerId;
    this.startY = e.clientY;

    this.knob.setPointerCapture(e.pointerId);
    document.addEventListener('pointermove', this._boundPointerMove);
    document.addEventListener('pointerup', this._boundPointerUp);
  }

  onPointerMove(e: PointerEvent): void {
    if (!this.isDragging || e.pointerId !== this.activePointerId) return;

    const currentY = e.clientY;
    const deltaY = this.startY - currentY;
    this.startY = currentY;

    this.normalizedValue = Math.min(1, Math.max(0, this.normalizedValue + deltaY * 0.008));
  }

  onPointerUp(e: PointerEvent): void {
    if (!this.isDragging || e.pointerId !== this.activePointerId) return;
    this.knob.releasePointerCapture(e.pointerId);

    this.activePointerId = null;
    this.isDragging = false;

    document.removeEventListener('pointermove', this._boundPointerMove);
    document.removeEventListener('pointerup', this._boundPointerUp);
  }

  onDblClick(_e: MouseEvent): void {
    if (!this._disableOnDoubleClick) return;
    this.isDisabled = !this.isDisabled;
    this.knob.classList.toggle('disabled', this.isDisabled);
    if (this.knob.parentElement) {
      this.knob.parentElement.style.opacity = this.isDisabled ? '0.5' : '1';
    }
  }
}

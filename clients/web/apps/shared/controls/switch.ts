export class Switch {
  id: string;
  switchButtons: NodeListOf<HTMLButtonElement>;
  onChange: (value: string | null) => void;

  constructor(id: string, onChange: (value: string | null) => void, value: string) {
    this.id = id;
    this.switchButtons = document.querySelectorAll<HTMLButtonElement>(
      `button[data-parameter="${id}"]`,
    );
    if (this.switchButtons.length === 0) {
      throw new Error('No switch buttons found for parameter ' + id);
    }
    this.onChange = onChange;

    this.switchButtons.forEach((switchButton) => {
      switchButton.addEventListener('click', () => {
        this.value = switchButton.dataset.value ?? null;
      });
    });

    this.value = value;
  }

  get activeSwitch(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      `button[data-parameter="${this.id}"].active-led`,
    );
  }

  get value(): string | null {
    return this.activeSwitch ? (this.activeSwitch.dataset.value ?? null) : null;
  }
  set value(value: string | null) {
    if (value === this.value) return;

    const switchButton = Array.from(this.switchButtons).find(
      (btn) => (btn.dataset.value ?? null) === value,
    );
    if (!switchButton) {
      console.warn(`Missing switch for ${this.id}.${String(value)}`, this);
      return;
    }
    this.activateSwitchButton(switchButton);
    this.onChange(value);
  }

  activateSwitchButton(switchButton: HTMLButtonElement): void {
    if (this.activeSwitch) {
      this.activeSwitch.classList.remove('active-led');
    }
    switchButton.classList.add('active-led');
  }
}

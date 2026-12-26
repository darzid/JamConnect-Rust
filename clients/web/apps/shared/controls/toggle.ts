export class Toggle {
  id: string;
  toggleCheckbox: HTMLInputElement;
  onChange: (value: boolean) => void;

  constructor(id: string, onChange: (value: boolean) => void, value: boolean) {
    this.id = id;
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) throw new Error('No checkbox found for parameter ' + id);
    this.toggleCheckbox = el;
    this.onChange = onChange;

    this.toggleCheckbox.addEventListener('change', () => {
      this.value = this.toggleCheckbox.checked;
    });

    this.value = value;
  }

  get value(): boolean {
    return this.toggleCheckbox.checked;
  }
  set value(value: boolean) {
    if (this.toggleCheckbox.checked !== value) {
      this.toggleCheckbox.checked = value;
    }
    this.onChange(value);
  }
}

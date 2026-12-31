export class TabControl {
  activeTab: string | null;
  tabControl: HTMLElement | null;
  tabStrip: HTMLElement | null;
  tabContainer: HTMLElement | null;
  tabs: NodeListOf<HTMLElement>;
  tabsByTitle: Record<string, HTMLElement>;
  tabButtonsByTitle: Record<string, HTMLButtonElement>;
  onTabChange: ((tabTitle: string) => void) | null = null;

  constructor() {
    this.activeTab = null;

    this.tabControl = document.getElementById('tab-control');
    this.tabControl?.classList.remove('hidden');
    this.tabStrip = this.tabControl?.querySelector<HTMLElement>('.tab-strip') ?? null;
    this.tabContainer = this.tabControl?.querySelector<HTMLElement>('.tab-container') ?? null;
    this.tabs = this.tabControl
      ? this.tabControl.querySelectorAll<HTMLElement>('.tab-container .tab')
      : document.querySelectorAll<HTMLElement>('.non-existent-tab-selector');

    this.tabsByTitle = {};
    this.tabButtonsByTitle = {};
  }

  render(): void {
    if (!this.tabStrip) return;
    let isFirst = true;
    this.tabs.forEach((tab) => {
      this.tabsByTitle[tab.title] = tab;
      const tabButton = document.createElement('button');
      tabButton.type = 'button';
      tabButton.textContent = tab.title;
      tabButton.className = 'px-2 py-1 text-xs font-bold rounded synth-btn text-slate-900';
      this.tabStrip!.appendChild(tabButton);
      this.tabButtonsByTitle[tab.title] = tabButton;
      if (isFirst) {
        tabButton.classList.add('active-led');
        tab.classList.add('active-tab');
        tab.style.display = 'block';
        this.activeTab = tab.title;
        isFirst = false;
      } else {
        tabButton.classList.remove('active-led');
        tab.classList.remove('active-tab');
        tab.style.display = 'none';
      }

      tabButton.addEventListener('click', () => this.showTab(tab.title));
    });
  }

  showTab(tabTitle: string): void {
    const tab = this.tabsByTitle[tabTitle];
    const tabButton = this.tabButtonsByTitle[tabTitle];
    if (!tab || !tabButton || !this.tabStrip || !this.tabContainer) return;

    const activeTabButton = this.tabStrip.querySelector<HTMLElement>('.active-led');
    const activeTab = this.tabContainer.querySelector<HTMLElement>('.active-tab');

    if (activeTab) {
      if (tab === activeTab) return;
      activeTab.style.display = 'none';
      activeTab.classList.remove('active-tab');
      activeTabButton?.classList.remove('active-led');
    }
    tab.style.display = 'block';
    tab.classList.add('active-tab');
    tabButton.classList.add('active-led');
    this.activeTab = tab.title;
    this.onTabChange?.(this.activeTab);
  }
}

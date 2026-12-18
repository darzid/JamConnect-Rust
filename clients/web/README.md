# `@jamconnect/web-client`

Framework-agnostic Web Component (`<jam-connect-modal>`), TypeScript client, and bundled Rust/WASM (`jamconnector-bindings-wasm`) package for **JamConnect**.

Provides peer-to-peer WebRTC star-topology networking, NTP-style clock synchronization with smooth slewing, Host-managed permissions, SVG QR rendering, and built-in Rust/WASM QR camera fallback decoding (for Firefox/Safari).

## Installation

### 1. NPM / Release Tarball (Vite, Webpack, Rollup, esbuild, TypeScript)

```bash
# From NPM registry (when published)
npm install @jamconnect/web-client

# Or install the self-contained tarball from GitHub Pages / GitHub Releases
npm install https://darzid.github.io/JamConnect-Rust/downloads/jamconnect-web-v0.1.0.tgz
```

### 2. Direct ES Module Import (No Bundler / Vanilla Browser ESM)

Import directly from GitHub Pages (latest rolling channel or version-pinned):

```html
<jam-connect-modal id="jam"></jam-connect-modal>

<script type="module">
  import {
    initJamConnector,
    Permissions,
    registerJamConnectModal,
  } from 'https://darzid.github.io/JamConnect-Rust/web/latest/index.js';

  const { JamConnector, getVersion } = await initJamConnector();
  console.log('JamConnector version:', getVersion());

  registerJamConnectModal();
  const modal = document.getElementById('jam');

  const host = JamConnector.createHost({
    displayName: 'Acid 303 Host',
    appType: 'jam303',
    initialBpm: 128,
    defaultGuestPermissions: Permissions.DEFAULT_GUEST,
  });
  modal.controller.attachConnector('host', host);
</script>
```

## Bundler Usage

### React + TypeScript + Vite

```tsx
import { useEffect, useRef } from 'react';
import {
  initJamConnector,
  registerJamConnectModal,
  type JamConnectModalElement,
} from '@jamconnect/web-client';

registerJamConnectModal();

export function JamConnectPanel() {
  const modalRef = useRef<JamConnectModalElement | null>(null);

  useEffect(() => {
    let connector: ReturnType<Awaited<ReturnType<typeof initJamConnector>>['JamConnector']['createHost']> | null = null;
    let cancelled = false;

    void initJamConnector().then(({ JamConnector }) => {
      if (cancelled || !modalRef.current) return;
      connector = JamConnector.createHost({
        displayName: 'React Studio',
        appType: 'jam303',
        initialBpm: 120,
      });
      modalRef.current.controller.attachConnector('host', connector);
    });

    return () => {
      cancelled = true;
      connector?.disconnect();
    };
  }, []);

  return <jam-connect-modal ref={modalRef} />;
}
```

#### Vite Configuration Note

During `vite dev`, Vite's dependency pre-bundler (`optimizeDeps`) can rewrite `import.meta.url` relative to `.vite/deps/`. Either exclude this package from pre-bundling in `vite.config.ts`:

```ts
export default {
  optimizeDeps: {
    exclude: ['@jamconnect/web-client'],
  },
};
```

Or pass the `.wasm` asset URL explicitly via `?url` (works in both `vite dev` and `vite build`):

```ts
import wasmUrl from '@jamconnect/web-client/pkg/jamconnector_bindings_wasm_bg.wasm?url';
import { initJamConnector } from '@jamconnect/web-client';

const wasm = await initJamConnector({ wasmUrl });
```

### Vue 3

```vue
<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import {
  initJamConnector,
  registerJamConnectModal,
  type JamConnectModalElement,
} from '@jamconnect/web-client';

registerJamConnectModal();

const modalEl = ref<JamConnectModalElement | null>(null);
let cleanup: (() => void) | null = null;

onMounted(async () => {
  const { JamConnector } = await initJamConnector();
  const guest = JamConnector.createGuest({
    displayName: 'Vue Synth',
    appType: 'jam-fm',
  });
  modalEl.value?.controller.attachConnector('guest', guest);
  cleanup = () => guest.disconnect();
});

onUnmounted(() => cleanup?.());
</script>

<template>
  <jam-connect-modal ref="modalEl" />
</template>
```

> Configure Vue's compiler option `isCustomElement: (tag) => tag === 'jam-connect-modal'` so Vue passes `<jam-connect-modal>` directly to the DOM.

### Svelte

```svelte
<script lang="ts">
  import { onMount } from 'svelte';
  import {
    initJamConnector,
    registerJamConnectModal,
    type JamConnectModalElement,
  } from '@jamconnect/web-client';

  registerJamConnectModal();
  let modalEl: JamConnectModalElement;

  onMount(() => {
    let guest: { disconnect(): void } | null = null;
    void initJamConnector().then(({ JamConnector }) => {
      guest = JamConnector.createGuest({
        displayName: 'Svelte 909',
        appType: 'jam909',
      });
      modalEl.controller.attachConnector('guest', guest as never);
    });
    return () => guest?.disconnect();
  });
</script>

<jam-connect-modal bind:this={modalEl}></jam-connect-modal>
```

## Package Exports

- `@jamconnect/web-client` (`./dist/index.js`, `./dist/index.d.ts`):
  - `initJamConnector(options?)` — loads/caches the bundled WASM binary and registers the built-in `rqrr` QR fallback decoder.
  - `defaultWasmModuleUrl()` — resolves the bundled `wasm-pack` JS glue URL (`./pkg/jamconnector_bindings_wasm.js` in `dist/`, `../pkg/jamconnector_bindings_wasm.js` in `src/`).
  - `JamConnectModalElement`, `registerJamConnectModal()`, `JamConnectController` — framework-agnostic Shadow DOM modal UI & state controller.
  - `BrowserQrScanner`, `createCanvasQrFrameDecoder` — webcam QR scanner with native `BarcodeDetector` + WASM `decodeQrRgba` fallback.
  - `Permissions`, `clampAudioLatencyCompMs`, and full TypeScript interfaces (`HostConfig`, `GuestConfig`, `AppEvent`, `ClockReading`, `ClockSnapshot`, etc.).
- `@jamconnect/web-client/wasm` (`./dist/pkg/jamconnector_bindings_wasm.js`): direct `wasm-bindgen` bindings.
- `@jamconnect/web-client/pkg/*` (`./dist/pkg/*`): direct access to raw WASM assets (`.wasm`, `.js`, `.d.ts`) for bundler asset/URL imports.

## Development & Build

```bash
npm run typecheck       # Strict TypeScript check (tsc --noEmit)
npm test                # Unit tests (no dist/ required)
npm run build           # wasm-pack build + tsc -p tsconfig.build.json + dist/pkg copy
npm run test:packaging  # Verify dist/, Node 22 WASM init, TS consumer compile, and npm pack
npm run serve:demo      # Launch interactive 303/909/FM/Controller/Visualizer studio demo
```

See [Technical Specification](../../Design/Technical%20Specification%20JamConnect.md) for the wire protocol, clock synchronization, and cross-platform architecture.

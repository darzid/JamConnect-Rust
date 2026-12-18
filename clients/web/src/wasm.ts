import {
  createCanvasQrFrameDecoder,
  registerBuiltinQrDecoder,
  registerBuiltinQrDecoderLoader,
} from './qr-scanner.ts';
import type {
  InitJamConnectorOptions,
  JamConnectorConstructor,
  JamConnectorWasmModule,
  RgbaQrDecoder,
} from './types.ts';

export interface RawWasmBindingsModule {
  default: (
    moduleOrPath?:
      | string
      | URL
      | Response
      | BufferSource
      | WebAssembly.Module
      | {
          module_or_path?: string | URL | Response | BufferSource | WebAssembly.Module;
        },
  ) => Promise<unknown>;
  JamConnector: JamConnectorConstructor;
  getVersion: () => string;
  renderQrSvg: (payload: string) => string;
  decodeQrRgba?: RgbaQrDecoder;
}

export type WasmModuleImporter = (moduleUrl: string) => Promise<RawWasmBindingsModule>;

interface NodeBuiltinProcess {
  versions?: { node?: string };
  getBuiltinModule?: (id: string) => unknown;
}

interface NodeFsPromises {
  readFile(path: URL): Promise<Uint8Array>;
}

function isSourceTreeModule(metaUrl: string): boolean {
  return /\/src\/wasm\.m?ts(?:[?#].*)?$/.test(metaUrl);
}

/**
 * Resolve the default URL of the bundled `wasm-pack` JS glue module.
 *
 * Resolves `../pkg/jamconnector_bindings_wasm.js` when imported from `src/` during local
 * development, and `./pkg/jamconnector_bindings_wasm.js` when imported from compiled `dist/`
 * (NPM package tarball or GitHub Pages `/web/latest/index.js`).
 */
export function defaultWasmModuleUrl(): string {
  const relPath = isSourceTreeModule(import.meta.url)
    ? '../pkg/jamconnector_bindings_wasm.js'
    : './pkg/jamconnector_bindings_wasm.js';
  return new URL(relPath, import.meta.url).href;
}

const defaultImporter: WasmModuleImporter = (moduleUrl) => {
  if (!isSourceTreeModule(import.meta.url) && moduleUrl === defaultWasmModuleUrl()) {
    // Literal specifier allows Vite/Rollup/Webpack/esbuild to bundle the sibling WASM glue
    // and `.wasm` binary, while browsers and Node resolve `./pkg/jamconnector_bindings_wasm.js`
    // relative to `dist/wasm.js`.
    // @ts-expect-error -- Resolved to sibling `./pkg/` in compiled `dist/wasm.js`; `src/` uses `../pkg/`.
    return import('./pkg/jamconnector_bindings_wasm.js') as Promise<RawWasmBindingsModule>;
  }
  return import(/* @vite-ignore */ /* webpackIgnore: true */ moduleUrl) as Promise<RawWasmBindingsModule>;
};

async function readLocalFileBytes(fileUrl: string): Promise<Uint8Array | null> {
  const proc = (globalThis as { process?: NodeBuiltinProcess }).process;
  if (!proc?.versions?.node) {
    return null;
  }
  const fsMod = proc.getBuiltinModule?.('node:fs/promises') as NodeFsPromises | undefined;
  if (fsMod?.readFile) {
    return fsMod.readFile(new URL(fileUrl));
  }
  const spec = ['node', 'fs/promises'].join(':');
  const dynamicFs = (await import(
    /* @vite-ignore */ /* webpackIgnore: true */ spec
  )) as NodeFsPromises;
  return dynamicFs.readFile(new URL(fileUrl));
}

async function initWasmGlue(
  raw: RawWasmBindingsModule,
  moduleUrl: string,
  wasmUrl?: InitJamConnectorOptions['wasmUrl'],
): Promise<void> {
  if (wasmUrl !== undefined) {
    const wasmUrlStr =
      typeof wasmUrl === 'string' ? wasmUrl : wasmUrl instanceof URL ? wasmUrl.href : null;
    if (wasmUrlStr && wasmUrlStr.startsWith('file:')) {
      try {
        await raw.default({ module_or_path: wasmUrl });
        return;
      } catch (err) {
        const bytes = await readLocalFileBytes(wasmUrlStr);
        if (bytes) {
          await raw.default({ module_or_path: bytes });
          return;
        }
        throw err;
      }
    }
    await raw.default({ module_or_path: wasmUrl });
    return;
  }

  try {
    await raw.default();
  } catch (err) {
    // Node.js `fetch()` does not support `file://` URLs; load the sibling `.wasm` binary from disk.
    if (moduleUrl.startsWith('file:')) {
      const wasmFileUrl = new URL('jamconnector_bindings_wasm_bg.wasm', moduleUrl).href;
      const bytes = await readLocalFileBytes(wasmFileUrl);
      if (bytes) {
        await raw.default({ module_or_path: bytes });
        return;
      }
    }
    throw err;
  }
}

let cachedDefaultInit: Promise<JamConnectorWasmModule> | null = null;

/**
 * Create an isolated `initJamConnector` loader (useful for testing or custom module loaders).
 */
export function createJamConnectorLoader(importer: WasmModuleImporter = defaultImporter) {
  let cached: Promise<JamConnectorWasmModule> | null = null;

  return async function loadJamConnector(
    options: InitJamConnectorOptions = {},
  ): Promise<JamConnectorWasmModule> {
    const hasCustomOptions = options.moduleUrl !== undefined || options.wasmUrl !== undefined;
    if (!hasCustomOptions && cached) {
      return cached;
    }

    const loadPromise = (async (): Promise<JamConnectorWasmModule> => {
      const moduleUrl = options.moduleUrl ? String(options.moduleUrl) : defaultWasmModuleUrl();
      const raw = await importer(moduleUrl);
      await initWasmGlue(raw, moduleUrl, options.wasmUrl);
      if (typeof raw.decodeQrRgba === 'function') {
        registerBuiltinQrDecoder(createCanvasQrFrameDecoder(raw.decodeQrRgba));
      }
      return {
        JamConnector: raw.JamConnector,
        getVersion: raw.getVersion,
        renderQrSvg: raw.renderQrSvg,
        decodeQrRgba: raw.decodeQrRgba,
      };
    })();

    if (!hasCustomOptions) {
      cached = loadPromise.catch((err) => {
        cached = null;
        throw err;
      });
      return cached;
    }
    return loadPromise;
  };
}

const sharedLoader = createJamConnectorLoader(defaultImporter);

/**
 * Load and initialize the `JamConnector` WebAssembly module bundled with `@jamconnect/web-client`.
 *
 * Automatically registers the built-in Rust/WASM QR fallback decoder (`decodeQrRgba`) so
 * `BrowserQrScanner` works in Firefox and Safari without native `BarcodeDetector`.
 *
 * Subsequent calls without custom options return the cached initialized module.
 */
export function initJamConnector(
  options?: InitJamConnectorOptions,
): Promise<JamConnectorWasmModule> {
  const hasCustomOptions =
    options !== undefined && (options.moduleUrl !== undefined || options.wasmUrl !== undefined);
  if (!hasCustomOptions) {
    if (!cachedDefaultInit) {
      cachedDefaultInit = sharedLoader().catch((err) => {
        cachedDefaultInit = null;
        throw err;
      });
    }
    return cachedDefaultInit;
  }
  return sharedLoader(options);
}

// Wire lazy WASM fallback loading so `new BrowserQrScanner()` works automatically even if
// constructed before `initJamConnector()` has been called.
registerBuiltinQrDecoderLoader(async () => {
  const mod = await initJamConnector();
  return typeof mod.decodeQrRgba === 'function'
    ? createCanvasQrFrameDecoder(mod.decodeQrRgba)
    : null;
});

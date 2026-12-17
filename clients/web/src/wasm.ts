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

const defaultImporter: WasmModuleImporter = (moduleUrl) =>
  import(/* @vite-ignore */ moduleUrl) as Promise<RawWasmBindingsModule>;

let cachedDefaultInit: Promise<JamConnectorWasmModule> | null = null;

/**
 * Resolve the default relative URL of the bundled `wasm-pack` JS glue module.
 */
export function defaultWasmModuleUrl(): string {
  return new URL('./pkg/jamconnector_bindings_wasm.js', import.meta.url).href;
}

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
      if (options.wasmUrl !== undefined) {
        await raw.default({ module_or_path: options.wasmUrl });
      } else {
        await raw.default();
      }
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
  if (!options) {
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

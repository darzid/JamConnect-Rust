import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(WEB_ROOT, 'dist');
const DIST_PKG_DIR = path.join(DIST_DIR, 'pkg');

function resolveTscCommand(): { cmd: string; prefixArgs: string[] } {
  const localTsc = path.join(
    WEB_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
  );
  if (fs.existsSync(localTsc)) {
    return { cmd: localTsc, prefixArgs: [] };
  }
  return { cmd: process.platform === 'win32' ? 'tsc.cmd' : 'tsc', prefixArgs: [] };
}

test('dist/ contains compiled ESM, .d.ts types, and bundled WASM artifacts without .gitignore', () => {
  const requiredNonEmptyFiles = [
    path.join(WEB_ROOT, 'README.md'),
    path.join(DIST_DIR, 'index.js'),
    path.join(DIST_DIR, 'index.d.ts'),
    path.join(DIST_DIR, 'types.js'),
    path.join(DIST_DIR, 'types.d.ts'),
    path.join(DIST_DIR, 'wasm.js'),
    path.join(DIST_DIR, 'wasm.d.ts'),
    path.join(DIST_DIR, 'qr-scanner.js'),
    path.join(DIST_DIR, 'qr-scanner.d.ts'),
    path.join(DIST_DIR, 'jam-connect-modal.js'),
    path.join(DIST_DIR, 'jam-connect-modal.d.ts'),
    path.join(DIST_DIR, 'mixer.js'),
    path.join(DIST_DIR, 'mixer.d.ts'),
    path.join(DIST_DIR, 'audio.js'),
    path.join(DIST_DIR, 'audio.d.ts'),
    path.join(DIST_PKG_DIR, 'jamconnector_bindings_wasm.js'),
    path.join(DIST_PKG_DIR, 'jamconnector_bindings_wasm.d.ts'),
    path.join(DIST_PKG_DIR, 'jamconnector_bindings_wasm_bg.wasm'),
    path.join(DIST_PKG_DIR, 'jamconnector_bindings_wasm_bg.wasm.d.ts'),
    path.join(DIST_PKG_DIR, 'package.json'),
  ];

  for (const filePath of requiredNonEmptyFiles) {
    assert.ok(fs.existsSync(filePath), `Expected built artifact to exist: ${filePath}`);
    assert.ok(fs.statSync(filePath).size > 0, `Expected non-empty artifact: ${filePath}`);
  }

  assert.equal(
    fs.existsSync(path.join(DIST_PKG_DIR, '.gitignore')),
    false,
    'dist/pkg/.gitignore must be removed so NPM tarballs include WASM assets',
  );
});

test('dynamic import() of dist/index.js and src/index.ts in Node 22 exports API and initializes bundled WASM', async () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, 'package.json'), 'utf8')) as {
    version: string;
  };

  const distEntry = (await import(pathToFileURL(path.join(DIST_DIR, 'index.js')).href)) as Record<
    string,
    unknown
  >;

  const expectedExports = [
    'initJamConnector',
    'createJamConnectorLoader',
    'defaultWasmModuleUrl',
    'BrowserQrScanner',
    'createCanvasQrFrameDecoder',
    'getBuiltinQrDecoder',
    'registerBuiltinQrDecoder',
    'registerBuiltinQrDecoderLoader',
    'JamConnectController',
    'JamConnectModalElement',
    'registerJamConnectModal',
    'renderPeerRosterSafe',
    'Permissions',
    'MIN_AUDIO_LATENCY_COMP_MS',
    'MAX_AUDIO_LATENCY_COMP_MS',
    'clampAudioLatencyCompMs',
    'AudioMixerEngine',
    'VU_SEGMENT_COUNT',
    'PEAK_HOLD_MS',
    'UNITY_FADER_NORM',
    'MAX_BOOST_DB',
    'VU_FLOOR_DB',
    'VU_CEIL_DB',
    'faderToGain',
    'gainToDb',
    'formatDb',
    'computeRmsAndPeak',
    'levelToVuNorm',
    'vuSegmentState',
  ];
  for (const name of expectedExports) {
    assert.ok(name in distEntry, `Missing export '${name}' from dist/index.js`);
  }

  const distDefaultUrl = (distEntry.defaultWasmModuleUrl as () => string)();
  assert.equal(
    fileURLToPath(distDefaultUrl),
    path.join(DIST_PKG_DIR, 'jamconnector_bindings_wasm.js'),
  );
  assert.ok(fs.existsSync(fileURLToPath(distDefaultUrl)));

  const initFromDist = distEntry.initJamConnector as () => Promise<{
    JamConnector: { createHost: unknown; createGuest: unknown };
    getVersion: () => string;
    renderQrSvg: (payload: string) => string;
    decodeQrRgba?: (rgba: Uint8Array, width: number, height: number) => string | undefined;
  }>;

  const wasm = await initFromDist();
  const wasmCached = await initFromDist();
  assert.equal(wasm, wasmCached, 'Repeated initJamConnector() calls must return cached module');

  assert.equal(typeof wasm.JamConnector, 'function');
  assert.equal(typeof wasm.JamConnector.createHost, 'function');
  assert.equal(typeof wasm.JamConnector.createGuest, 'function');
  assert.equal(typeof wasm.getVersion, 'function');
  assert.equal(wasm.getVersion(), pkgJson.version);

  const svg = wasm.renderQrSvg('JC1:PACKAGINGTEST');
  assert.ok(svg.startsWith('<svg') && svg.includes('</svg>'));

  assert.equal(typeof wasm.decodeQrRgba, 'function');
  assert.equal(wasm.decodeQrRgba?.(new Uint8Array(64 * 64 * 4), 64, 64), undefined);
  assert.ok(
    (distEntry.getBuiltinQrDecoder as () => unknown)() !== null,
    'initJamConnector() must register built-in QR decoder fallback',
  );

  // Also verify development entrypoint src/index.ts resolves sibling ../pkg/ and loads WASM identically.
  const srcEntry = (await import(
    pathToFileURL(path.join(WEB_ROOT, 'src', 'index.ts')).href
  )) as typeof distEntry;
  const srcDefaultUrl = (srcEntry.defaultWasmModuleUrl as () => string)();
  assert.equal(
    fileURLToPath(srcDefaultUrl),
    path.join(WEB_ROOT, 'pkg', 'jamconnector_bindings_wasm.js'),
  );
  assert.ok(fs.existsSync(fileURLToPath(srcDefaultUrl)));

  const srcWasm = await (srcEntry.initJamConnector as typeof initFromDist)();
  assert.equal(srcWasm.getVersion(), pkgJson.version);
  assert.ok(srcWasm.renderQrSvg('JA1:SRCCHECK').startsWith('<svg'));
});

test('TypeScript consumer compilation (--strict) and unpacked NPM tarball work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jamconnect-pack-test-'));
  try {
    // 1. Create a real tarball in tmpDir and unpack it into a simulated consumer's node_modules.
    const packOut = execFileSync(
      'npm',
      ['pack', '--silent', '--pack-destination', tmpDir],
      { cwd: WEB_ROOT, encoding: 'utf8' },
    );
    const tgzName = packOut.trim().split(/\r?\n/).pop();
    assert.ok(tgzName && tgzName.endsWith('.tgz'), `Unexpected npm pack output: ${packOut}`);
    const tgzPath = path.join(tmpDir, tgzName);
    assert.ok(fs.existsSync(tgzPath));

    const pkgInstallDir = path.join(tmpDir, 'consumer', 'node_modules', '@jamconnect', 'web-client');
    fs.mkdirSync(pkgInstallDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', pkgInstallDir], {
      encoding: 'utf8',
    });

    // 2. Verify runtime dynamic import() from the unpacked tarball works in Node 22.
    const unpackedMod = (await import(
      pathToFileURL(path.join(pkgInstallDir, 'dist', 'index.js')).href
    )) as {
      initJamConnector: () => Promise<{ getVersion: () => string; renderQrSvg: (s: string) => string }>;
    };
    const unpackedWasm = await unpackedMod.initJamConnector();
    assert.match(unpackedWasm.getVersion(), /^\d+\.\d+\.\d+$/);
    assert.ok(unpackedWasm.renderQrSvg('JC1:TARBALL').includes('</svg>'));

    // 3. Verify strict TypeScript consumer compilation via package exports (Vite/React/TS style).
    const consumerDir = path.join(tmpDir, 'consumer');
    fs.writeFileSync(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'consumer-app', private: true, type: 'module' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(consumerDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            lib: ['ES2022', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
            strict: true,
            noEmit: true,
            skipLibCheck: false,
          },
          include: ['app.ts'],
        },
        null,
        2,
      ),
      'utf8',
    );

    const distIndexJsUrl = pathToFileURL(path.join(DIST_DIR, 'index.js')).href;
    const distIndexDtsPath = path.join(DIST_DIR, 'index.d.ts').replaceAll('\\', '/');
    const distIndexJsPath = path.join(DIST_DIR, 'index.js').replaceAll('\\', '/');

    fs.writeFileSync(
      path.join(consumerDir, 'app.ts'),
      [
        `import {`,
        `  AudioMixerEngine,`,
        `  BrowserQrScanner,`,
        `  JamConnectController,`,
        `  JamConnectModalElement,`,
        `  Permissions,`,
        `  defaultWasmModuleUrl,`,
        `  faderToGain,`,
        `  initJamConnector,`,
        `  registerJamConnectModal,`,
        `  type AppEvent,`,
        `  type AudioRoutingState,`,
        `  type HostConfig,`,
        `  type JamConnectorLike,`,
        `  type PeerProfileUpdate,`,
        `  type RenderPeerRosterOptions,`,
        `} from '@jamconnect/web-client';`,
        `import initRawWasm, { getVersion as getRawVersion } from '@jamconnect/web-client/wasm';`,
        `import initPkgWasm from '@jamconnect/web-client/pkg/jamconnector_bindings_wasm.js';`,
        `import type { ModalViewState } from '${distIndexDtsPath}';`,
        `import { Permissions as DirectPermissions } from '${distIndexJsPath}';`,
        ``,
        `export async function bootstrap(container: HTMLElement): Promise<ModalViewState> {`,
        `  registerJamConnectModal();`,
        `  const modal = document.createElement('jam-connect-modal') as JamConnectModalElement;`,
        `  container.appendChild(modal);`,
        `  const controller = new JamConnectController();`,
        `  const cfg: HostConfig = {`,
        `    displayName: 'Consumer App',`,
        `    appType: 'jam303',`,
        `    initialBpm: 124,`,
        `    defaultGuestPermissions: Permissions.DEFAULT_GUEST | DirectPermissions.CAN_TRANSPORT,`,
        `  };`,
        `  const wasm = await initJamConnector();`,
        `  const connector: JamConnectorLike = wasm.JamConnector.createHost(cfg);`,
        `  connector.setEventCallback((_ev: AppEvent) => {});`,
        `  controller.attachConnector('host', connector);`,
        `  const profile: PeerProfileUpdate = { displayName: 'Consumer App', appType: 'jam303', supportedCc: [] };`,
        `  controller.updatePeerProfile(profile);`,
        `  controller.assignMixerRole(0);`,
        `  const routing: AudioRoutingState = controller.getState().audioRouting;`,
        `  const rosterOpts: RenderPeerRosterOptions = { audioRouting: routing, localPeerId: 0 };`,
        `  const mixer = new AudioMixerEngine({ audioContext: null, documentRef: document });`,
        `  mixer.setMasterFader(faderToGain(0.75) * 0.75);`,
        `  mixer.destroy();`,
        `  void rosterOpts;`,
        `  void controller.isLocalMixer;`,
        `  const scanner = new BrowserQrScanner();`,
        `  scanner.stop();`,
        `  void defaultWasmModuleUrl();`,
        `  void initRawWasm;`,
        `  void getRawVersion;`,
        `  void initPkgWasm;`,
        `  void '${distIndexJsUrl}';`,
        `  return controller.getState();`,
        `}`,
        ``,
      ].join('\n'),
      'utf8',
    );

    const { cmd, prefixArgs } = resolveTscCommand();
    execFileSync(cmd, [...prefixArgs, '-p', path.join(consumerDir, 'tsconfig.json')], {
      cwd: consumerDir,
      encoding: 'utf8',
    });

    // 4. Also verify direct single-file `tsc --noEmit --strict` against dist/index.js (-> dist/index.d.ts).
    const directFile = path.join(tmpDir, 'direct-consumer.ts');
    fs.writeFileSync(
      directFile,
      [
        `import { initJamConnector, Permissions, type HostConfig } from '${distIndexJsPath}';`,
        `import type { JamConnectorWasmModule } from '${distIndexDtsPath}';`,
        `export async function check(): Promise<JamConnectorWasmModule> {`,
        `  const cfg: HostConfig = { displayName: 'Direct', appType: 'jam909', defaultGuestPermissions: Permissions.NONE };`,
        `  const mod = await initJamConnector();`,
        `  mod.JamConnector.createHost(cfg);`,
        `  return mod;`,
        `}`,
        ``,
      ].join('\n'),
      'utf8',
    );
    execFileSync(
      cmd,
      [...prefixArgs, '--noEmit', '--strict', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'Bundler', directFile],
      { cwd: tmpDir, encoding: 'utf8' },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('npm pack --dry-run --json includes dist/ and README.md and excludes src/, test/, and pkg/', () => {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: WEB_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(raw) as
    | Array<{ files?: Array<{ path: string; size?: number }> }>
    | Record<string, { files?: Array<{ path: string; size?: number }> }>;

  const entry = Array.isArray(parsed)
    ? parsed[0]
    : parsed['@jamconnect/web-client'] ?? Object.values(parsed)[0];
  assert.ok(entry && Array.isArray(entry.files), 'npm pack --dry-run --json must return files list');

  const packedPaths = entry.files.map((f) => f.path);
  const pathSet = new Set(packedPaths);

  for (const required of [
    'package.json',
    'README.md',
    'dist/index.js',
    'dist/index.d.ts',
    'dist/wasm.js',
    'dist/wasm.d.ts',
    'dist/pkg/jamconnector_bindings_wasm.js',
    'dist/pkg/jamconnector_bindings_wasm.d.ts',
    'dist/pkg/jamconnector_bindings_wasm_bg.wasm',
  ]) {
    assert.ok(pathSet.has(required), `Tarball must include '${required}'`);
  }

  for (const packed of packedPaths) {
    assert.equal(packed.startsWith('test/'), false, `Tarball must exclude test/: ${packed}`);
    assert.equal(packed.startsWith('src/'), false, `Tarball must exclude src/: ${packed}`);
    assert.equal(packed.startsWith('pkg/'), false, `Tarball must exclude top-level pkg/: ${packed}`);
    assert.equal(packed.startsWith('demo/'), false, `Tarball must exclude demo/: ${packed}`);
    assert.equal(packed.startsWith('scripts/'), false, `Tarball must exclude scripts/: ${packed}`);
    assert.equal(packed.endsWith('.gitignore'), false, `Tarball must exclude .gitignore: ${packed}`);
    assert.equal(packed.startsWith('tsconfig'), false, `Tarball must exclude tsconfig: ${packed}`);
  }
});

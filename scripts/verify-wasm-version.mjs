#!/usr/bin/env node
/**
 * End-to-end verification that the compiled Web/WASM distribution embeds and returns
 * the expected JamConnector release version.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const expectedVersion = process.argv[2];
if (!expectedVersion) {
  throw new Error('Usage: node scripts/verify-wasm-version.mjs <expected-version>');
}

const repoRoot = process.cwd();
const distDir = path.join(repoRoot, 'clients', 'web', 'dist');
const pkgDir = path.join(distDir, 'pkg');

const requiredFiles = [
  path.join(distDir, 'index.js'),
  path.join(distDir, 'index.d.ts'),
  path.join(distDir, 'wasm.js'),
  path.join(distDir, 'wasm.d.ts'),
  path.join(pkgDir, 'jamconnector_bindings_wasm.js'),
  path.join(pkgDir, 'jamconnector_bindings_wasm.d.ts'),
  path.join(pkgDir, 'jamconnector_bindings_wasm_bg.wasm'),
  path.join(pkgDir, 'package.json'),
];

for (const filePath of requiredFiles) {
  assert.ok(fs.existsSync(filePath), `Missing expected web release file: ${filePath}`);
}

// 1. Verify compiled ESM entry imports cleanly in Node without browser globals.
const webEntry = await import(pathToFileURL(path.join(distDir, 'index.js')).href);
assert.equal(typeof webEntry.initJamConnector, 'function');
assert.equal(typeof webEntry.registerJamConnectModal, 'function');
assert.equal(typeof webEntry.JamConnectController, 'function');

// 2. Verify compiled WASM binary instantiates and reports the exact release version.
const wasmGlue = await import(pathToFileURL(path.join(pkgDir, 'jamconnector_bindings_wasm.js')).href);
const wasmBytes = fs.readFileSync(path.join(pkgDir, 'jamconnector_bindings_wasm_bg.wasm'));
wasmGlue.initSync({ module: wasmBytes });

const actualVersion = wasmGlue.getVersion();
assert.equal(
  actualVersion,
  expectedVersion,
  `Compiled WASM getVersion() returned '${actualVersion}', expected '${expectedVersion}'`,
);

// 3. Verify QR SVG rendering works in the compiled WASM binary.
const svg = wasmGlue.renderQrSvg('JC1:VERIFYVERSION');
assert.ok(svg.startsWith('<svg') && svg.includes('</svg>'), 'WASM renderQrSvg() must return valid SVG');

// 4. Verify pkg/package.json version matches expectedVersion.
const pkgMeta = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
assert.equal(
  pkgMeta.version,
  expectedVersion,
  `pkg/package.json version '${pkgMeta.version}' did not match expected '${expectedVersion}'`,
);

process.stdout.write(
  `Verified compiled WASM & web ESM package: JamConnector version = ${actualVersion}\n`,
);

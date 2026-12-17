import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyVersionToManifests,
  bumpSemVer,
  compareSemVer,
  computeNextReleaseVersion,
  extractWorkspaceVersion,
  parseSemVer,
} from '../release-version.mjs';
import {
  buildManifest,
  escapeHtml,
  formatBytes,
  renderPagesHtml,
} from '../generate-pages.mjs';

test('parseSemVer, compareSemVer, and bumpSemVer handle valid and invalid inputs', () => {
  assert.deepEqual(parseSemVer('0.1.0'), { major: 0, minor: 1, patch: 0 });
  assert.deepEqual(parseSemVer('v1.12.3'), { major: 1, minor: 12, patch: 3 });
  assert.equal(parseSemVer('v1.2'), null);
  assert.equal(parseSemVer('not-a-version'), null);

  assert.equal(compareSemVer(parseSemVer('0.1.2'), parseSemVer('0.1.10')), -1);
  assert.equal(compareSemVer(parseSemVer('0.2.0'), parseSemVer('0.1.99')), 1);
  assert.equal(compareSemVer(parseSemVer('1.0.0'), parseSemVer('1.0.0')), 0);

  assert.deepEqual(bumpSemVer({ major: 0, minor: 1, patch: 9 }, 'patch'), {
    major: 0,
    minor: 1,
    patch: 10,
  });
  assert.deepEqual(bumpSemVer({ major: 0, minor: 1, patch: 9 }, 'minor'), {
    major: 0,
    minor: 2,
    patch: 0,
  });
  assert.deepEqual(bumpSemVer({ major: 0, minor: 1, patch: 9 }, 'major'), {
    major: 1,
    minor: 0,
    patch: 0,
  });
});

test('computeNextReleaseVersion starts from Cargo.toml when no tags exist', () => {
  assert.deepEqual(
    computeNextReleaseVersion({ baseVersion: '0.1.0', existingTags: [], headTags: [] }),
    { version: '0.1.0', tag: 'v0.1.0', alreadyTagged: false },
  );
  assert.deepEqual(
    computeNextReleaseVersion({
      baseVersion: '0.1.0',
      existingTags: [],
      headTags: [],
      increment: 'minor',
    }),
    { version: '0.2.0', tag: 'v0.2.0', alreadyTagged: false },
  );
});

test('computeNextReleaseVersion increments patch from highest tag and honors Cargo.toml jumps', () => {
  assert.deepEqual(
    computeNextReleaseVersion({
      baseVersion: '0.1.0',
      existingTags: ['v0.1.0', 'v0.1.2', 'v0.1.10', 'non-semver-tag'],
      headTags: [],
    }),
    { version: '0.1.11', tag: 'v0.1.11', alreadyTagged: false },
  );

  // If a PR explicitly raises Cargo.toml to 0.2.0 above latest tag v0.1.11, adopt 0.2.0
  assert.deepEqual(
    computeNextReleaseVersion({
      baseVersion: '0.2.0',
      existingTags: ['v0.1.11'],
      headTags: [],
    }),
    { version: '0.2.0', tag: 'v0.2.0', alreadyTagged: false },
  );

  // Manual minor/major bump overrides patch increment
  assert.deepEqual(
    computeNextReleaseVersion({
      baseVersion: '0.1.0',
      existingTags: ['v0.1.11'],
      headTags: [],
      increment: 'minor',
    }),
    { version: '0.2.0', tag: 'v0.2.0', alreadyTagged: false },
  );
});

test('computeNextReleaseVersion is idempotent when HEAD is already tagged unless forceBump is set', () => {
  assert.deepEqual(
    computeNextReleaseVersion({
      baseVersion: '0.1.0',
      existingTags: ['v0.1.0', 'v0.1.1'],
      headTags: ['v0.1.1'],
    }),
    { version: '0.1.1', tag: 'v0.1.1', alreadyTagged: true },
  );

  assert.deepEqual(
    computeNextReleaseVersion({
      baseVersion: '0.1.0',
      existingTags: ['v0.1.0', 'v0.1.1'],
      headTags: ['v0.1.1'],
      increment: 'patch',
      forceBump: true,
    }),
    { version: '0.1.2', tag: 'v0.1.2', alreadyTagged: false },
  );
});

test('extractWorkspaceVersion and applyVersionToManifests update only [workspace.package]', () => {
  const cargoToml = `[workspace]
resolver = "2"

[workspace.package]
version = "0.1.0"
edition = "2024"

[workspace.dependencies]
serde = { version = "1.0", features = ["derive"] }
`;
  const pkgJson = `{\n  "name": "@jamconnect/web-client",\n  "version": "0.1.0"\n}\n`;

  assert.equal(extractWorkspaceVersion(cargoToml), '0.1.0');

  const updated = applyVersionToManifests({
    cargoTomlText: cargoToml,
    packageJsonText: pkgJson,
    version: '0.3.7',
  });

  assert.equal(extractWorkspaceVersion(updated.cargoTomlText), '0.3.7');
  assert.ok(
    updated.cargoTomlText.includes('serde = { version = "1.0", features = ["derive"] }'),
    'dependency versions must remain untouched',
  );
  assert.equal(JSON.parse(updated.packageJsonText).version, '0.3.7');
});

test('generate-pages renders escaped HTML, manifest URLs, and artifact rows', () => {
  assert.equal(escapeHtml('<script>"&\''), '&lt;script&gt;&quot;&amp;&#39;');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');

  const manifest = buildManifest({
    version: '0.4.2',
    tag: 'v0.4.2',
    commit: 'abcdef1234567890',
    builtAt: '2026-12-17T00:00:00Z',
    repoSlug: 'darzid/JamConnect-Rust',
    pagesUrl: 'https://darzid.github.io/JamConnect-Rust/',
    artifacts: [
      {
        name: 'jamconnect-web-v0.4.2.tgz',
        kind: 'web-npm-tarball',
        label: '@jamconnect/web-client <safe>',
        description: 'Compiled ESM + WASM',
        platform: 'web / wasm32',
        path: 'downloads/jamconnect-web-v0.4.2.tgz',
        sizeBytes: 123456,
        sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
    ],
    recentTags: ['v0.4.2', 'v0.4.1'],
  });

  assert.equal(manifest.demoUrl, 'https://darzid.github.io/JamConnect-Rust/demo/');
  assert.equal(
    manifest.web.latestEntryUrl,
    'https://darzid.github.io/JamConnect-Rust/web/latest/index.js',
  );
  assert.equal(
    manifest.web.versionedEntryUrl,
    'https://darzid.github.io/JamConnect-Rust/web/v0.4.2/index.js',
  );

  const html = renderPagesHtml(manifest);
  assert.ok(html.includes('Release v0.4.2'));
  assert.ok(html.includes('href="./demo/"'));
  assert.ok(html.includes('https://darzid.github.io/JamConnect-Rust/web/latest/index.js'));
  assert.ok(html.includes('downloads/jamconnect-web-v0.4.2.tgz'));
  assert.ok(html.includes('@jamconnect/web-client &lt;safe&gt;'));
  assert.ok(!html.includes('@jamconnect/web-client <safe>'));
});

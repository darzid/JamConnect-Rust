#!/usr/bin/env node
/**
 * Generate the GitHub Pages distribution site (`_site/`) and machine-readable
 * release manifest (`_site/manifest.json`) for JamConnect-Rust.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Escape arbitrary text for safe interpolation into HTML content and attributes.
 */
export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Format a byte count into a human-readable string (B, KB, MB).
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Compute hex SHA-256 checksum of a Buffer or file.
 */
export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Build the structured release manifest object published at `/manifest.json`.
 */
export function buildManifest({
  version,
  tag,
  commit,
  builtAt,
  protocolVersion = 1,
  repoSlug = 'darzid/JamConnect-Rust',
  pagesUrl = 'https://darzid.github.io/JamConnect-Rust/',
  artifacts = [],
  recentTags = [],
}) {
  const normalizedPagesUrl = pagesUrl.endsWith('/') ? pagesUrl : `${pagesUrl}/`;
  const repoUrl = `https://github.com/${repoSlug}`;
  const releaseUrl = `${repoUrl}/releases/tag/${tag}`;

  return {
    name: 'JamConnect-Rust',
    version,
    tag,
    protocolVersion,
    commit,
    builtAt,
    repoUrl,
    releaseUrl,
    pagesUrl: normalizedPagesUrl,
    demoUrl: `${normalizedPagesUrl}demo/`,
    appsUrl: `${normalizedPagesUrl}apps/`,
    web: {
      latestEntryUrl: `${normalizedPagesUrl}web/latest/index.js`,
      versionedEntryUrl: `${normalizedPagesUrl}web/${tag}/index.js`,
      latestWasmGlueUrl: `${normalizedPagesUrl}web/latest/pkg/jamconnector_bindings_wasm.js`,
      latestWasmBinaryUrl: `${normalizedPagesUrl}web/latest/pkg/jamconnector_bindings_wasm_bg.wasm`,
      latestTypesUrl: `${normalizedPagesUrl}web/latest/index.d.ts`,
    },
    artifacts,
    recentTags,
  };
}

/**
 * Render the GitHub Pages landing HTML listing all release outputs and webapp usage snippets.
 */
export function renderPagesHtml(manifest) {
  const shortCommit = (manifest.commit || '').slice(0, 7) || 'unknown';
  const webTarball = manifest.artifacts.find((a) => a.kind === 'web-npm-tarball');

  const npmInstallSnippet = webTarball
    ? `npm install ${manifest.pagesUrl}${webTarball.path}`
    : `npm install ${manifest.pagesUrl}downloads/jamconnect-web-${manifest.tag}.tgz`;

  const browserSnippet = `<script type="module">
  import {
    initJamConnector,
    Permissions,
    registerJamConnectModal,
  } from '${manifest.web.latestEntryUrl}';

  const { JamConnector, getVersion } = await initJamConnector();
  console.log('JamConnector version:', getVersion());

  registerJamConnectModal();
  const host = JamConnector.createHost({
    displayName: 'Studio Host',
    appType: 'jam303',
  });
  console.log('Instance version:', host.getVersion());
</script>`;

  const artifactRows = manifest.artifacts
    .map(
      (a) => `
          <tr>
            <td><strong>${escapeHtml(a.label)}</strong><div class="muted">${escapeHtml(a.description)}</div></td>
            <td><code>${escapeHtml(a.platform)}</code></td>
            <td>${escapeHtml(formatBytes(a.sizeBytes))}</td>
            <td><code class="hash">${escapeHtml(a.sha256.slice(0, 16))}…</code></td>
            <td><a class="link-btn" href="./${escapeHtml(a.path)}">Download</a></td>
          </tr>`,
    )
    .join('');

  const recentTagItems =
    manifest.recentTags.length > 0
      ? manifest.recentTags
          .map(
            (t) =>
              `<li><a href="${escapeHtml(manifest.repoUrl)}/releases/tag/${escapeHtml(t)}">${escapeHtml(t)}</a></li>`,
          )
          .join('')
      : `<li><a href="${escapeHtml(manifest.releaseUrl)}">${escapeHtml(manifest.tag)}</a></li>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>JamConnect-Rust — Release ${escapeHtml(manifest.tag)}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #020617;
      --panel: #0f172a;
      --panel-2: #1e293b;
      --border: #334155;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #10b981;
      --accent-soft: rgba(16, 185, 129, 0.14);
      --blue: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      line-height: 1.55;
    }
    .wrap {
      max-width: 980px;
      margin: 0 auto;
      padding: 36px 20px 64px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      padding-bottom: 24px;
      border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0 0 6px; font-size: 2rem; letter-spacing: -0.02em; }
    h2 { margin: 28px 0 12px; font-size: 1.25rem; }
    h3 { margin: 0 0 8px; font-size: 1rem; }
    .subtitle { margin: 0; color: var(--muted); max-width: 620px; }
    .badges { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--panel);
    }
    .badge.accent {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: #6ee7b7;
    }
    .nav-links { display: flex; flex-wrap: wrap; gap: 10px; }
    .link-btn {
      display: inline-block;
      padding: 7px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--text);
      text-decoration: none;
      font-size: 13px;
      font-weight: 600;
    }
    .link-btn:hover { border-color: var(--accent); color: #fff; }
    .link-btn.primary { background: var(--accent); border-color: var(--accent); color: #020617; }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
      margin-top: 16px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 14px;
      margin-top: 14px;
    }
    pre {
      margin: 10px 0 0;
      padding: 14px;
      background: #020617;
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow-x: auto;
      font-size: 13px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.9em;
    }
    .muted { color: var(--muted); font-size: 13px; }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 8px;
      font-size: 14px;
    }
    th, td {
      text-align: left;
      padding: 10px 8px;
      border-bottom: 1px solid #1e293b;
      vertical-align: middle;
    }
    th { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
    .hash { color: var(--blue); }
    .live-box {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    button.action-btn {
      background: var(--accent);
      color: #020617;
      border: none;
      border-radius: 8px;
      padding: 8px 14px;
      font-weight: 700;
      cursor: pointer;
      font-size: 13px;
    }
    ul.tags {
      list-style: none;
      padding: 0;
      margin: 8px 0 0;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    ul.tags a {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 6px;
      background: var(--panel-2);
      color: var(--text);
      text-decoration: none;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
    }
    ul.tags a:hover { outline: 1px solid var(--accent); }
    .status-pill {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
    }
    .status-live { background: var(--accent-soft); color: #6ee7b7; border: 1px solid var(--accent); }
    .status-planned { background: #1e293b; color: var(--muted); border: 1px solid var(--border); }
    footer {
      margin-top: 36px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      color: var(--muted);
      font-size: 13px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 12px;
    }
    a { color: var(--blue); }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>JamConnect-Rust</h1>
        <p class="subtitle">
          Cross-platform peer-to-peer synchronized collaborative music framework built around a single Sans-IO Rust core (<code>JamConnector</code>).
        </p>
        <div class="badges">
          <span class="badge accent">Release ${escapeHtml(manifest.tag)}</span>
          <span class="badge">Wire Protocol v${escapeHtml(manifest.protocolVersion)}</span>
          <span class="badge">Commit <code>${escapeHtml(shortCommit)}</code></span>
          <span class="badge">Built ${escapeHtml(manifest.builtAt)}</span>
        </div>
      </div>
      <div class="nav-links">
        <a class="link-btn primary" href="./demo/">Launch Live Studio Demo</a>
        <a class="link-btn" href="./apps/">Migrated Apps</a>
        <a class="link-btn" href="${escapeHtml(manifest.releaseUrl)}">GitHub Release</a>
        <a class="link-btn" href="${escapeHtml(manifest.repoUrl)}">Repository</a>
        <a class="link-btn" href="./manifest.json">manifest.json</a>
      </div>
    </header>

    <section class="card">
      <div class="live-box">
        <div>
          <h3>Interactive 303 / 909 Studio Demo (Mobile &amp; Desktop Ready)</h3>
          <div class="muted">
            Test serverless WebRTC QR/text-blob sync, camera QR scanning over HTTPS, and real-time 303/909 audio directly from your phone or browser tabs at <a href="./demo/"><code>${escapeHtml(manifest.demoUrl)}</code></a>.
          </div>
        </div>
        <a class="link-btn primary" href="./demo/">Open Demo &rarr;</a>
      </div>
    </section>

    <section class="card">
      <div class="live-box">
        <div>
          <h3>JamConnect-Rust Apps (Jam303, Jam909, JamFM)</h3>
          <div class="muted">
            Launch the migrated full-featured JamConnect synth &amp; drum apps powered by <code>JamConnector</code> and <code>@jamconnect/web-client</code> at <a href="./apps/"><code>${escapeHtml(manifest.appsUrl)}</code></a>.
          </div>
        </div>
        <a class="link-btn" href="./apps/">Open Apps &rarr;</a>
      </div>
    </section>

    <section class="card">
      <div class="live-box">
        <div>
          <h3>Live Browser WASM Check</h3>
          <div id="live-status" class="muted">Click to load <code>./web/latest/index.js</code> in this browser and read <code>JamConnector</code>'s embedded version.</div>
        </div>
        <button id="verify-btn" class="action-btn" type="button">Load &amp; Verify WASM</button>
      </div>
    </section>

    <h2>Use the Web Package in Webapps</h2>
    <div class="card">
      <h3>Option 1 — Direct ES Module Import (No Bundler Required)</h3>
      <p class="muted">
        Import directly from GitHub Pages using either the rolling <code>latest</code> channel or the version-pinned URL (<code>${escapeHtml(manifest.web.versionedEntryUrl)}</code>).
      </p>
      <pre><code>${escapeHtml(browserSnippet)}</code></pre>
    </div>

    <div class="card">
      <h3>Option 2 — Install NPM Package Tarball (Vite / Webpack / TypeScript)</h3>
      <p class="muted">
        Install the self-contained <code>@jamconnect/web-client</code> tarball (includes compiled ESM JS, TypeScript declarations, and the WebAssembly binary).
      </p>
      <pre><code>${escapeHtml(npmInstallSnippet)}</code></pre>
    </div>

    <h2>Hosted Web Package Entrypoints</h2>
    <div class="card">
      <table>
        <thead>
          <tr>
            <th>Endpoint</th>
            <th>Path</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Web Client ESM (Latest)</td>
            <td><a href="./web/latest/index.js"><code>${escapeHtml(manifest.web.latestEntryUrl)}</code></a></td>
          </tr>
          <tr>
            <td>Web Client ESM (Pinned ${escapeHtml(manifest.tag)})</td>
            <td><a href="./web/${escapeHtml(manifest.tag)}/index.js"><code>${escapeHtml(manifest.web.versionedEntryUrl)}</code></a></td>
          </tr>
          <tr>
            <td>TypeScript Declarations</td>
            <td><a href="./web/latest/index.d.ts"><code>${escapeHtml(manifest.web.latestTypesUrl)}</code></a></td>
          </tr>
          <tr>
            <td>WASM JS Glue (<code>wasm-pack --target web</code>)</td>
            <td><a href="./web/latest/pkg/jamconnector_bindings_wasm.js"><code>${escapeHtml(manifest.web.latestWasmGlueUrl)}</code></a></td>
          </tr>
          <tr>
            <td>WASM Binary</td>
            <td><a href="./web/latest/pkg/jamconnector_bindings_wasm_bg.wasm"><code>${escapeHtml(manifest.web.latestWasmBinaryUrl)}</code></a></td>
          </tr>
        </tbody>
      </table>
    </div>

    <h2>Downloadable Release Artifacts (${escapeHtml(manifest.tag)})</h2>
    <div class="card">
      <table>
        <thead>
          <tr>
            <th>Artifact</th>
            <th>Target</th>
            <th>Size</th>
            <th>SHA-256</th>
            <th>Download</th>
          </tr>
        </thead>
        <tbody>${artifactRows}
        </tbody>
      </table>
    </div>

    <h2>Platform Coverage</h2>
    <div class="grid">
      <div class="card">
        <h3>Web / WASM <span class="status-pill status-live">Available</span></h3>
        <p class="muted"><code>@jamconnect/web-client</code> + <code>jamconnector-bindings-wasm</code> published on GitHub Pages and GitHub Releases.</p>
      </div>
      <div class="card">
        <h3>Windows (C++ / C#) <span class="status-pill status-planned">Phase 3</span></h3>
        <p class="muted">Native <code>jamconnector.dll</code>, C header, and .NET NuGet package will join this release page once Phase 3 lands.</p>
      </div>
      <div class="card">
        <h3>Android (Kotlin / Flutter) <span class="status-pill status-planned">Phase 4</span></h3>
        <p class="muted"><code>cargo-ndk</code> Android <code>.aar</code> and Flutter plugin packages will join this release page once Phase 4 lands.</p>
      </div>
    </div>

    <h2>Release History</h2>
    <div class="card">
      <ul class="tags">${recentTagItems}</ul>
    </div>

    <footer>
      <span>JamConnect-Rust ${escapeHtml(manifest.tag)}</span>
      <span><a href="${escapeHtml(manifest.repoUrl)}/releases">All GitHub Releases</a></span>
    </footer>
  </div>

  <script type="module">
    const statusEl = document.getElementById('live-status');
    const btn = document.getElementById('verify-btn');
    btn?.addEventListener('click', async () => {
      if (!statusEl) return;
      statusEl.textContent = 'Loading WebAssembly module...';
      try {
        const mod = await import('./web/latest/index.js');
        const wasm = await mod.initJamConnector();
        const ver = wasm.getVersion();
        statusEl.textContent = 'Loaded JamConnector WASM successfully — getVersion() returned v' + ver;
      } catch (err) {
        statusEl.textContent = 'Failed to load WASM module: ' + String(err);
      }
    });
  </script>
</body>
</html>
`;
}

function copyDirRecursive(src, dest, shouldSkip) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.gitignore') {
      continue;
    }
    const srcPath = path.join(src, entry.name);
    if (shouldSkip && shouldSkip(srcPath, entry)) {
      continue;
    }
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, shouldSkip);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function runCli() {
  const args = process.argv.slice(2);
  let version = '';
  let tag = '';
  let commit = process.env.GITHUB_SHA || 'local';
  let repoSlug = process.env.GITHUB_REPOSITORY || 'darzid/JamConnect-Rust';
  let pagesUrl = '';
  let webDistDir = path.join(process.cwd(), 'clients', 'web', 'dist');
  let demoDir = path.join(process.cwd(), 'clients', 'web', 'demo');
  let appsDir = path.join(process.cwd(), 'clients', 'web', 'apps');
  let wasmPkgDir = path.join(process.cwd(), 'clients', 'web', 'pkg');
  let artifactsDir = path.join(process.cwd(), 'release-artifacts');
  let outDir = path.join(process.cwd(), '_site');
  let recentTags = [];

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const next = args[i + 1];
    if (flag === '--version' && next) {
      version = next;
      i += 1;
    } else if (flag === '--tag' && next) {
      tag = next;
      i += 1;
    } else if (flag === '--commit' && next) {
      commit = next;
      i += 1;
    } else if (flag === '--repo' && next) {
      repoSlug = next;
      i += 1;
    } else if (flag === '--pages-url' && next) {
      pagesUrl = next;
      i += 1;
    } else if (flag === '--web-dist' && next) {
      webDistDir = path.resolve(next);
      i += 1;
    } else if (flag === '--demo-dir' && next) {
      demoDir = path.resolve(next);
      i += 1;
    } else if (flag === '--apps-dir' && next) {
      appsDir = path.resolve(next);
      i += 1;
    } else if (flag === '--wasm-pkg-dir' && next) {
      wasmPkgDir = path.resolve(next);
      i += 1;
    } else if (flag === '--artifacts-dir' && next) {
      artifactsDir = path.resolve(next);
      i += 1;
    } else if (flag === '--out-dir' && next) {
      outDir = path.resolve(next);
      i += 1;
    } else if (flag === '--recent-tags' && next) {
      recentTags = next
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    }
  }

  if (!version) {
    throw new Error('Missing required --version <MAJOR.MINOR.PATCH>');
  }
  if (!tag) {
    tag = `v${version}`;
  }
  if (!pagesUrl) {
    const [owner, repo] = repoSlug.split('/');
    pagesUrl = `https://${owner}.github.io/${repo}/`;
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');

  // Copy compiled Web/WASM distribution to /web/latest and /web/<tag>
  copyDirRecursive(webDistDir, path.join(outDir, 'web', 'latest'));
  copyDirRecursive(webDistDir, path.join(outDir, 'web', tag));

  // Copy interactive browser studio demo to /demo and matching WASM bundle to /pkg
  // so demo.mjs's `../pkg/jamconnector_bindings_wasm.js` import resolves identically to local dev.
  if (fs.existsSync(demoDir)) {
    copyDirRecursive(demoDir, path.join(outDir, 'demo'));
  }
  // Copy migrated JamConnect-Rust apps to /apps (skip raw .ts sources; keep compiled dist/, HTML, CSS, assets).
  if (fs.existsSync(appsDir)) {
    copyDirRecursive(appsDir, path.join(outDir, 'apps'), (_srcPath, entry) => {
      if (entry.isFile() && entry.name.endsWith('.ts')) {
        return true;
      }
      return false;
    });
  }
  const effectivePkgDir = fs.existsSync(wasmPkgDir) ? wasmPkgDir : path.join(webDistDir, 'pkg');
  if (fs.existsSync(effectivePkgDir)) {
    copyDirRecursive(effectivePkgDir, path.join(outDir, 'pkg'));
  }

  // Copy downloadable release archives to /downloads and record metadata
  const downloadsDir = path.join(outDir, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });

  const artifacts = [];
  if (fs.existsSync(artifactsDir)) {
    const files = fs.readdirSync(artifactsDir).sort();
    for (const fileName of files) {
      const fullPath = path.join(artifactsDir, fileName);
      if (!fs.statSync(fullPath).isFile()) {
        continue;
      }
      fs.copyFileSync(fullPath, path.join(downloadsDir, fileName));
      const buf = fs.readFileSync(fullPath);

      let kind = 'artifact';
      let label = fileName;
      let description = 'Release artifact';
      let platform = 'all';

      if (fileName.endsWith('.tgz')) {
        kind = 'web-npm-tarball';
        label = '@jamconnect/web-client (NPM Tarball)';
        description = 'Compiled ES modules, TypeScript declarations, Web Component UI, and WASM binary.';
        platform = 'web / wasm32';
      } else if (fileName.endsWith('.tar.gz')) {
        kind = 'wasm-bundle';
        label = 'jamconnector-bindings-wasm (Standalone WASM)';
        description = 'Standalone wasm-pack --target web output (JS glue, .d.ts, and .wasm binary).';
        platform = 'web / wasm32';
      } else if (fileName === 'SHA256SUMS.txt') {
        kind = 'checksums';
        label = 'SHA256SUMS.txt';
        description = 'SHA-256 verification checksums for all release archives.';
        platform = 'checksums';
      }

      artifacts.push({
        name: fileName,
        kind,
        label,
        description,
        platform,
        path: `downloads/${fileName}`,
        sizeBytes: buf.length,
        sha256: sha256Buffer(buf),
      });
    }
  }

  if (!recentTags.includes(tag)) {
    recentTags = [tag, ...recentTags];
  }

  const manifest = buildManifest({
    version,
    tag,
    commit,
    builtAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    protocolVersion: 1,
    repoSlug,
    pagesUrl,
    artifacts,
    recentTags: recentTags.slice(0, 15),
  });

  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(outDir, 'index.html'), renderPagesHtml(manifest), 'utf8');

  process.stdout.write(`Generated GitHub Pages site for ${tag} in ${outDir}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}

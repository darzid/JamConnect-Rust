#!/usr/bin/env node
/**
 * Release SemVer computation and workspace manifest stamping for JamConnect-Rust.
 *
 * Compatible with protected `main` branches: release versions are tracked via Git
 * tags (`vMAJOR.MINOR.PATCH`) and stamped into workspace manifests during the
 * release build rather than pushing bump commits directly to `main`.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

/**
 * Parse a strict `MAJOR.MINOR.PATCH` string (with optional leading `v`).
 * @param {string} raw
 * @returns {{ major: number, minor: number, patch: number } | null}
 */
export function parseSemVer(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Compare two SemVer objects. Returns -1, 0, or 1.
 */
export function compareSemVer(a, b) {
  if (a.major !== b.major) {
    return a.major < b.major ? -1 : 1;
  }
  if (a.minor !== b.minor) {
    return a.minor < b.minor ? -1 : 1;
  }
  if (a.patch !== b.patch) {
    return a.patch < b.patch ? -1 : 1;
  }
  return 0;
}

/**
 * Format a SemVer object as `MAJOR.MINOR.PATCH`.
 */
export function formatSemVer(v) {
  return `${v.major}.${v.minor}.${v.patch}`;
}

/**
 * Increment a SemVer object by `'patch'`, `'minor'`, or `'major'`.
 */
export function bumpSemVer(v, increment = 'patch') {
  switch (increment) {
    case 'major':
      return { major: v.major + 1, minor: 0, patch: 0 };
    case 'minor':
      return { major: v.major, minor: v.minor + 1, patch: 0 };
    case 'patch':
      return { major: v.major, minor: v.minor, patch: v.patch + 1 };
    default:
      throw new Error(`Invalid increment '${increment}': expected 'patch', 'minor', or 'major'`);
  }
}

/**
 * Extract `[workspace.package].version` from a root `Cargo.toml` string.
 */
export function extractWorkspaceVersion(cargoTomlText) {
  const lines = cargoTomlText.split(/\r?\n/);
  let inWorkspacePackage = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inWorkspacePackage = trimmed === '[workspace.package]';
      continue;
    }
    if (inWorkspacePackage) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
      if (m) {
        return m[1];
      }
    }
  }
  throw new Error('Could not find [workspace.package] version in Cargo.toml');
}

/**
 * Compute the next SemVer release version and Git tag (`vMAJOR.MINOR.PATCH`).
 *
 * Rules:
 * - If `HEAD` already has a valid `vX.Y.Z` tag and `forceBump` is false, reuse it
 *   (`alreadyTagged: true`) so re-runs on the same commit remain idempotent.
 * - If no valid `vX.Y.Z` tags exist yet: use `baseVersion` for `'patch'`, or bump
 *   `baseVersion` when `'minor'` / `'major'` was explicitly requested.
 * - If tags exist: if `baseVersion` in `Cargo.toml` is strictly higher than the
 *   highest existing tag and `increment === 'patch'`, adopt `baseVersion` directly
 *   (honoring intentional Cargo.toml minor/major bumps); otherwise increment the
 *   higher of `(highestTag, baseVersion)` by `increment`.
 */
export function computeNextReleaseVersion({
  baseVersion,
  existingTags = [],
  headTags = [],
  increment = 'patch',
  forceBump = false,
}) {
  const parsedBase = parseSemVer(baseVersion);
  if (!parsedBase) {
    throw new Error(`Invalid baseVersion '${baseVersion}'`);
  }

  if (!forceBump) {
    const parsedHead = headTags
      .map((t) => ({ tag: t.trim(), semver: parseSemVer(t) }))
      .filter((item) => item.semver !== null)
      .sort((a, b) => compareSemVer(b.semver, a.semver));
    if (parsedHead.length > 0) {
      const top = parsedHead[0];
      return {
        version: formatSemVer(top.semver),
        tag: `v${formatSemVer(top.semver)}`,
        alreadyTagged: true,
      };
    }
  }

  const parsedTags = existingTags
    .map((t) => parseSemVer(t))
    .filter((v) => v !== null)
    .sort(compareSemVer);

  let next;
  if (parsedTags.length === 0) {
    next = increment === 'patch' ? parsedBase : bumpSemVer(parsedBase, increment);
  } else {
    const highestTag = parsedTags[parsedTags.length - 1];
    if (compareSemVer(parsedBase, highestTag) > 0 && increment === 'patch') {
      next = parsedBase;
    } else {
      const floor = compareSemVer(parsedBase, highestTag) > 0 ? parsedBase : highestTag;
      next = bumpSemVer(floor, increment);
    }
  }

  const version = formatSemVer(next);
  return {
    version,
    tag: `v${version}`,
    alreadyTagged: false,
  };
}

/**
 * Update `[workspace.package].version` in `Cargo.toml` and `"version"` in `package.json`.
 */
export function applyVersionToManifests({ cargoTomlText, packageJsonText, version }) {
  if (!parseSemVer(version)) {
    throw new Error(`Invalid SemVer '${version}'`);
  }

  const lineEnding = cargoTomlText.includes('\r\n') ? '\r\n' : '\n';
  const lines = cargoTomlText.split(/\r?\n/);
  let inWorkspacePackage = false;
  let replacedCargo = false;
  const updatedCargoLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inWorkspacePackage = trimmed === '[workspace.package]';
      return line;
    }
    if (inWorkspacePackage && !replacedCargo && /^version\s*=\s*"[^"]+"/.test(trimmed)) {
      replacedCargo = true;
      return line.replace(/version\s*=\s*"[^"]+"/, `version = "${version}"`);
    }
    return line;
  });

  if (!replacedCargo) {
    throw new Error('Failed to update [workspace.package] version in Cargo.toml');
  }

  const pkg = JSON.parse(packageJsonText);
  pkg.version = version;
  const updatedPackageJsonText = `${JSON.stringify(pkg, null, 2)}\n`;

  return {
    cargoTomlText: updatedCargoLines.join(lineEnding),
    packageJsonText: updatedPackageJsonText,
  };
}

/**
 * Extract relative member paths from `[workspace].members` in `Cargo.toml`.
 */
export function extractWorkspaceMembers(cargoTomlText) {
  const match = /\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/.exec(cargoTomlText);
  if (!match) {
    return [];
  }
  const members = [];
  for (const m of match[1].matchAll(/"([^"]+)"/g)) {
    members.push(m[1]);
  }
  return members;
}

/**
 * Update `version = "..."` inside `Cargo.lock` ONLY for local workspace packages
 * (matching `workspacePackageNames` and having no `source =` line).
 *
 * Works completely offline on cold CI runners without touching external crate pins.
 */
export function applyVersionToCargoLock({ cargoLockText, workspacePackageNames, version }) {
  if (!parseSemVer(version)) {
    throw new Error(`Invalid SemVer '${version}'`);
  }
  const names = new Set(workspacePackageNames);
  const lineEnding = cargoLockText.includes('\r\n') ? '\r\n' : '\n';
  const blocks = cargoLockText.split(/\r?\n(?=\[\[package\]\])/);
  const updatedNames = new Set();

  const updatedBlocks = blocks.map((block) => {
    if (!block.startsWith('[[package]]')) {
      return block;
    }
    const nameMatch = /^name\s*=\s*"([^"]+)"/m.exec(block);
    if (!nameMatch || !names.has(nameMatch[1])) {
      return block;
    }
    if (/^source\s*=/m.test(block)) {
      return block;
    }
    updatedNames.add(nameMatch[1]);
    return block.replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`);
  });

  for (const expectedName of names) {
    if (!updatedNames.has(expectedName)) {
      throw new Error(`Workspace package '${expectedName}' was not found in Cargo.lock`);
    }
  }

  return updatedBlocks.join(lineEnding);
}

function readWorkspacePackageNames(repoRoot, cargoTomlText) {
  const memberPaths = extractWorkspaceMembers(cargoTomlText);
  const names = [];
  for (const relPath of memberPaths) {
    const memberCargoPath = path.join(repoRoot, relPath, 'Cargo.toml');
    const text = fs.readFileSync(memberCargoPath, 'utf8');
    const match = /\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m.exec(text);
    if (match) {
      names.push(match[1]);
    }
  }
  return names;
}

function readGitLines(args, cwd) {
  const out = execFileSync('git', args, { cwd, encoding: 'utf8' });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function runCli() {
  const [command, ...rest] = process.argv.slice(2);
  const repoRoot = process.cwd();

  if (command === 'compute') {
    let increment = 'patch';
    let forceBump = false;
    let githubOutputPath = null;

    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--increment' && rest[i + 1]) {
        increment = rest[++i];
      } else if (rest[i] === '--force-bump') {
        forceBump = true;
      } else if (rest[i] === '--github-output' && rest[i + 1]) {
        githubOutputPath = rest[++i];
      }
    }

    const cargoTomlText = fs.readFileSync(path.join(repoRoot, 'Cargo.toml'), 'utf8');
    const baseVersion = extractWorkspaceVersion(cargoTomlText);
    const existingTags = readGitLines(['tag', '-l', 'v*'], repoRoot);
    const headTags = readGitLines(['tag', '--points-at', 'HEAD', '--list', 'v*'], repoRoot);

    const result = computeNextReleaseVersion({
      baseVersion,
      existingTags,
      headTags,
      increment,
      forceBump,
    });

    if (githubOutputPath) {
      const outputLines = [
        `version=${result.version}`,
        `tag=${result.tag}`,
        `already_tagged=${result.alreadyTagged ? 'true' : 'false'}`,
      ];
      fs.appendFileSync(githubOutputPath, `${outputLines.join('\n')}\n`, 'utf8');
    }

    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (command === 'apply') {
    const version = rest[0];
    if (!version || !parseSemVer(version)) {
      throw new Error('Usage: node scripts/release-version.mjs apply <MAJOR.MINOR.PATCH>');
    }
    const skipLockUpdate = rest.includes('--no-lock-update');

    const cargoPath = path.join(repoRoot, 'Cargo.toml');
    const lockPath = path.join(repoRoot, 'Cargo.lock');
    const pkgPath = path.join(repoRoot, 'clients', 'web', 'package.json');
    const originalCargoToml = fs.readFileSync(cargoPath, 'utf8');

    const updated = applyVersionToManifests({
      cargoTomlText: originalCargoToml,
      packageJsonText: fs.readFileSync(pkgPath, 'utf8'),
      version,
    });

    fs.writeFileSync(cargoPath, updated.cargoTomlText, 'utf8');
    fs.writeFileSync(pkgPath, updated.packageJsonText, 'utf8');

    if (!skipLockUpdate && fs.existsSync(lockPath)) {
      const workspacePackageNames = readWorkspacePackageNames(repoRoot, originalCargoToml);
      const updatedLock = applyVersionToCargoLock({
        cargoLockText: fs.readFileSync(lockPath, 'utf8'),
        workspacePackageNames,
        version,
      });
      fs.writeFileSync(lockPath, updatedLock, 'utf8');
    }
    process.stdout.write(`Applied version ${version} to workspace manifests and Cargo.lock.\n`);
    return;
  }

  throw new Error(
    'Usage:\n' +
      '  node scripts/release-version.mjs compute [--increment patch|minor|major] [--force-bump] [--github-output <file>]\n' +
      '  node scripts/release-version.mjs apply <MAJOR.MINOR.PATCH> [--no-lock-update]',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}

// SPDX-License-Identifier: MIT
// scripts/pack-workspace.mjs
//
// Single source of truth for packing publishable workspace packages with rewritten `workspace:`
// and `catalog:` ranges (Issue #130, NFR-2).
//
// Why this exists instead of raw `npm pack` or `bun pm pack`:
//   1. `@changesets/cli` 3.x falls back to `npm publish` in a Bun workspace, and `npm` does not
//      rewrite `workspace:` or `catalog:` protocol specifiers — consumers hit `EUNSUPPORTEDPROTOCOL`
//      on install.
//   2. `bun pm pack` in Bun 1.3.14 resolves `workspace:` ranges from `bun.lock` rather than from
//      the live `packages/*/package.json` files, and `bun install` does not refresh workspace
//      versions in `bun.lock` after `changeset version` bumps `package.json` alone — so `bun pm
//      pack` silently ships stale ranges (e.g. `^0.0.0` inside `0.1.0` tarballs).
//
// Staging each package into a throwaway directory, rewriting its manifest directly from the live
// `packages/*/package.json` files and root catalog, and packing with `npm pack --ignore-scripts`
// guarantees:
//   - live workspace versions are always emitted (never stale lockfile metadata);
//   - the working tree is never mutated;
//   - tarballs remain byte-identical across clean builds (NFR-12, npm's normalized tar headers);
//   - the produced `.tgz` is read back from disk and verified free of `workspace:` and `catalog:`.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {gunzipSync} from 'node:zlib';

export const MANIFEST_DEP_SECTIONS = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
  'devDependencies',
];

/**
 * Reads the workspace root catalog(s) and every `packages/*` manifest directly from disk.
 */
export function collectWorkspaceInfo(repoRoot) {
  const rootManifest = JSON.parse(
    readFileSync(join(repoRoot, 'package.json'), 'utf8'),
  );
  const workspaces = rootManifest.workspaces ?? {};
  const catalog = workspaces.catalog ?? rootManifest.catalog ?? {};
  const catalogs = workspaces.catalogs ?? rootManifest.catalogs ?? {};

  const packagesDir = join(repoRoot, 'packages');
  const packages = [];
  const versions = new Map();

  for (const entry of readdirSync(packagesDir, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    const dir = join(packagesDir, entry.name);
    const manifestPath = join(dir, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    packages.push({
      dir,
      dirName: entry.name,
      name: manifest.name,
      version: manifest.version,
      private: manifest.private === true,
      manifest,
    });
    if (
      typeof manifest.name === 'string' &&
      typeof manifest.version === 'string'
    ) {
      versions.set(manifest.name, manifest.version);
    }
  }

  packages.sort((a, b) => a.dirName.localeCompare(b.dirName));
  return {
    rootManifest,
    catalog,
    catalogs,
    packages,
    publishable: packages.filter(pkg => !pkg.private),
    versions,
  };
}

/**
 * Rewrites a `workspace:` range against the target workspace package's live `version`.
 */
export function resolveWorkspaceSpec(depName, spec, versions) {
  const targetVersion = versions.get(depName);
  assert.ok(
    typeof targetVersion === 'string' && targetVersion.length > 0,
    `Cannot resolve ${JSON.stringify(spec)} for "${depName}": package not found in workspace`,
  );
  const tail = spec.slice('workspace:'.length);
  if (tail === '*') return targetVersion;
  if (tail === '^') return `^${targetVersion}`;
  if (tail === '~') return `~${targetVersion}`;
  assert.ok(
    tail.length > 0,
    `Invalid empty workspace protocol specifier for "${depName}": ${JSON.stringify(spec)}`,
  );
  return tail;
}

/**
 * Rewrites a `catalog:` specifier against the root workspace catalog(s).
 */
export function resolveCatalogSpec(depName, spec, catalog, catalogs) {
  const catalogName = spec.slice('catalog:'.length);
  const source =
    catalogName === '' || catalogName === 'default'
      ? catalog
      : catalogs?.[catalogName];
  const resolved = source?.[depName];
  assert.ok(
    typeof resolved === 'string' && resolved.length > 0,
    `Cannot resolve ${JSON.stringify(spec)} for "${depName}": not found in workspace catalog`,
  );
  return resolved;
}

/**
 * Returns a publish-ready copy of `manifest` with every `workspace:` and `catalog:` specifier
 * rewritten from live workspace metadata.
 */
export function rewriteManifestForPublish(manifest, workspaceInfo) {
  const rewritten = structuredClone(manifest);
  for (const section of MANIFEST_DEP_SECTIONS) {
    const deps = rewritten[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const [depName, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string') continue;
      if (spec.startsWith('workspace:')) {
        deps[depName] = resolveWorkspaceSpec(
          depName,
          spec,
          workspaceInfo.versions,
        );
      } else if (spec.startsWith('catalog:')) {
        deps[depName] = resolveCatalogSpec(
          depName,
          spec,
          workspaceInfo.catalog,
          workspaceInfo.catalogs,
        );
      }
    }
  }
  return rewritten;
}

/**
 * Reads and parses `package/package.json` directly out of a `.tgz` archive without spawning `tar`.
 */
export function readTarballManifest(tgzPath) {
  const tar = gunzipSync(readFileSync(tgzPath));
  let offset = 0;
  let overridePath = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;

    const nameField = header
      .subarray(0, 100)
      .toString('utf8')
      .replace(/\0.*$/, '');
    const prefixField = header
      .subarray(345, 500)
      .toString('utf8')
      .replace(/\0.*$/, '');
    const sizeOctal = header
      .subarray(124, 136)
      .toString('utf8')
      .replace(/\0.*$/, '')
      .trim();
    const typeFlag = String.fromCharCode(header[156]);
    const size = sizeOctal === '' ? 0 : Number.parseInt(sizeOctal, 8);
    const bodyStart = offset + 512;
    const bodyEnd = bodyStart + size;

    if (typeFlag === 'x') {
      const pax = tar.subarray(bodyStart, bodyEnd).toString('utf8');
      const match = /^\d+ path=(.+)$/m.exec(pax);
      overridePath = match ? match[1] : null;
    } else if (typeFlag === 'L') {
      overridePath = tar
        .subarray(bodyStart, bodyEnd)
        .toString('utf8')
        .replace(/\0.*$/, '');
    } else {
      const fullName =
        overridePath ??
        (prefixField ? `${prefixField}/${nameField}` : nameField);
      overridePath = null;
      if (fullName.replace(/^\.\//, '') === 'package/package.json') {
        return JSON.parse(tar.subarray(bodyStart, bodyEnd).toString('utf8'));
      }
    }

    offset = bodyStart + Math.ceil(size / 512) * 512;
  }

  throw new Error(`Tarball ${tgzPath} does not contain package/package.json`);
}

/**
 * Verifies a packed manifest carries no raw `workspace:` or `catalog:` specifiers and matches
 * the expected rewritten dependency sections.
 */
export function assertPublishableManifest(
  packedManifest,
  expectedManifest,
  pkgLabel = packedManifest?.name ?? '<unknown>',
) {
  for (const section of MANIFEST_DEP_SECTIONS) {
    const deps = packedManifest[section];
    if (deps && typeof deps === 'object') {
      for (const [depName, spec] of Object.entries(deps)) {
        if (typeof spec !== 'string') continue;
        assert.ok(
          !spec.startsWith('workspace:'),
          `${pkgLabel}: packed ${section}["${depName}"] still uses workspace protocol (${JSON.stringify(spec)})`,
        );
        assert.ok(
          !spec.startsWith('catalog:'),
          `${pkgLabel}: packed ${section}["${depName}"] still uses catalog protocol (${JSON.stringify(spec)})`,
        );
      }
    }
    if (expectedManifest) {
      assert.deepEqual(
        packedManifest[section],
        expectedManifest[section],
        `${pkgLabel}: packed ${section} does not match expected rewritten manifest`,
      );
    }
  }
}

/**
 * Parses the filename emitted by `npm pack --json` across npm v10/11 (array) and v12+ (object).
 */
export function parseNpmPackFilename(stdout) {
  const parsed = JSON.parse(stdout);
  if (Array.isArray(parsed) && typeof parsed[0]?.filename === 'string') {
    return basename(parsed[0].filename);
  }
  if (parsed && typeof parsed === 'object') {
    if (typeof parsed.filename === 'string') return basename(parsed.filename);
    const first = Object.values(parsed)[0];
    if (
      first &&
      typeof first === 'object' &&
      typeof first.filename === 'string'
    ) {
      return basename(first.filename);
    }
  }
  throw new Error(
    `Unable to determine tarball filename from npm pack output:\n${stdout}`,
  );
}

/**
 * Stages `pkgDir` in a throwaway directory with rewritten `package.json`, packs it with
 * `npm pack --ignore-scripts` into `outDir`, and verifies the resulting `.tgz` manifest.
 */
export function packWorkspacePackage(
  repoRoot,
  pkgDir,
  outDir,
  workspaceInfo = collectWorkspaceInfo(repoRoot),
) {
  const sourceManifest = JSON.parse(
    readFileSync(join(pkgDir, 'package.json'), 'utf8'),
  );
  const rewritten = rewriteManifestForPublish(sourceManifest, workspaceInfo);

  mkdirSync(outDir, {recursive: true});
  const stageDir = mkdtempSync(join(tmpdir(), 'dexpace-pack-stage-'));
  try {
    cpSync(pkgDir, stageDir, {
      recursive: true,
      filter: src => {
        const name = basename(src);
        return name !== 'node_modules' && !name.endsWith('.tsbuildinfo');
      },
    });
    writeFileSync(
      join(stageDir, 'package.json'),
      `${JSON.stringify(rewritten, null, 2)}\n`,
    );

    const stdout = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--pack-destination', outDir, '--json'],
      {cwd: stageDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']},
    );
    const filename = parseNpmPackFilename(stdout);
    const tarballPath = join(outDir, filename);
    const packedManifest = readTarballManifest(tarballPath);
    assertPublishableManifest(packedManifest, rewritten, sourceManifest.name);

    const bytes = readFileSync(tarballPath);
    return {
      name: sourceManifest.name,
      version: sourceManifest.version,
      filename,
      tarballPath,
      manifest: packedManifest,
      shasum: createHash('sha1').update(bytes).digest('hex'),
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      sha256Integrity: `sha256-${createHash('sha256').update(bytes).digest('base64')}`,
    };
  } finally {
    rmSync(stageDir, {recursive: true, force: true});
  }
}

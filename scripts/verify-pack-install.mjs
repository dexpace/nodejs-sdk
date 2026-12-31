// SPDX-License-Identifier: MIT
// scripts/verify-pack-install.mjs
//
// Release-packaging gate (Issue #130, NFR-2):
//   1. Packs all publishable workspace packages through `scripts/pack-workspace.mjs` — the exact
//      packer `scripts/publish-packages.mjs` runs on release — asserting zero `workspace:` or
//      `catalog:` specifiers survive inside any packed tarball.
//   2. Serves the packed tarballs (plus the workspace's installed external runtime/peer
//      dependencies so the gate is 100% offline and deterministic) from an ephemeral localhost npm
//      registry.
//   3. Installs the packages via real `npm install` (strict peer resolution — no `--force`, no
//      `--legacy-peer-deps`, no `overrides`) into a throwaway empty project outside the repo.
//   4. Asserts every publishable package (including transitive `@dexpace/transport-shared`) lands
//      in `node_modules`, `@dexpace/core` is installed once with zero nested copies (dual-package
//      hazard), and plain `node` imports and exercises all nine packages.
import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import http from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  collectWorkspaceInfo,
  packWorkspacePackage,
  parseNpmPackFilename,
  readTarballManifest,
} from './pack-workspace.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function spawnAsync(cmd, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    const child = spawn(cmd, args, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => chunks.push(chunk));
    child.on('error', rejectPromise);
    child.on('close', (code, signal) => {
      const output = Buffer.concat(chunks).toString('utf8');
      if (code === 0) resolvePromise(output);
      else {
        rejectPromise(
          new Error(
            `${cmd} ${args.join(' ')} failed (exit ${String(code)}, signal ${String(signal)}):\n${output}`,
          ),
        );
      }
    });
  });
}

/**
 * Registers a `.tgz` archive in our in-memory local registry store (keyed by package name and
 * version), reading metadata straight from the tarball's `package/package.json`.
 */
export function registerTarball(registry, tgzPath) {
  const bytes = readFileSync(tgzPath);
  const manifest = readTarballManifest(tgzPath);
  const filename = `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`;
  const shasum = createHash('sha1').update(bytes).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

  registry.tarballs.set(filename, bytes);
  let pkgRecord = registry.packages.get(manifest.name);
  if (!pkgRecord) {
    pkgRecord = {
      name: manifest.name,
      versions: new Map(),
      latest: manifest.version,
    };
    registry.packages.set(manifest.name, pkgRecord);
  }
  pkgRecord.versions.set(manifest.version, {
    manifest,
    filename,
    shasum,
    integrity,
  });
  pkgRecord.latest = manifest.version;
}

/**
 * Starts an ephemeral localhost HTTP npm registry serving the registered tarballs and packuments.
 */
export async function startLocalRegistry(registry) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (urlPath.startsWith('/-/')) {
      const file = urlPath.slice(3);
      const buf = registry.tarballs.get(file);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {'content-type': 'application/octet-stream'});
      res.end(buf);
      return;
    }

    const pkgName = urlPath.slice(1);
    const record = registry.packages.get(pkgName);
    if (!record) {
      res.writeHead(404, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: `Not found: ${pkgName}`}));
      return;
    }

    const {port} = server.address();
    const versions = {};
    for (const [ver, entry] of record.versions) {
      versions[ver] = {
        ...entry.manifest,
        dist: {
          tarball: `http://127.0.0.1:${String(port)}/-/${entry.filename}`,
          shasum: entry.shasum,
          integrity: entry.integrity,
        },
      };
    }
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(
      JSON.stringify({
        name: record.name,
        'dist-tags': {latest: record.latest},
        versions,
      }),
    );
  });

  await new Promise(resolveListen =>
    server.listen(0, '127.0.0.1', resolveListen),
  );
  const {port} = server.address();
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () => new Promise(resolveClose => server.close(resolveClose)),
  };
}

/**
 * Walks and packs external runtime + required peer dependencies from the local workspace
 * `node_modules` so `npm install` runs 100% offline.
 */
function packExternalDependencies(
  repoRoot,
  packedWorkspacePkgs,
  workspaceInfo,
  outDir,
  registry,
) {
  const queue = [];
  const requiredExternalPeers = new Set();

  for (const packed of packedWorkspacePkgs) {
    const pkg = workspaceInfo.publishable.find(p => p.name === packed.name);
    const fromFile = join(pkg.dir, 'package.json');
    for (const depName of Object.keys(packed.manifest.dependencies ?? {})) {
      if (!workspaceInfo.versions.has(depName)) {
        queue.push({depName, fromFile});
      }
    }
    for (const depName of Object.keys(packed.manifest.peerDependencies ?? {})) {
      if (workspaceInfo.versions.has(depName)) continue;
      const isOptional =
        packed.manifest.peerDependenciesMeta?.[depName]?.optional === true;
      if (!isOptional) {
        requiredExternalPeers.add(depName);
        queue.push({depName, fromFile});
      }
    }
  }

  const packedDirs = new Set();
  const rootFrom = join(repoRoot, 'package.json');
  while (queue.length > 0) {
    const {depName, fromFile} = queue.shift();
    let pkgJsonPath;
    try {
      pkgJsonPath = createRequire(fromFile).resolve(`${depName}/package.json`);
    } catch {
      pkgJsonPath = createRequire(rootFrom).resolve(`${depName}/package.json`);
    }
    const depDir = dirname(pkgJsonPath);
    if (packedDirs.has(depDir)) continue;
    packedDirs.add(depDir);

    const depManifest = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const stdout = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--pack-destination', outDir, '--json'],
      {cwd: depDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']},
    );
    const filename = parseNpmPackFilename(stdout);
    registerTarball(registry, join(outDir, filename));

    for (const transitive of Object.keys(depManifest.dependencies ?? {})) {
      queue.push({depName: transitive, fromFile: pkgJsonPath});
    }
  }

  return [...requiredExternalPeers].sort();
}

/**
 * Counts every installation of `targetPkg` inside `nodeModulesDir` (including nested trees) to
 * catch dual-package duplication of `@dexpace/core`.
 */
function countInstallations(nodeModulesDir, targetPkg) {
  let count = 0;
  const walk = nmDir => {
    if (!existsSync(nmDir)) return;
    for (const entry of readdirSync(nmDir, {withFileTypes: true})) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.bin') continue;
      if (entry.name.startsWith('@')) {
        const scopeDir = join(nmDir, entry.name);
        for (const scoped of readdirSync(scopeDir, {withFileTypes: true})) {
          if (!scoped.isDirectory()) continue;
          const pkgName = `${entry.name}/${scoped.name}`;
          const pkgDir = join(scopeDir, scoped.name);
          if (pkgName === targetPkg) count++;
          walk(join(pkgDir, 'node_modules'));
        }
      } else {
        const pkgDir = join(nmDir, entry.name);
        if (entry.name === targetPkg) count++;
        walk(join(pkgDir, 'node_modules'));
      }
    }
  };
  walk(nodeModulesDir);
  return count;
}

const CONSUMER_SMOKE_SCRIPT = `
import assert from 'node:assert/strict';
import {absent, Headers, present, Status} from '@dexpace/core';
import {fileBody} from '@dexpace/body-file';
import {jsonSerde} from '@dexpace/codec-json';
import {createDebugLogger} from '@dexpace/logging-debug';
import {createPinoLogger} from '@dexpace/logging-pino';
import {pageItems$, pages$, sseEvents$, typedSse$} from '@dexpace/rx';
import {degradeInboundHeaders, mapOutboundHeaders} from '@dexpace/transport-shared';
import {fetchTransport} from '@dexpace/transport-fetch';
import {undiciTransport} from '@dexpace/transport-undici';

assert.equal(Status.of(200).code, 200);
assert.equal(fileBody('package.json').kind, 'file');

// Cross-package Tristate symbol identity: proves one shared @dexpace/core instance.
const serde = jsonSerde();
assert.equal(
  serde.serializer.serializeToString({omit: absent(), keep: present('ok')}),
  '{"keep":"ok"}',
);

const debugLines = [];
const debugLogger = createDebugLogger(
  Object.assign((_fmt, ...args) => debugLines.push(args.join(' ')), {enabled: true}),
);
debugLogger.atLevel('info').event('pack.debug').emit();
assert.equal(debugLines.length, 1);

const pinoEvents = [];
const pinoLogger = createPinoLogger({
  isLevelEnabled: () => true,
  error: obj => pinoEvents.push(obj),
  warn: obj => pinoEvents.push(obj),
  info: obj => pinoEvents.push(obj),
  debug: obj => pinoEvents.push(obj),
  trace: obj => pinoEvents.push(obj),
});
pinoLogger.atLevel('info').event('pack.pino').emit();
assert.equal(pinoEvents.length, 1);

assert.equal(typeof sseEvents$, 'function');
assert.equal(typeof typedSse$, 'function');
assert.equal(typeof pageItems$, 'function');
assert.equal(typeof pages$, 'function');

const outbound = mapOutboundHeaders(
  Headers.newBuilder().set('Content-Length', '5').set('X-Test', '1').build(),
  ['content-length'],
);
assert.ok(outbound.dropped.includes('content-length'));
assert.equal(
  degradeInboundHeaders([['Content-Type', 'text/plain']]).headers.get('content-type'),
  'text/plain',
);

for (const transport of [fetchTransport(), undiciTransport()]) {
  assert.equal(typeof transport.send, 'function');
  await transport.close();
}

const expectedPackages = JSON.parse(process.env.EXPECTED_DEXPACE_PACKAGES);
for (const pkgName of expectedPackages) {
  const mod = await import(pkgName);
  assert.ok(Object.keys(mod).length > 0, pkgName + ' exported nothing');
}

console.log('consumer-smoke: imported and exercised ' + String(expectedPackages.length) + ' packages');
`;

export async function verifyPackInstall(repoRoot = REPO_ROOT) {
  assert.equal(
    spawnSync('npm', ['--version'], {stdio: 'ignore'}).status,
    0,
    'verify-pack-install: `npm` is not on PATH',
  );

  const workspaceInfo = collectWorkspaceInfo(repoRoot);
  assert.ok(
    workspaceInfo.publishable.length > 0,
    'verify-pack-install: no publishable packages found under packages/',
  );

  const workDir = mkdtempSync(join(tmpdir(), 'dexpace-pack-install-'));
  const tarballsDir = join(workDir, 'tarballs');
  const consumerDir = join(workDir, 'consumer');
  const cacheDir = join(workDir, 'npm-cache');
  mkdirSync(tarballsDir, {recursive: true});
  mkdirSync(consumerDir, {recursive: true});

  const registry = {tarballs: new Map(), packages: new Map()};
  let server = null;

  try {
    const packedWorkspacePkgs = workspaceInfo.publishable.map(pkg => {
      const packed = packWorkspacePackage(
        repoRoot,
        pkg.dir,
        tarballsDir,
        workspaceInfo,
      );
      registerTarball(registry, packed.tarballPath);
      return packed;
    });

    const requiredExternalPeers = packExternalDependencies(
      repoRoot,
      packedWorkspacePkgs,
      workspaceInfo,
      tarballsDir,
      registry,
    );

    server = await startLocalRegistry(registry);

    writeFileSync(
      join(consumerDir, 'package.json'),
      `${JSON.stringify(
        {name: 'dexpace-pack-install-consumer', private: true, type: 'module'},
        null,
        2,
      )}\n`,
    );

    // Omit internal runtime dependencies (`@dexpace/transport-shared`) from the explicit install
    // list so `npm install` must resolve them transitively from the transport tarballs' manifests.
    const internalRuntimeDeps = new Set();
    for (const packed of packedWorkspacePkgs) {
      for (const depName of Object.keys(packed.manifest.dependencies ?? {})) {
        if (workspaceInfo.versions.has(depName))
          internalRuntimeDeps.add(depName);
      }
    }
    const directSpecs = [
      ...workspaceInfo.publishable
        .map(pkg => pkg.name)
        .filter(name => !internalRuntimeDeps.has(name)),
      ...requiredExternalPeers,
    ];

    await spawnAsync(
      'npm',
      [
        'install',
        `--registry=${server.url}`,
        `--cache=${cacheDir}`,
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        ...directSpecs,
      ],
      {cwd: consumerDir},
    );

    const nmDir = join(consumerDir, 'node_modules');
    for (const pkg of workspaceInfo.publishable) {
      const installedManifest = join(
        nmDir,
        ...pkg.name.split('/'),
        'package.json',
      );
      assert.ok(
        existsSync(installedManifest),
        `verify-pack-install: ${pkg.name} was not installed into consumer/node_modules`,
      );
    }

    const coreCopies = countInstallations(nmDir, '@dexpace/core');
    assert.equal(
      coreCopies,
      1,
      `verify-pack-install: expected exactly 1 copy of @dexpace/core in consumer/node_modules, found ${String(coreCopies)}`,
    );

    const smokeFile = join(consumerDir, 'smoke.mjs');
    writeFileSync(smokeFile, CONSUMER_SMOKE_SCRIPT);
    execFileSync(process.execPath, [smokeFile], {
      cwd: consumerDir,
      env: {
        ...process.env,
        EXPECTED_DEXPACE_PACKAGES: JSON.stringify(
          workspaceInfo.publishable.map(pkg => pkg.name),
        ),
      },
      stdio: 'pipe',
    });

    process.stdout.write(
      `verify-pack-install: OK — packed, installed offline via npm, and imported all ${String(workspaceInfo.publishable.length)} publishable packages in an empty project\n`,
    );
  } finally {
    if (server) await server.close();
    rmSync(workDir, {recursive: true, force: true});
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await verifyPackInstall();
}

// SPDX-License-Identifier: MIT
// scripts/pack-workspace.test.mjs
// Exercises: NFR-2 / Issue #130 (published adapter packages carry rewritten semver ranges instead
// of `workspace:` or `catalog:`, tolerate core patch releases via `workspace:^`, and install
// cleanly under npm).
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  assertPublishableManifest,
  packWorkspacePackage,
  parseNpmPackFilename,
  readTarballManifest,
  rewriteManifestForPublish,
} from './pack-workspace.mjs';
import {buildLocalPublishPlan} from './publish-packages.mjs';
import {registerTarball, startLocalRegistry} from './verify-pack-install.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLISH_SCRIPT = join(REPO_ROOT, 'scripts', 'publish-packages.mjs');

function runNpmInstall(args, cwd) {
  return new Promise(resolvePromise => {
    const chunks = [];
    const child = spawn('npm', ['install', ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => chunks.push(chunk));
    child.on('close', code => {
      resolvePromise({
        status: code,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

function createFixtureWorkspace(version = '0.1.0', coreVersion = version) {
  const dir = mkdtempSync(join(tmpdir(), 'dexpace-pack-test-'));
  mkdirSync(join(dir, 'packages', 'core', 'dist'), {recursive: true});
  mkdirSync(join(dir, 'packages', 'shared', 'dist'), {recursive: true});
  mkdirSync(join(dir, 'packages', 'adapter', 'dist'), {recursive: true});

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'fixture-ws',
        private: true,
        workspaces: {
          packages: ['packages/*'],
          catalog: {typescript: '^5.8'},
        },
      },
      null,
      2,
    ),
  );
  // Write a deliberately stale lockfile pinning 0.0.0 to prove packing ignores stale lockfile
  // versions and reads live `packages/*/package.json` versions instead.
  writeFileSync(
    join(dir, 'bun.lock'),
    JSON.stringify(
      {
        lockfileVersion: 1,
        workspaces: {
          'packages/core': {name: '@t/core', version: '0.0.0'},
          'packages/shared': {name: '@t/shared', version: '0.0.0'},
          'packages/adapter': {name: '@t/adapter', version: '0.0.0'},
        },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    join(dir, 'packages', 'core', 'package.json'),
    JSON.stringify(
      {
        name: '@t/core',
        version: coreVersion,
        type: 'module',
        main: './dist/index.js',
        exports: {'.': './dist/index.js'},
        files: ['dist'],
        dependencies: {},
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, 'packages', 'core', 'dist', 'index.js'),
    'export const CORE_VERSION = ' + JSON.stringify(coreVersion) + ';\n',
  );

  writeFileSync(
    join(dir, 'packages', 'shared', 'package.json'),
    JSON.stringify(
      {
        name: '@t/shared',
        version,
        type: 'module',
        main: './dist/index.js',
        exports: {'.': './dist/index.js'},
        files: ['dist'],
        dependencies: {},
        peerDependencies: {'@t/core': 'workspace:^'},
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, 'packages', 'shared', 'dist', 'index.js'),
    'export const sharedTag = "shared";\n',
  );

  writeFileSync(
    join(dir, 'packages', 'adapter', 'package.json'),
    JSON.stringify(
      {
        name: '@t/adapter',
        version,
        type: 'module',
        main: './dist/index.js',
        exports: {'.': './dist/index.js'},
        files: ['dist'],
        dependencies: {'@t/shared': 'workspace:^'},
        peerDependencies: {'@t/core': 'workspace:^'},
        devDependencies: {'@t/core': 'workspace:*', typescript: 'catalog:'},
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, 'packages', 'adapter', 'dist', 'index.js'),
    'import {CORE_VERSION} from "@t/core";\nimport {sharedTag} from "@t/shared";\nexport const info = `${CORE_VERSION}:${sharedTag}`;\n',
  );

  return dir;
}

test('rewriteManifestForPublish rewrites all workspace: and catalog: forms accurately', () => {
  const workspaceInfo = {
    versions: new Map([
      ['@t/core', '1.2.3'],
      ['@t/shared', '0.4.5'],
    ]),
    catalog: {typescript: '^5.8'},
    catalogs: {extra: {rxjs: '^7.8.0'}},
  };

  const rewritten = rewriteManifestForPublish(
    {
      name: '@t/adapter',
      version: '0.4.5',
      dependencies: {'@t/shared': 'workspace:~'},
      peerDependencies: {'@t/core': 'workspace:^', rxjs: 'catalog:extra'},
      optionalDependencies: {'@t/shared': 'workspace:>=0.4.0'},
      devDependencies: {'@t/core': 'workspace:*', typescript: 'catalog:'},
    },
    workspaceInfo,
  );

  assert.deepEqual(rewritten.dependencies, {'@t/shared': '~0.4.5'});
  assert.deepEqual(rewritten.peerDependencies, {
    '@t/core': '^1.2.3',
    rxjs: '^7.8.0',
  });
  assert.deepEqual(rewritten.optionalDependencies, {'@t/shared': '>=0.4.0'});
  assert.deepEqual(rewritten.devDependencies, {
    '@t/core': '1.2.3',
    typescript: '^5.8',
  });
});

test('rewriteManifestForPublish rejects unknown workspace or catalog entries', () => {
  const workspaceInfo = {versions: new Map(), catalog: {}, catalogs: {}};
  assert.throws(
    () =>
      rewriteManifestForPublish(
        {name: '@t/a', peerDependencies: {'@t/missing': 'workspace:^'}},
        workspaceInfo,
      ),
    /package not found in workspace/,
  );
  assert.throws(
    () =>
      rewriteManifestForPublish(
        {name: '@t/a', devDependencies: {nope: 'catalog:'}},
        workspaceInfo,
      ),
    /not found in workspace catalog/,
  );
});

test('parseNpmPackFilename handles both npm v10/11 array and npm v12 object JSON formats', () => {
  assert.equal(
    parseNpmPackFilename(
      JSON.stringify([{filename: 'dexpace-core-0.1.0.tgz'}]),
    ),
    'dexpace-core-0.1.0.tgz',
  );
  assert.equal(
    parseNpmPackFilename(
      JSON.stringify({'@dexpace/core': {filename: 'dexpace-core-0.1.0.tgz'}}),
    ),
    'dexpace-core-0.1.0.tgz',
  );
});

test('assertPublishableManifest fails if workspace: or catalog: survives', () => {
  assert.throws(
    () =>
      assertPublishableManifest({
        name: '@t/adapter',
        peerDependencies: {'@t/core': 'workspace:*'},
      }),
    /still uses workspace protocol/,
  );
  assert.throws(
    () =>
      assertPublishableManifest({
        name: '@t/adapter',
        devDependencies: {typescript: 'catalog:'},
      }),
    /still uses catalog protocol/,
  );
});

test('packWorkspacePackage uses live package.json versions (ignoring stale bun.lock) and leaves source untouched', () => {
  const ws = createFixtureWorkspace('0.1.0');
  const out = mkdtempSync(join(tmpdir(), 'dexpace-pack-out-'));
  try {
    const packed = packWorkspacePackage(
      ws,
      join(ws, 'packages', 'adapter'),
      out,
    );
    const fromTgz = readTarballManifest(packed.tarballPath);
    assert.deepEqual(fromTgz.dependencies, {'@t/shared': '^0.1.0'});
    assert.deepEqual(fromTgz.peerDependencies, {'@t/core': '^0.1.0'});
    assert.deepEqual(fromTgz.devDependencies, {
      '@t/core': '0.1.0',
      typescript: '^5.8',
    });

    // Source manifest in the workspace must remain untouched (`workspace:^`).
    const sourceAfter = JSON.parse(
      readFileSync(join(ws, 'packages', 'adapter', 'package.json'), 'utf8'),
    );
    assert.equal(sourceAfter.peerDependencies['@t/core'], 'workspace:^');
    assert.equal(sourceAfter.dependencies['@t/shared'], 'workspace:^');
  } finally {
    rmSync(ws, {recursive: true, force: true});
    rmSync(out, {recursive: true, force: true});
  }
});

test('raw workspace:* fails npm install (EUNSUPPORTEDPROTOCOL), exact pin fails on core patch (ERESOLVE), workspace:^ succeeds on core patch', async () => {
  const ws = createFixtureWorkspace('0.1.0');
  const work = mkdtempSync(join(tmpdir(), 'dexpace-npm-matrix-'));
  const tarballs = join(work, 'tarballs');
  mkdirSync(tarballs, {recursive: true});

  let server = null;
  try {
    // 1. Negative: raw `npm pack` leaves `workspace:^` unrewritten -> EUNSUPPORTEDPROTOCOL.
    const rawOut = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--pack-destination', tarballs, '--json'],
      {cwd: join(ws, 'packages', 'adapter'), encoding: 'utf8'},
    );
    const rawTgz = join(tarballs, parseNpmPackFilename(rawOut));
    const consumerRaw = join(work, 'consumer-raw');
    mkdirSync(consumerRaw, {recursive: true});
    writeFileSync(
      join(consumerRaw, 'package.json'),
      JSON.stringify({name: 'raw', private: true, type: 'module'}),
    );
    const rawInstall = await runNpmInstall(
      [`--cache=${join(work, 'cache-raw')}`, '--no-audit', '--no-fund', rawTgz],
      consumerRaw,
    );
    assert.notEqual(rawInstall.status, 0);
    assert.match(rawInstall.output, /EUNSUPPORTEDPROTOCOL/);

    // 2. Pack @t/core at 0.1.1 (a patch bump) + @t/shared@0.1.0 + @t/adapter@0.1.0 with workspace:^.
    const registry = {tarballs: new Map(), packages: new Map()};
    const packedShared = packWorkspacePackage(
      ws,
      join(ws, 'packages', 'shared'),
      join(work, 'ok-tarballs'),
    );
    const packedAdapter = packWorkspacePackage(
      ws,
      join(ws, 'packages', 'adapter'),
      join(work, 'ok-tarballs'),
    );

    // Also pack an adapter whose peer was pinned via `workspace:*` -> exact "0.1.0".
    const wsExact = createFixtureWorkspace('0.1.0');
    try {
      const exactManifestPath = join(
        wsExact,
        'packages',
        'adapter',
        'package.json',
      );
      const exactManifest = JSON.parse(readFileSync(exactManifestPath, 'utf8'));
      exactManifest.name = '@t/adapter-exact';
      exactManifest.peerDependencies['@t/core'] = 'workspace:*';
      writeFileSync(exactManifestPath, JSON.stringify(exactManifest, null, 2));
      const packedExact = packWorkspacePackage(
        wsExact,
        join(wsExact, 'packages', 'adapter'),
        join(work, 'exact-tarballs'),
      );
      assert.equal(packedExact.manifest.peerDependencies['@t/core'], '0.1.0');
      registerTarball(registry, packedExact.tarballPath);
    } finally {
      rmSync(wsExact, {recursive: true, force: true});
    }

    // Bump core to patch 0.1.1 and pack it.
    const wsCorePatch = createFixtureWorkspace('0.1.0', '0.1.1');
    try {
      const packedCorePatch = packWorkspacePackage(
        wsCorePatch,
        join(wsCorePatch, 'packages', 'core'),
        join(work, 'core-patch-tarballs'),
      );
      registerTarball(registry, packedCorePatch.tarballPath);
    } finally {
      rmSync(wsCorePatch, {recursive: true, force: true});
    }

    registerTarball(registry, packedShared.tarballPath);
    registerTarball(registry, packedAdapter.tarballPath);

    server = await startLocalRegistry(registry);

    // 3. Negative: exact-pinned peer ("0.1.0") conflicts with core patch 0.1.1 -> ERESOLVE.
    const consumerExact = join(work, 'consumer-exact');
    mkdirSync(consumerExact, {recursive: true});
    writeFileSync(
      join(consumerExact, 'package.json'),
      JSON.stringify({name: 'exact', private: true, type: 'module'}),
    );
    const exactInstall = await runNpmInstall(
      [
        `--registry=${server.url}`,
        `--cache=${join(work, 'cache-exact')}`,
        '--no-audit',
        '--no-fund',
        '@t/core@0.1.1',
        '@t/adapter-exact@0.1.0',
      ],
      consumerExact,
    );
    assert.notEqual(exactInstall.status, 0);
    assert.match(exactInstall.output, /ERESOLVE/);

    // 4. Positive: caret peer ("^0.1.0") installs cleanly alongside core patch 0.1.1 and imports.
    const consumerCaret = join(work, 'consumer-caret');
    mkdirSync(consumerCaret, {recursive: true});
    writeFileSync(
      join(consumerCaret, 'package.json'),
      JSON.stringify({name: 'caret', private: true, type: 'module'}),
    );
    const caretInstall = await runNpmInstall(
      [
        `--registry=${server.url}`,
        `--cache=${join(work, 'cache-caret')}`,
        '--no-audit',
        '--no-fund',
        '@t/core@0.1.1',
        '@t/adapter@0.1.0',
      ],
      consumerCaret,
    );
    assert.equal(caretInstall.status, 0, caretInstall.output);

    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'import {info} from "@t/adapter"; process.stdout.write(info);',
      ],
      {cwd: consumerCaret, encoding: 'utf8'},
    );
    assert.equal(out, '0.1.1:shared');
  } finally {
    if (server) await server.close();
    rmSync(ws, {recursive: true, force: true});
    rmSync(work, {recursive: true, force: true});
  }
});

test('publish-packages.mjs --pack-only builds a valid changesets v1 artifact dir with rewritten tarballs', () => {
  const ws = createFixtureWorkspace('0.2.0');
  const work = mkdtempSync(join(tmpdir(), 'dexpace-publish-plan-'));
  const rawPlanPath = join(work, 'raw-plan.json');
  const packOut = join(work, 'pack-out');

  try {
    const rawPlan = {
      version: 1,
      plan: [
        [
          {
            kind: 'publish',
            name: '@t/core',
            version: '0.2.0',
            access: 'public',
            tag: 'latest',
          },
          {kind: 'tag-only', name: '@t/private-helper', version: '0.2.0'},
        ],
        [
          {
            kind: 'publish',
            name: '@t/shared',
            version: '0.2.0',
            access: 'public',
            tag: 'latest',
          },
        ],
        [
          {
            kind: 'publish',
            name: '@t/adapter',
            version: '0.2.0',
            access: 'public',
            tag: 'latest',
          },
        ],
      ],
    };
    writeFileSync(rawPlanPath, JSON.stringify(rawPlan, null, 2));

    execFileSync(
      process.execPath,
      [
        PUBLISH_SCRIPT,
        '--root',
        ws,
        '--from-plan',
        rawPlanPath,
        '--pack-only',
        packOut,
        '--skip-prepublish',
      ],
      {encoding: 'utf8'},
    );

    const emitted = JSON.parse(
      readFileSync(join(packOut, 'publish-plan.json'), 'utf8'),
    );
    assert.equal(emitted.version, 1);
    assert.equal(emitted.plan.length, 3);
    // tag-only entry preserved untouched
    assert.deepEqual(emitted.plan[0][1], {
      kind: 'tag-only',
      name: '@t/private-helper',
      version: '0.2.0',
    });

    const adapterRelease = emitted.plan[2][0];
    assert.equal(adapterRelease.tarball.path, 'packages/t-adapter-0.2.0.tgz');
    assert.match(adapterRelease.tarball.integrity, /^sha256-/);

    const adapterManifest = readTarballManifest(
      join(packOut, adapterRelease.tarball.path),
    );
    assert.deepEqual(adapterManifest.dependencies, {'@t/shared': '^0.2.0'});
    assert.deepEqual(adapterManifest.peerDependencies, {'@t/core': '^0.2.0'});
  } finally {
    rmSync(ws, {recursive: true, force: true});
    rmSync(work, {recursive: true, force: true});
  }
});

test('buildLocalPublishPlan orders core before shared before adapters', () => {
  const plan = buildLocalPublishPlan({
    publishable: [
      {
        name: '@t/adapter',
        version: '0.1.0',
        manifest: {
          dependencies: {'@t/shared': 'workspace:^'},
          peerDependencies: {'@t/core': 'workspace:^'},
        },
      },
      {
        name: '@t/shared',
        version: '0.1.0',
        manifest: {peerDependencies: {'@t/core': 'workspace:^'}},
      },
      {name: '@t/core', version: '0.1.0', manifest: {}},
    ],
  });
  assert.deepEqual(
    plan.map(chunk => chunk.map(entry => entry.name)),
    [['@t/core'], ['@t/shared'], ['@t/adapter']],
  );
});

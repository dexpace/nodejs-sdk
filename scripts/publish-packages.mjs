// SPDX-License-Identifier: MIT
// scripts/publish-packages.mjs
//
// Release-path publisher invoked by `.github/workflows/release.yml` (Issue #130, NFR-2, NFR-16).
//
// Why this wrapper sits in front of `@changesets/cli`:
//   - In a Bun workspace, `@changesets/cli` 3.x's `getPublishTool()` falls back to `npm publish`,
//     which does not rewrite `workspace:` or `catalog:` protocol specifiers.
//   - `bun publish` does not support `--provenance` (`NPM_CONFIG_PROVENANCE`), and `bun pm pack`
//     in Bun 1.3.14 reads stale workspace versions from `bun.lock` after `changeset version` bumps
//     `packages/*/package.json`.
//   - `@changesets/cli` 3.x natively supports `publish --from-pack-dir <dir>`: we resolve the
//     unpublished release plan via `changeset publish-plan`, run each package's `prepublishOnly`
//     gate, pack every unpublished package with `scripts/pack-workspace.mjs` (rewriting ranges
//     from live `packages/*/package.json` manifests and verifying zero `workspace:`/`catalog:`
//     entries survive in the `.tgz`), and hand the artifact directory to `changeset publish
//     --from-pack-dir`, which publishes via `npm publish <tarball>` (preserving
//     `NPM_CONFIG_PROVENANCE`, git tagging, and `changesets/action` output).
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, posix, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {collectWorkspaceInfo, packWorkspacePackage} from './pack-workspace.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    packOnly: null,
    fromPlan: null,
    dryRun: false,
    skipPrepublish: false,
    forwarded: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--pack-only') opts.packOnly = resolve(argv[++i] ?? '');
    else if (arg.startsWith('--pack-only='))
      opts.packOnly = resolve(arg.slice('--pack-only='.length));
    else if (arg === '--from-plan') opts.fromPlan = resolve(argv[++i] ?? '');
    else if (arg.startsWith('--from-plan='))
      opts.fromPlan = resolve(arg.slice('--from-plan='.length));
    else if (arg === '--root') opts.root = resolve(argv[++i] ?? '');
    else if (arg.startsWith('--root='))
      opts.root = resolve(arg.slice('--root='.length));
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--skip-prepublish') opts.skipPrepublish = true;
    else opts.forwarded.push(arg);
  }
  return opts;
}

/**
 * Builds a topological publish plan over all publishable packages for offline `--dry-run` and
 * `--pack-only` invocations (matching `@changesets/cli`'s `version: 1` plan schema).
 */
export function buildLocalPublishPlan(workspaceInfo, access = 'restricted') {
  const byName = new Map(workspaceInfo.publishable.map(pkg => [pkg.name, pkg]));
  const remaining = new Map();

  for (const pkg of workspaceInfo.publishable) {
    const deps = new Set();
    for (const section of [
      'dependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      for (const depName of Object.keys(pkg.manifest[section] ?? {})) {
        if (depName !== pkg.name && byName.has(depName)) deps.add(depName);
      }
    }
    remaining.set(pkg.name, deps);
  }

  const chunks = [];
  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, deps]) => deps.size === 0)
      .map(([name]) => name)
      .sort();
    assert.ok(
      ready.length > 0,
      `Cyclic internal workspace dependency among: ${[...remaining.keys()].join(', ')}`,
    );
    chunks.push(
      ready.map(name => {
        const pkg = byName.get(name);
        return {
          kind: 'publish',
          name: pkg.name,
          version: pkg.version,
          access: pkg.manifest.publishConfig?.access ?? access,
          tag: 'latest',
        };
      }),
    );
    for (const name of ready) remaining.delete(name);
    for (const deps of remaining.values()) {
      for (const name of ready) deps.delete(name);
    }
  }
  return chunks;
}

function runOrThrow(cmd, args, options) {
  const result = spawnSync(cmd, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} exited with code ${String(result.status)}`,
    );
  }
  return result;
}

function readChangesetConfigAccess(repoRoot) {
  try {
    const cfg = JSON.parse(
      readFileSync(join(repoRoot, '.changeset', 'config.json'), 'utf8'),
    );
    return cfg.access ?? 'restricted';
  } catch {
    return 'restricted';
  }
}

function resolveRawPlan(opts, workspaceInfo, workDir, changesetBin) {
  if (opts.fromPlan) {
    const parsed = JSON.parse(readFileSync(opts.fromPlan, 'utf8'));
    assert.equal(parsed.version, 1, 'Expected publish-plan version 1');
    assert.ok(Array.isArray(parsed.plan), 'Expected publish-plan array');
    return parsed.plan;
  }
  if (opts.packOnly || opts.dryRun) {
    return buildLocalPublishPlan(
      workspaceInfo,
      readChangesetConfigAccess(opts.root),
    );
  }

  const rawPlanPath = join(workDir, 'raw-publish-plan.json');
  // Strip CHANGESETS_OUTPUT so `publish-plan` only writes to `--output` and leaves the action's
  // output report file untouched for the real `changeset publish` invocation below.
  const planEnv = {...process.env};
  delete planEnv.CHANGESETS_OUTPUT;
  runOrThrow(
    process.execPath,
    [changesetBin, 'publish-plan', '--output', rawPlanPath],
    {cwd: opts.root, env: planEnv, stdio: 'inherit'},
  );
  const parsed = JSON.parse(readFileSync(rawPlanPath, 'utf8'));
  assert.equal(parsed.version, 1, 'Expected publish-plan version 1');
  assert.ok(Array.isArray(parsed.plan), 'Expected publish-plan array');
  return parsed.plan;
}

export function runPublish(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const changesetBin = join(opts.root, 'node_modules', '.bin', 'changeset');
  const workspaceInfo = collectWorkspaceInfo(opts.root);
  const packagesByName = new Map(
    workspaceInfo.packages.map(pkg => [pkg.name, pkg]),
  );

  const ownedTemp = opts.packOnly === null;
  const packDir =
    opts.packOnly ?? mkdtempSync(join(tmpdir(), 'dexpace-publish-'));
  const tarballsDir = join(packDir, 'packages');
  mkdirSync(tarballsDir, {recursive: true});

  try {
    const rawPlan = resolveRawPlan(opts, workspaceInfo, packDir, changesetBin);
    if (rawPlan.length === 0) {
      process.stdout.write(
        'publish-packages: no unpublished packages to publish or tag.\n',
      );
      return {packDir, plan: [], packed: []};
    }

    const packedResults = [];
    const packedPlan = [];

    for (const chunk of rawPlan) {
      const packedChunk = [];
      for (const release of chunk) {
        if (release.kind !== 'publish') {
          packedChunk.push(release);
          continue;
        }
        const pkg = packagesByName.get(release.name);
        assert.ok(
          pkg,
          `Publish plan references unknown package ${release.name}`,
        );
        assert.equal(
          pkg.version,
          release.version,
          `Version mismatch for ${release.name}: manifest has ${pkg.version}, plan has ${release.version}`,
        );

        // `npm publish <tarball>` does not execute `prepublishOnly`, so enforce each package's
        // build/API/publint/attw gate explicitly before packing its tarball.
        if (!opts.skipPrepublish && pkg.manifest.scripts?.prepublishOnly) {
          process.stdout.write(
            `publish-packages: running prepublishOnly for ${pkg.name}@${pkg.version}…\n`,
          );
          runOrThrow('bun', ['run', 'prepublishOnly'], {
            cwd: pkg.dir,
            stdio: 'inherit',
          });
        }

        const packed = packWorkspacePackage(
          opts.root,
          pkg.dir,
          tarballsDir,
          workspaceInfo,
        );
        packedResults.push(packed);
        packedChunk.push({
          ...release,
          tarball: {
            path: posix.join('packages', packed.filename),
            integrity: packed.sha256Integrity,
          },
        });
      }
      packedPlan.push(packedChunk);
    }

    const planFile = join(packDir, 'publish-plan.json');
    writeFileSync(
      planFile,
      `${JSON.stringify({version: 1, plan: packedPlan}, null, 2)}\n`,
    );

    if (opts.packOnly) {
      process.stdout.write(
        `publish-packages: packed ${String(packedResults.length)} package(s) into ${packDir}\n`,
      );
      return {packDir, plan: packedPlan, packed: packedResults};
    }

    if (opts.dryRun) {
      for (const chunk of packedPlan) {
        for (const release of chunk) {
          if (release.kind !== 'publish') continue;
          const pkg = packagesByName.get(release.name);
          const tarballAbs = resolve(packDir, release.tarball.path);
          const tarballRel = relative(pkg.dir, tarballAbs);
          process.stdout.write(
            `publish-packages: dry-run npm publish for ${release.name}@${release.version}…\n`,
          );
          runOrThrow(
            'npm',
            [
              'publish',
              tarballRel,
              '--dry-run',
              '--json',
              '--access',
              release.access,
              '--tag',
              release.tag,
            ],
            {cwd: pkg.dir, stdio: ['ignore', 'ignore', 'inherit']},
          );
        }
      }
      process.stdout.write(
        `publish-packages: dry-run OK — verified ${String(packedResults.length)} rewritten tarball(s)\n`,
      );
      return {packDir, plan: packedPlan, packed: packedResults};
    }

    // Hand the rewritten tarballs to `@changesets/cli` so `npm publish` preserves
    // `NPM_CONFIG_PROVENANCE`, git tags, and `changesets/action` output.
    runOrThrow(
      process.execPath,
      [changesetBin, 'publish', '--from-pack-dir', packDir, ...opts.forwarded],
      {cwd: opts.root, env: process.env, stdio: 'inherit'},
    );

    return {packDir, plan: packedPlan, packed: packedResults};
  } finally {
    if (ownedTemp) {
      rmSync(packDir, {recursive: true, force: true});
    }
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runPublish();
}

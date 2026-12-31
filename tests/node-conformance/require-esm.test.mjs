// SPDX-License-Identifier: MIT
// tests/node-conformance/require-esm.test.mjs
//
// Verifies CommonJS `require()` consumption of all nine publishable `@dexpace/*` packages against
// their BUILT `dist/` artifacts on real Node (NFR-10, NFR-17, Issue #137).
//
// Each publishable package ships ESM only with a `"default"` export condition (no CommonJS build
// and no `"require"` condition):
//   - On Node >= 20.19 / >= 22.12 (`process.features?.require_module === true`), `require()`
//     loads the ESM entry synchronously and returns the exact same module namespace instance as
//     `import()`, preventing the dual-package hazard on branded symbols and `instanceof` checks.
//   - On older Node versions back to the declared `engines.node` floor (`>=20.3`), `require.resolve()`
//     still succeeds through `"default"` and `require()` fails with `ERR_REQUIRE_ESM` rather than
//     `ERR_PACKAGE_PATH_NOT_EXPORTED`.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

const PUBLISHABLE_PACKAGES = [
  '@dexpace/core',
  '@dexpace/codec-json',
  '@dexpace/logging-pino',
  '@dexpace/logging-debug',
  '@dexpace/body-file',
  '@dexpace/transport-shared',
  '@dexpace/transport-fetch',
  '@dexpace/transport-undici',
  '@dexpace/rx',
];

const cjsRequire = createRequire(import.meta.url);

describe('CommonJS require(esm) exports resolution on Node (NFR-10, NFR-17, #137)', () => {
  it('resolves every publishable package through its "default" export condition on every Node version', () => {
    for (const pkg of PUBLISHABLE_PACKAGES) {
      const resolved = cjsRequire.resolve(pkg);
      assert.ok(
        resolved.endsWith('/dist/index.js') ||
          resolved.endsWith('\\dist\\index.js'),
        `${pkg} must resolve to dist/index.js for CommonJS callers, got: ${resolved}`,
      );
      if (!process.features?.require_module) {
        assert.throws(
          () => cjsRequire(pkg),
          {code: 'ERR_REQUIRE_ESM'},
          `${pkg} must fail with ERR_REQUIRE_ESM (not ERR_PACKAGE_PATH_NOT_EXPORTED) when require(esm) is unavailable`,
        );
      }
    }
  });

  it('loads all nine publishable packages via require() with the exact same module instance as import()', async t => {
    if (!process.features?.require_module) {
      t.skip(
        `require(esm) is unavailable on ${process.version} (requires Node >=20.19 or >=22.12)`,
      );
      return;
    }

    for (const pkg of PUBLISHABLE_PACKAGES) {
      const reqMod = cjsRequire(pkg);
      const esmMod = await import(pkg);
      assert.strictEqual(
        reqMod,
        esmMod,
        `require('${pkg}') must return the exact same module instance as import('${pkg}')`,
      );
      for (const key of Object.keys(esmMod)) {
        assert.strictEqual(
          reqMod[key],
          esmMod[key],
          `require('${pkg}').${key} must be strictly identical to import('${pkg}').${key}`,
        );
      }
    }

    const reqCore = cjsRequire('@dexpace/core');
    const esmCore = await import('@dexpace/core');
    assert.strictEqual(reqCore.Request, esmCore.Request);
    assert.strictEqual(reqCore.Response, esmCore.Response);
    assert.strictEqual(
      reqCore.TransportFailureError,
      esmCore.TransportFailureError,
    );
    assert.strictEqual(reqCore.TRISTATE_BRAND, esmCore.TRISTATE_BRAND);
  });

  it('preserves single-module identity, instanceof, and Tristate brands when CJS require() loads first', t => {
    if (!process.features?.require_module) {
      t.skip(
        `require(esm) is unavailable on ${process.version} (requires Node >=20.19 or >=22.12)`,
      );
      return;
    }

    // Run in a fresh CommonJS child process so require() loads every package BEFORE any ESM
    // import() populates the module cache.
    const script = `
      const assert = require('node:assert/strict');
      const packages = ${JSON.stringify(PUBLISHABLE_PACKAGES)};
      const reqMods = new Map(packages.map(pkg => [pkg, require(pkg)]));

      const core = reqMods.get('@dexpace/core');
      const codec = reqMods.get('@dexpace/codec-json');

      const serde = codec.jsonSerde();
      const encoded = serde.serializer.serializeToString({
        keep: core.absent(),
        set: core.present('v'),
      });
      assert.strictEqual(encoded, '{"set":"v"}');

      (async () => {
        for (const pkg of packages) {
          const esmMod = await import(pkg);
          assert.strictEqual(
            reqMods.get(pkg),
            esmMod,
            pkg + ' must share one module instance when loaded via require() before import()',
          );
        }

        const esmCore = await import('@dexpace/core');
        assert.strictEqual(core.Request, esmCore.Request);
        assert.strictEqual(
          core.TransportFailureError,
          esmCore.TransportFailureError,
        );
        assert.strictEqual(core.TRISTATE_BRAND, esmCore.TRISTATE_BRAND);

        const err = new core.TransportFailureError('network failure', {
          kind: 'NETWORK',
        });
        assert.ok(err instanceof esmCore.TransportFailureError);
        assert.ok(err instanceof esmCore.IoError);
        assert.ok(err instanceof esmCore.DexpaceError);
      })().catch(error => {
        console.error(error);
        process.exit(1);
      });
    `;

    execFileSync(process.execPath, ['--input-type=commonjs', '-e', script], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      encoding: 'utf8',
      stdio: 'pipe',
    });
  });
});

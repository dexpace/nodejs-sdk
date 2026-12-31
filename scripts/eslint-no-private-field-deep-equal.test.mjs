// SPDX-License-Identifier: MIT
// scripts/eslint-no-private-field-deep-equal.test.mjs
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, describe, test} from 'node:test';
import {ESLint} from 'eslint';
import tseslint from 'typescript-eslint';
import {noPrivateFieldDeepEqualRule} from './eslint-no-private-field-deep-equal.mjs';

let workdir;
let eslint;

/**
 * Shared test harness mirroring `@dexpace/core`'s patterns: source classes with `#private` fields,
 * an ambient `.d.ts`-style `declare class` with `#private;`, a subclass inheriting `#private`, a
 * discriminated union whose second branch has no `#private` fields, and plain data types.
 */
const PREAMBLE = `
declare function expect(value: unknown): {
  toEqual(expected: unknown): void;
  toStrictEqual(expected: unknown): void;
  toContainEqual(expected: unknown): void;
  toBe(expected: unknown): void;
  toHaveBeenCalledWith(...args: unknown[]): void;
  toHaveBeenLastCalledWith(...args: unknown[]): void;
  toHaveBeenNthCalledWith(nth: number, ...args: unknown[]): void;
  toHaveReturnedWith(value: unknown): void;
  not: {
    toEqual(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
  };
  resolves: {
    toEqual(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
  };
};
declare namespace expect {
  function objectContaining(expected: unknown): unknown;
  function arrayContaining(expected: unknown): unknown;
}

class PrivateModel {
  readonly #url: string;
  constructor(url: string) { this.#url = url; }
  get url(): string { return this.#url; }
}

class SubPrivateModel extends PrivateModel {}

declare class AmbientPrivateModel {
  #private;
  readonly code: number;
}

class PlainError extends Error {
  readonly code: number;
  constructor(msg: string, code: number) { super(msg); this.code = code; }
}

type Outcome<T> =
  | {readonly kind: 'success'; readonly value: T}
  | {readonly kind: 'failure'; readonly error: unknown};

type Decision =
  | {readonly kind: 'follow'; readonly nextRequest: PrivateModel}
  | {readonly kind: 'return-current'; readonly reason: 'not-a-redirect'};

declare const reqA: PrivateModel;
declare const reqB: PrivateModel;
declare const subA: SubPrivateModel;
declare const subB: SubPrivateModel;
declare const statusA: AmbientPrivateModel;
declare const statusB: AmbientPrivateModel;
declare const outcome: Outcome<PrivateModel>;
declare const decision: Decision;
declare const reqList: PrivateModel[];
declare const maybeReq: PrivateModel | undefined;
declare const unknownVal: unknown;
declare const promiseReq: Promise<PrivateModel>;
declare const fn: (req: PrivateModel) => PrivateModel;
declare const errA: PlainError;
declare const errB: PlainError;
`;

async function lintSnippet(body) {
  const filePath = join(workdir, 'case.ts');
  writeFileSync(filePath, `${PREAMBLE}\n${body}\n`, 'utf8');
  const [result] = await eslint.lintFiles([filePath]);
  return result.messages;
}

before(() => {
  workdir = mkdtempSync(join(tmpdir(), 'dexpace-private-eq-'));
  writeFileSync(
    join(workdir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
      },
      include: ['*.ts'],
    }),
    'utf8',
  );
  writeFileSync(join(workdir, 'case.ts'), PREAMBLE, 'utf8');
  eslint = new ESLint({
    cwd: workdir,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ['**/*.ts'],
        languageOptions: {
          parser: tseslint.parser,
          parserOptions: {
            project: join(workdir, 'tsconfig.json'),
          },
        },
        plugins: {
          dexpace: {
            rules: {
              'no-private-field-deep-equal': noPrivateFieldDeepEqualRule,
            },
          },
        },
        rules: {
          'dexpace/no-private-field-deep-equal': 'error',
        },
      },
    ],
  });
});

after(() => {
  if (workdir) rmSync(workdir, {recursive: true, force: true});
});

describe('dexpace/no-private-field-deep-equal', () => {
  test('rejects toEqual and toStrictEqual on #private-field classes directly', async () => {
    const messages = await lintSnippet(`
      expect(reqA).toEqual(reqB);
      expect(reqA).toStrictEqual(reqB);
      expect(reqA).not.toEqual(reqB);
    `);
    assert.equal(messages.length, 3);
    assert.ok(
      messages.every(m => m.ruleId === 'dexpace/no-private-field-deep-equal'),
    );
    assert.ok(messages.every(m => m.message.includes('PrivateModel')));
  });

  test('rejects classes whose #private field is declared in a .d.ts or inherited from a base class', async () => {
    const messages = await lintSnippet(`
      expect(statusA).toEqual(statusB);
      expect(subA).toEqual(subB);
    `);
    assert.equal(messages.length, 2);
    assert.ok(messages[0].message.includes('AmbientPrivateModel'));
    assert.ok(messages[1].message.includes('PrivateModel'));
  });

  test('rejects #private-field classes nested in arrays, objects, Outcome unions, and Promises', async () => {
    const messages = await lintSnippet(`
      expect([reqA]).toEqual([reqB]);
      expect({request: reqA}).toEqual({request: reqB});
      expect(outcome).toEqual({kind: 'success', value: reqB});
      expect(reqList).toContainEqual(reqB);
      expect(promiseReq).resolves.toEqual(reqB);
      expect(unknownVal).toEqual(reqB);
      expect(reqA).toEqual({});
    `);
    assert.equal(messages.length, 7);
  });

  test('rejects mock call and asymmetric matchers carrying #private-field classes', async () => {
    const messages = await lintSnippet(`
      expect(fn).toHaveBeenCalledWith(reqB);
      expect(fn).toHaveBeenLastCalledWith(reqB);
      expect(fn).toHaveBeenNthCalledWith(1, reqB);
      expect(fn).toHaveReturnedWith(reqB);
      expect(unknownVal).toEqual(expect.objectContaining({r: reqB}));
      expect(unknownVal).toEqual(expect.arrayContaining([reqB]));
    `);
    assert.equal(messages.length, 6);
  });

  test('allows safe comparisons: toBe, empty arrays, primitives, plain classes, and disjoint union branches', async () => {
    const messages = await lintSnippet(`
      expect(reqA).toBe(reqB);
      expect(reqList).toEqual([]);
      expect(maybeReq).toEqual(undefined);
      expect(decision).toEqual({kind: 'return-current', reason: 'not-a-redirect'});
      expect({a: 1, b: ['x']}).toEqual({a: 1, b: ['x']});
      expect([errA]).toEqual([errB]);
    `);
    assert.deepEqual(messages, []);
  });
});

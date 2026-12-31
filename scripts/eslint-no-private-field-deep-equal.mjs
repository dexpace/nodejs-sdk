// SPDX-License-Identifier: MIT
// scripts/eslint-no-private-field-deep-equal.mjs
import ts from 'typescript';

/**
 * Type-aware ESLint rule guarding against false-passing deep-equality assertions on classes with
 * ECMAScript `#private` fields (#177).
 *
 * Every domain model in `@dexpace/core` (`Request`, `Response`, `Headers`, `Status`,
 * `RequestOptions`, `HttpStatusError`, `Page`, ...) stores its state in `#private` fields, which
 * are invisible to reflective property enumeration. Both `toEqual` and `toStrictEqual` in
 * `bun:test` therefore treat any two instances of the same `#private`-field class as equal, even
 * when their URL, status, headers, or body differ completely.
 *
 * TypeScript emits `#private;` in `.d.ts` declarations for every class with private identifiers,
 * so inspecting `ts.isPrivateIdentifier(member.name)` catches both in-package source classes and
 * cross-package imported classes without maintaining a hardcoded class list.
 */

const VALUE_MATCHERS = new Set(['toEqual', 'toStrictEqual', 'toContainEqual']);

const CALL_MATCHERS = new Set([
  'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
  'toHaveReturnedWith',
  'toHaveLastReturnedWith',
  'toHaveNthReturnedWith',
]);

const ASYMMETRIC_MATCHERS = new Set(['objectContaining', 'arrayContaining']);

const SKIP_PROPERTY_WALK = new Set([
  'Array',
  'ReadonlyArray',
  'Map',
  'ReadonlyMap',
  'Set',
  'ReadonlySet',
  'Promise',
  'Date',
  'RegExp',
  'URL',
  'URLSearchParams',
  'Uint8Array',
  'ArrayBuffer',
  'AbortSignal',
  'AbortController',
  'ReadableStream',
  'WritableStream',
  'Function',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'BigInt',
  'Error',
  'TypeError',
  'RangeError',
  'DOMException',
]);

const PRIMITIVE_FLAGS =
  ts.TypeFlags.StringLike |
  ts.TypeFlags.NumberLike |
  ts.TypeFlags.BooleanLike |
  ts.TypeFlags.BigIntLike |
  ts.TypeFlags.ESSymbolLike |
  ts.TypeFlags.Null |
  ts.TypeFlags.Undefined |
  ts.TypeFlags.Void |
  ts.TypeFlags.Never;

const MAX_DEPTH = 8;
const MAX_PROPERTIES = 40;

function isAlwaysPrimitive(type) {
  if (type.flags & PRIMITIVE_FLAGS) return true;
  if (type.isUnion()) return type.types.every(isAlwaysPrimitive);
  return false;
}

function isEmptyArrayLiteral(node) {
  return node?.type === 'ArrayExpression' && node.elements.length === 0;
}

function isUnitLiteral(type) {
  return Boolean(
    type.flags &
    (ts.TypeFlags.StringLiteral |
      ts.TypeFlags.NumberLiteral |
      ts.TypeFlags.BooleanLiteral |
      ts.TypeFlags.BigIntLiteral),
  );
}

/**
 * Returns the class name when `type` (or any base class in its inheritance chain) declares at
 * least one `#private` member, or `null` otherwise.
 */
function hasPrivateFieldMember(checker, type, visited = new Set()) {
  if (!type || visited.has(type)) return null;
  visited.add(type);

  const symbol = type.getSymbol();
  if (symbol) {
    for (const decl of symbol.getDeclarations() ?? []) {
      if (
        (ts.isClassDeclaration(decl) || ts.isClassExpression(decl)) &&
        decl.members.some(
          member => member.name && ts.isPrivateIdentifier(member.name),
        )
      ) {
        return symbol.getName() || '<anonymous class>';
      }
    }
  }

  if (type.isClassOrInterface()) {
    for (const base of checker.getBaseTypes(type)) {
      const hit = hasPrivateFieldMember(checker, base, visited);
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Recursively walks `type` (unions, intersections, type arguments, index signatures, and plain
 * object properties) and returns the first class name with `#private` fields, or `null`.
 */
function findPrivateFieldClass(checker, type, visited = new Set(), depth = 0) {
  if (!type || depth > MAX_DEPTH || visited.has(type)) return null;
  visited.add(type);

  if (type.isUnionOrIntersection()) {
    for (const sub of type.types) {
      const hit = findPrivateFieldClass(checker, sub, visited, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  const direct = hasPrivateFieldMember(checker, type);
  if (direct) return direct;

  if (
    type.flags & ts.TypeFlags.Object &&
    type.objectFlags & ts.ObjectFlags.Reference
  ) {
    for (const arg of checker.getTypeArguments(type)) {
      const hit = findPrivateFieldClass(checker, arg, visited, depth + 1);
      if (hit) return hit;
    }
  }

  const strIndex = type.getStringIndexType();
  if (strIndex) {
    const hit = findPrivateFieldClass(checker, strIndex, visited, depth + 1);
    if (hit) return hit;
  }

  const numIndex = type.getNumberIndexType();
  if (numIndex) {
    const hit = findPrivateFieldClass(checker, numIndex, visited, depth + 1);
    if (hit) return hit;
  }

  const name = (type.getSymbol() ?? type.aliasSymbol)?.getName();
  if (name && SKIP_PROPERTY_WALK.has(name)) return null;

  if (type.flags & ts.TypeFlags.Object) {
    const props = type.getProperties();
    if (props.length <= MAX_PROPERTIES) {
      for (const prop of props) {
        if (prop.getName().startsWith('__@')) continue;
        const decl = prop.valueDeclaration ?? prop.declarations?.[0];
        if (
          decl &&
          (ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl))
        ) {
          continue;
        }
        const hit = findPrivateFieldClass(
          checker,
          checker.getTypeOfSymbol(prop),
          visited,
          depth + 1,
        );
        if (hit) return hit;
      }
    }
  }

  return null;
}

function literalValueOf(node) {
  if (
    node?.type === 'Literal' &&
    (typeof node.value === 'string' ||
      typeof node.value === 'number' ||
      typeof node.value === 'boolean')
  ) {
    return node.value;
  }
  return undefined;
}

function unitLiteralValue(checker, type) {
  if (type.isStringLiteral() || type.isNumberLiteral()) return type.value;
  if (type.flags & ts.TypeFlags.BooleanLiteral) {
    return checker.typeToString(type) === 'true';
  }
  return undefined;
}

function astLiteralProps(expectedNode) {
  const literals = new Map();
  if (expectedNode?.type !== 'ObjectExpression') return literals;
  for (const prop of expectedNode.properties) {
    if (prop.type !== 'Property' || prop.computed) continue;
    const key =
      prop.key.type === 'Identifier'
        ? prop.key.name
        : prop.key.type === 'Literal'
          ? String(prop.key.value)
          : null;
    const val = literalValueOf(prop.value);
    if (key !== null && val !== undefined) literals.set(key, val);
  }
  return literals;
}

/**
 * Checks whether a union constituent `branch` is ruled out by a disjoint literal discriminant on
 * `expectedNode`/`expectedType` (for example, `Decision`'s `{kind: 'follow', nextRequest: Request}`
 * branch when compared against `{kind: 'return-current', reason: 'not-a-redirect'}`).
 */
function hasDisjointDiscriminant(checker, branch, expectedNode, expectedType) {
  if (!(branch.flags & ts.TypeFlags.Object)) return false;

  for (const [key, expectedVal] of astLiteralProps(expectedNode)) {
    const branchProp = branch.getProperty(key);
    if (!branchProp) continue;
    const branchVal = unitLiteralValue(
      checker,
      checker.getTypeOfSymbol(branchProp),
    );
    if (branchVal !== undefined && branchVal !== expectedVal) return true;
  }

  if (!(expectedType.flags & ts.TypeFlags.Object)) return false;
  for (const prop of expectedType.getProperties()) {
    const expectedPropType = checker.getTypeOfSymbol(prop);
    if (!isUnitLiteral(expectedPropType)) continue;
    const branchProp = branch.getProperty(prop.getName());
    if (!branchProp) continue;
    const branchPropType = checker.getTypeOfSymbol(branchProp);
    if (isUnitLiteral(branchPropType) && branchPropType !== expectedPropType) {
      return true;
    }
  }
  return false;
}

function findPrivateFieldInActual(
  checker,
  actualType,
  expectedNode,
  expectedType,
) {
  if (isEmptyArrayLiteral(expectedNode) || isAlwaysPrimitive(expectedType)) {
    return null;
  }
  if (actualType.isUnion()) {
    for (const branch of actualType.types) {
      if (isAlwaysPrimitive(branch)) continue;
      if (
        hasDisjointDiscriminant(checker, branch, expectedNode, expectedType)
      ) {
        continue;
      }
      const hit = findPrivateFieldClass(checker, branch);
      if (hit) return hit;
    }
    return null;
  }
  return findPrivateFieldClass(checker, actualType);
}

/**
 * Unwraps `expect(actual)[.not][.resolves|.rejects]` into `{actual, awaited}`, or returns `null`
 * if `node` is not an `expect(...)` chain.
 */
function unwrapExpect(node) {
  let cur = node;
  let awaited = false;
  while (cur?.type === 'MemberExpression' && !cur.computed) {
    const prop = cur.property.name;
    if (prop === 'resolves' || prop === 'rejects') {
      awaited = true;
      cur = cur.object;
    } else if (prop === 'not') {
      cur = cur.object;
    } else {
      return null;
    }
  }
  if (
    cur?.type === 'CallExpression' &&
    cur.callee.type === 'Identifier' &&
    cur.callee.name === 'expect'
  ) {
    return {actual: cur.arguments[0] ?? null, awaited};
  }
  return null;
}

function typeOfNode(parserServices, checker, estreeNode) {
  if (typeof parserServices.getTypeAtLocation === 'function') {
    return parserServices.getTypeAtLocation(estreeNode);
  }
  const tsNode = parserServices.esTreeNodeToTSNodeMap.get(estreeNode);
  return tsNode ? checker.getTypeAtLocation(tsNode) : null;
}

export const noPrivateFieldDeepEqualRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow deep-equality matchers on classes with #private fields, whose state is invisible to structural equality.',
    },
    schema: [],
    messages: {
      privateFieldDeepEqual:
        'Avoid `{{matcher}}` with `{{className}}`, which stores state in `#private` fields invisible to deep equality. Use `toBe` for identity, `.equals()`, or assert explicit properties instead.',
    },
  },
  create(context) {
    const parserServices = context.sourceCode.parserServices;
    if (!parserServices?.program || !parserServices.esTreeNodeToTSNodeMap) {
      return {};
    }
    const checker = parserServices.program.getTypeChecker();

    function report(node, matcher, className) {
      context.report({
        node,
        messageId: 'privateFieldDeepEqual',
        data: {matcher, className},
      });
    }

    function checkArgs(node, matcher) {
      for (const arg of node.arguments) {
        const argType = typeOfNode(parserServices, checker, arg);
        const hit = argType ? findPrivateFieldClass(checker, argType) : null;
        if (hit) {
          report(node, matcher, hit);
          return true;
        }
      }
      return false;
    }

    return {
      CallExpression(node) {
        const {callee} = node;
        if (
          callee.type !== 'MemberExpression' ||
          callee.computed ||
          callee.property.type !== 'Identifier'
        ) {
          return;
        }

        const matcher = callee.property.name;

        // `expect.objectContaining(...)` / `expect.arrayContaining(...)`
        if (
          ASYMMETRIC_MATCHERS.has(matcher) &&
          callee.object.type === 'Identifier' &&
          callee.object.name === 'expect'
        ) {
          checkArgs(node, `expect.${matcher}`);
          return;
        }

        if (!VALUE_MATCHERS.has(matcher) && !CALL_MATCHERS.has(matcher)) {
          return;
        }

        const unwrapped = unwrapExpect(callee.object);
        if (!unwrapped) return;

        if (checkArgs(node, matcher)) return;

        if (!VALUE_MATCHERS.has(matcher) || !unwrapped.actual) return;
        const expectedNode = node.arguments[0];
        if (!expectedNode) return;

        let actualType = typeOfNode(parserServices, checker, unwrapped.actual);
        const expectedType = typeOfNode(parserServices, checker, expectedNode);
        if (!actualType || !expectedType) return;

        if (unwrapped.awaited) {
          actualType = checker.getAwaitedType(actualType) ?? actualType;
        }

        const hit = findPrivateFieldInActual(
          checker,
          actualType,
          expectedNode,
          expectedType,
        );
        if (hit) report(node, matcher, hit);
      },
    };
  },
};

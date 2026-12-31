// SPDX-License-Identifier: MIT
// packages/core/src/pagination/fetchers.ts
import {invariant} from '../invariant.js';
import {originOf, type Origin} from '../redirect/cross-origin.js';
import {PaginationError} from './errors.js';
import {assertSameOriginLink} from './origin-guard.js';
import type {Page} from './page.js';

/**
 * A mutable bag threaded through **every** fetcher call in one walk (PAGE-35).
 *
 * The same instance is passed each time, so a custom retriever can stash cursor or auth state between pages.
 * Cross-call mutation visibility is the *point*, not a hazard to defend against — it is documented here rather
 * than designed away. Single-consumer; needs no synchronization.
 *
 * @public
 */
export interface PagingOptions {
  /** The RFC 8288 link target for the next page (PAGE-34). */
  nextLink?: string | undefined;
  /** The continuation/cursor token fallback for the next page (PAGE-34). */
  continuationToken?: string | undefined;
  /** Custom per-walk state stashed by callers across page requests (PAGE-35). */
  [key: string]: unknown;
}

/**
 * What a fetcher returns: a page it built and does not close, plus how to reach the one after it.
 *
 * @public
 */
export interface FetcherPage<T> {
  /** The constructed page, which owns its underlying response and will be closed by the engine (PAGE-34). */
  readonly page: Page<T>;
  /** The RFC 8288 next link, taking priority over continuationToken (PAGE-34). */
  readonly nextLink?: string | undefined;
  /** The continuation token fallback used when nextLink is absent (PAGE-34). */
  readonly continuationToken?: string | undefined;
}

/**
 * Initialization options for {@link paginateWithFetchers}.
 *
 * @public
 */
export interface FetcherPaginationInit<T> {
  /** Called exactly once, at the start of the walk. Return `undefined` for an empty stream. */
  first: (options: PagingOptions) => Promise<FetcherPage<T> | undefined>;
  /**
   * Called with the previous page's next link, or — only when no link was present — its continuation token.
   * Return `undefined` to end the stream.
   */
  next: (
    key: string,
    options: PagingOptions,
  ) => Promise<FetcherPage<T> | undefined>;
  /** Maximum pages delivered. Unbounded when omitted. */
  maxPages?: number | undefined;
}

/**
 * Drive pagination from caller-supplied per-page fetchers instead of a strategy (PAGE-34).
 *
 * **Ownership**: each fetcher builds a {@link (Page:class)} that owns its response and must **not** close it —
 * ownership transfers to the page, and this engine closes it as the consumer advances and at exhaustion. A
 * fetcher that throws *before* building the page still owns whatever response it opened; this engine never saw
 * it and has no handle with which to close it.
 *
 * **Next link wins** over the continuation token. A blank or whitespace-only link with no fallback token ends
 * the stream, as does an `undefined` return from either fetcher — an `undefined` first page yields an empty
 * stream rather than an error.
 *
 * **Same-origin guard** (AUTH-29; deliberate narrowing of PAGE-19): when a page carries a `nextLink` and the
 * first page exposed a request URL, the resolved link must share the first page's origin (scheme, host, and
 * effective port). Cross-origin or unparseable links throw {@link PaginationError} before calling `next()`.
 * Opaque `continuationToken` values are not treated as URLs.
 *
 * **Single-use** (PAGE-14). This is a page-level view, so its iterator may be obtained at most once; a second
 * `for await` over the same returned value throws rather than silently restarting. Without the guard a second
 * loop would re-run `first()`, breaking PAGE-34's "exactly once" and double-consuming the walk. Call
 * `paginateWithFetchers()` again for a fresh walk — the same restart path `Paginator.pages()` offers.
 *
 * @throws PaginationError on invalid `maxPages` (PAGE-9), repeated iteration (PAGE-14), or a `nextLink`
 *   that resolves to a different origin than the first page's request or cannot be parsed.
 *
 * @public
 */
export function paginateWithFetchers<T>(
  init: FetcherPaginationInit<T>,
): AsyncIterable<Page<T>> {
  if (
    init.maxPages !== undefined &&
    (!Number.isInteger(init.maxPages) || init.maxPages <= 0)
  ) {
    throw new PaginationError(
      `maxPages must be a positive integer; received ${String(init.maxPages)}`,
    );
  }
  invariant(
    typeof init.first === 'function',
    'paginateWithFetchers requires a first-page fetcher',
  );
  invariant(
    typeof init.next === 'function',
    'paginateWithFetchers requires a next-page fetcher',
  );

  let iteratorTaken = false;

  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<Page<T>> {
      if (iteratorTaken) {
        throw new PaginationError(
          'the fetcher pagination view is single-use; its iterator may be obtained at most once',
        );
      }
      iteratorTaken = true;
      yield* driveFetchers(init);
    },
  };
}

interface NextKey {
  readonly kind: 'link' | 'token';
  readonly value: string;
}

function pageUrl<T>(page: Page<T>): URL | undefined {
  const request = page.request as {readonly url?: unknown} | undefined;
  return request?.url instanceof URL ? request.url : undefined;
}

async function* driveFetchers<T>(
  init: FetcherPaginationInit<T>,
): AsyncGenerator<Page<T>> {
  const options: PagingOptions = {};
  let held: Page<T> | undefined;
  let delivered = 0;
  let firstUrl: URL | undefined;
  let initialOrigin: Origin | undefined;

  try {
    let current: FetcherPage<T> | undefined = await init.first(options);
    if (current !== undefined) {
      firstUrl = pageUrl(current.page);
      initialOrigin = firstUrl !== undefined ? originOf(firstUrl) : undefined;
    }

    while (current !== undefined) {
      const page: Page<T> = current.page;
      held = page;
      delivered += 1;
      yield page;

      // PAGE-9: stop *before* fetching the page that would exceed the cap.
      if (init.maxPages !== undefined && delivered >= init.maxPages) return;

      const next: NextKey | undefined = nextKey(current);
      if (next === undefined) return;

      // PAGE-12: release previous page before calling the next fetcher to eliminate connection overlap.
      held = undefined;
      await page.close();

      if (
        next.kind === 'link' &&
        initialOrigin !== undefined &&
        firstUrl !== undefined
      ) {
        assertSameOriginLink(
          initialOrigin,
          next.value,
          pageUrl(page) ?? firstUrl,
        );
      }

      options.nextLink = current.nextLink;
      options.continuationToken = current.continuationToken;
      current = await init.next(next.value, options);
    }
  } finally {
    if (held !== undefined) await held.close();
  }
}

/** PAGE-34: the next link wins; the continuation token is a fallback only when no usable link is present. */
function nextKey<T>(page: FetcherPage<T>): NextKey | undefined {
  const link = page.nextLink?.trim();
  if (link !== undefined && link.length > 0) {
    return {kind: 'link', value: link};
  }
  const token = page.continuationToken?.trim();
  return token !== undefined && token.length > 0
    ? {kind: 'token', value: token}
    : undefined;
}

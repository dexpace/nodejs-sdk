// SPDX-License-Identifier: MIT
// packages/core/src/pagination/cancellation.test.ts
// Exercises: PAGE-25 (the signal reaches every exchange and halts the walk), PAGE-26 (page-granular
// cancellation; a fetched-but-undelivered page is dropped AND closed, throwing abortToSdkError rather than
// ending cleanly — recorded in docs/deviations.md), PAGE-31 (no per-page recursion), PAGE-33 (a response
// that arrives after the abort is closed and discarded).
import {expect, test} from 'bun:test';
import {IoError, TransportFailureError} from '../io/errors.js';
import {CancellationError} from '../seams/transport.js';
import {FakeTransport, countingResponse} from '../testing/fake-transport.js';
import {pageInfo} from './page.js';
import {Paginator} from './paginator.js';
import type {PaginationStrategy} from './strategy.js';
import type {Request} from '../http/request.js';
import type {Response} from '../http/response.js';

const initialRequest = (): Request =>
  ({
    method: 'GET',
    url: new URL('https://api.test/items'),
    headers: {get: () => undefined},
  }) as unknown as Request;

const transportOf = (
  pages: number,
  onClose?: (index: number) => void,
): FakeTransport =>
  new FakeTransport(
    Array.from({length: pages}, (_, i) =>
      countingResponse({
        body: `page-${String(i)}`,
        onCancel: () => onClose?.(i),
      }),
    ),
  );

const endless = (
  items: readonly string[] = ['x'],
): PaginationStrategy<string> => ({
  parse: (_response: Response, template: Request) =>
    Promise.resolve(
      pageInfo(items, {
        method: template.method,
        url: new URL(`${template.url.pathname}?page=next`, template.url),
      } as Request),
    ),
});

test('the signal is threaded into every page exchange (PAGE-25)', async () => {
  const controller = new AbortController();
  const transport = transportOf(5);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: endless(),
    maxPages: 3,
    signal: controller.signal,
  });
  for await (const _page of paginator.pages()) {
    /* drain */
  }
  expect(transport.sentSignals).toHaveLength(3);
  expect(transport.sentSignals.every(s => s === controller.signal)).toBe(true);
});

test('aborting before page 1 rejects with CancellationError and sends nothing (PAGE-25, PAGE-26)', async () => {
  const controller = new AbortController();
  const reason = new Error('already cancelled');
  controller.abort(reason);
  const transport = transportOf(3);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: endless(),
    signal: controller.signal,
  });

  let caughtPages: unknown;
  try {
    for await (const _page of paginator.pages()) {
      /* drain */
    }
  } catch (e: unknown) {
    caughtPages = e;
  }

  expect(caughtPages).toBeInstanceOf(CancellationError);
  expect((caughtPages as CancellationError).cause).toBe(reason);
  expect(transport.sendCount).toBe(0);

  let caughtItems: unknown;
  try {
    for await (const _item of paginator.items()) {
      /* drain */
    }
  } catch (e: unknown) {
    caughtItems = e;
  }

  expect(caughtItems).toBeInstanceOf(CancellationError);
  expect((caughtItems as CancellationError).cause).toBe(reason);
  expect(transport.sendCount).toBe(0);
});

test('aborting mid-walk stops at the next page boundary, closes the held page, and throws CancellationError (PAGE-25, PAGE-26)', async () => {
  const controller = new AbortController();
  const reason = new Error('caller stopped');
  const closed: number[] = [];
  const transport = transportOf(10, index => closed.push(index));
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: endless(),
    signal: controller.signal,
  });

  let delivered = 0;
  let caught: unknown;
  try {
    for await (const _page of paginator.pages()) {
      delivered += 1;
      if (delivered === 2) controller.abort(reason);
    }
  } catch (e: unknown) {
    caught = e;
  }

  // Pre-dispatch abort check ensures Page 3 is never dispatched, closes Page 2, and rejects instead of ending cleanly.
  expect(delivered).toBe(2);
  expect(transport.sendCount).toBe(2);
  expect(closed).toEqual([0, 1]);
  expect(caught).toBeInstanceOf(CancellationError);
  expect((caught as CancellationError).cause).toBe(reason);
});

test('aborting mid-page on items() finishes the current page and throws CancellationError at the page boundary (PAGE-26)', async () => {
  const controller = new AbortController();
  const transport = transportOf(5);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: endless(['a', 'b', 'c']),
    signal: controller.signal,
  });

  const seen: string[] = [];
  let caught: unknown;
  try {
    for await (const item of paginator.items()) {
      seen.push(item);
      if (seen.length === 1) controller.abort('mid-page');
    }
  } catch (e: unknown) {
    caught = e;
  }

  expect(seen).toEqual(['a', 'b', 'c']);
  expect(transport.sendCount).toBe(1);
  expect(caught).toBeInstanceOf(CancellationError);
  expect((caught as CancellationError).cause).toBe('mid-page');
});

test('a page fetched while abort is in flight is closed and discarded, and the walk throws CancellationError (PAGE-26, PAGE-33)', async () => {
  const controller = new AbortController();
  const closed: number[] = [];
  let sendCount = 0;
  let parseCount = 0;
  const transport = {
    send: () => {
      sendCount += 1;
      if (sendCount === 2) {
        controller.abort('in-flight');
      }
      return Promise.resolve(
        countingResponse({
          body: `page-${String(sendCount)}`,
          onCancel: () => closed.push(sendCount),
        }),
      );
    },
    close: () => Promise.resolve(),
  } as unknown as FakeTransport;

  const baseStrategy = endless();
  const strategy: PaginationStrategy<string> = {
    parse(response: Response, template: Request) {
      parseCount += 1;
      return baseStrategy.parse(response, template);
    },
  };

  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy,
    signal: controller.signal,
  });

  const delivered = [];
  let caught: unknown;
  try {
    for await (const page of paginator.pages()) {
      delivered.push(page);
    }
  } catch (e: unknown) {
    caught = e;
  }

  expect(delivered).toHaveLength(1);
  expect(sendCount).toBe(2);
  expect(parseCount).toBe(1);
  // Page 1 closed before Page 2 send, Page 2 closed by post-fetch abort check (PAGE-33).
  expect(closed.sort()).toEqual([1, 2]);
  expect(caught).toBeInstanceOf(CancellationError);
  expect((caught as CancellationError).cause).toBe('in-flight');
});

async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('timed out waiting for AbortSignal to fire'));
    }, 5_000);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      {once: true},
    );
  });
}

test('AbortSignal.timeout firing between pages throws TransportFailureError, not CancellationError (XCUT-3, PAGE-26)', async () => {
  const signal = AbortSignal.timeout(5);
  const transport = transportOf(5);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: endless(['p1a', 'p1b']),
    signal,
  });

  const seen: string[] = [];
  let caught: unknown;
  try {
    for await (const item of paginator.items()) {
      seen.push(item);
      if (seen.length === 2) {
        await waitForAbort(signal);
      }
    }
  } catch (e: unknown) {
    caught = e;
  }

  expect(seen).toEqual(['p1a', 'p1b']);
  expect(transport.sendCount).toBe(1);
  expect(caught).toBeInstanceOf(TransportFailureError);
  expect(caught).not.toBeInstanceOf(CancellationError);
  expect(
    ((caught as TransportFailureError).cause as {name?: string}).name,
  ).toBe('TimeoutError');
});

test('a close error on a held page during pre-dispatch abort is swallowed so CancellationError stays primary (PAGE-26)', async () => {
  const controller = new AbortController();
  const transport = new FakeTransport([
    countingResponse({
      body: 'page-1',
      onCancel: () => {
        throw new IoError('held close failed');
      },
    }),
    countingResponse({body: 'page-2'}),
  ]);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: endless(),
    signal: controller.signal,
  });

  let caught: unknown;
  try {
    for await (const _page of paginator.pages()) {
      controller.abort();
    }
  } catch (e: unknown) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(CancellationError);
  expect(transport.sendCount).toBe(1);
});

test('a close error on a discarded page during post-fetch abort is swallowed so CancellationError stays primary (PAGE-26)', async () => {
  const controller = new AbortController();
  let sends = 0;
  const transport = {
    send: () => {
      sends += 1;
      if (sends === 2) controller.abort();
      return Promise.resolve(
        countingResponse(
          sends === 2
            ? {
                body: `page-${String(sends)}`,
                onCancel: () => {
                  throw new IoError('discard close failed');
                },
              }
            : {body: `page-${String(sends)}`},
        ),
      );
    },
    close: () => Promise.resolve(),
  } as unknown as FakeTransport;
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: endless(),
    signal: controller.signal,
  });

  let caught: unknown;
  try {
    for await (const _page of paginator.pages()) {
      /* drain */
    }
  } catch (e: unknown) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(CancellationError);
  expect(sends).toBe(2);
});

test('aborting after the final page (maxPages or natural end-of-stream) ends cleanly when no next fetch is needed', async () => {
  const capController = new AbortController();
  const capPaginator = new Paginator({
    transport: transportOf(5),
    initialRequest: initialRequest(),
    strategy: endless(),
    maxPages: 1,
    signal: capController.signal,
  });
  let capCount = 0;
  for await (const _page of capPaginator.pages()) {
    capCount += 1;
    capController.abort();
  }
  expect(capCount).toBe(1);

  const eofController = new AbortController();
  const eofPaginator = new Paginator({
    transport: transportOf(1),
    initialRequest: initialRequest(),
    strategy: {
      parse: () => Promise.resolve(pageInfo(['only'])),
    },
    signal: eofController.signal,
  });
  const eofItems: string[] = [];
  for await (const item of eofPaginator.items()) {
    eofItems.push(item);
    eofController.abort();
  }
  expect(eofItems).toEqual(['only']);
});

test('thousands of immediately-resolved pages complete without stack growth (PAGE-31)', async () => {
  const PAGES = 5000;
  const transport = transportOf(PAGES);
  const paginator = new Paginator({
    transport,
    initialRequest: initialRequest(),
    strategy: endless(),
    maxPages: PAGES,
  });

  let count = 0;
  for await (const _page of paginator.pages()) {
    count += 1;
  }

  // A `for await` loop is iterative by construction — the engine structurally cannot recurse per page, which
  // is PAGE-31's own sanctioned escape from building a trampoline.
  expect(count).toBe(PAGES);
});

// SPDX-License-Identifier: MIT
// packages/core/src/pagination/errors.ts
import {DexpaceError} from '../http/errors.js';

/**
 * A misuse, precondition, or non-error-band status failure of the pagination engine: a non-positive page cap at
 * construction (PAGE-9), a second iterator on the single-use page-level view (PAGE-14), or an unexpected
 * non-2xx, non-4xx/5xx HTTP status (such as an unfollowed 3xx) returned by a page exchange.
 *
 * Not used for transport, 4xx/5xx HTTP status, parse, or close failures — those propagate as whatever the
 * underlying layer raised (such as `HttpStatusError` on 4xx/5xx), because PAGE-28 requires the *original*
 * cause to surface rather than a pagination-flavored wrapper.
 *
 * @public
 */
export class PaginationError extends DexpaceError {
  // bun's coverage tool never marks a bodiless subclass's implicit constructor as covered
  // (undercounts function coverage); an explicit forwarding constructor is instrumented
  // correctly and keeps the file above the 80% function-coverage floor without changing behavior.
  // eslint-disable-next-line @typescript-eslint/no-useless-constructor -- see comment above
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

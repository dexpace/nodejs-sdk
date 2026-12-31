// SPDX-License-Identifier: MIT
// packages/core/src/context/errors.ts
import {DexpaceError, brandErrorClass} from '../http/errors.js';

/**
 * `installIfAbsent` found the key already occupied (CTX-8).
 *
 * @internal
 */
export class DuplicateContextKeyError extends DexpaceError {
  static {
    brandErrorClass(this, 'dexpace.error.DuplicateContextKeyError');
  }
  readonly key: symbol;

  constructor(key: symbol, options?: ErrorOptions) {
    super(`context key already registered: ${String(key)}`, options);
    this.key = key;
  }
}

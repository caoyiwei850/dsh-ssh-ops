/**
 * Install method-only classes onto a target class prototype with the exact
 * descriptors a class body would produce (non-enumerable, writable,
 * configurable). Lets one service class be authored across several files
 * without changing its runtime shape: instances, prototype stubs in tests
 * and the Typert descriptor dispatch all see the same methods.
 *
 * Mixin methods must not use `super` (its home object would be the mixin).
 * A name defined twice is a programming error and throws at module load.
 *
 * @template {Function} T
 * @param {T} target
 * @param {Array<Function>} mixins
 * @returns {T}
 */
export function applyMixins(target, mixins) {
  for (const mixin of mixins) {
    for (const key of Reflect.ownKeys(mixin.prototype)) {
      if (key === "constructor") continue;
      if (Object.prototype.hasOwnProperty.call(target.prototype, key)) {
        throw new Error(`applyMixins: ${String(key)} is already defined on ${target.name}`);
      }
      Object.defineProperty(target.prototype, key, Object.getOwnPropertyDescriptor(mixin.prototype, key));
    }
  }
  return target;
}

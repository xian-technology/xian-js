/** A supplied quote can bypass route enumeration. Pool storage keys are text. */
export function assertDistinctPools(path: readonly number[]): void {
  if (new Set(path.map(String)).size !== path.length) {
    throw new RangeError("a swap route cannot repeat a pool");
  }
}

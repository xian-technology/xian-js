/** Pinned pool grammar: deposit/pay append [0, 1]; withdrawal appends [1]. */
export function noteOrigins(ordinals: number[]): number[] {
  const origins: number[] = [];
  for (let i = 0; i < ordinals.length; i++) {
    if (ordinals[i] === 1) origins.push(i);
    else if (ordinals[i] === 0 && ordinals[i + 1] === 1) {
      origins.push(i, i);
      i++;
    } else throw Error("incomplete or invalid finalized output provenance");
  }
  return origins;
}

function sample(size: number): number {
  const bound = 0x100000000 - (0x100000000 % size);
  const value = new Uint32Array(1);
  do {
    globalThis.crypto.getRandomValues(value);
  } while (value[0]! >= bound);
  return value[0]! % size;
}

function pick<T>(pool: T[], count: number): T[] {
  for (let i = 0; i < count; i++) {
    const j = i + sample(pool.length - i);
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, count);
}

/** Uniformly sample without replacement, conditional on every pair having the true pair's origin relationship. */
export function selectRing(origins: number[], inputs: [number, number], exclude: number[] = []) {
  const blocked = new Set(exclude);
  if (origins.length - blocked.size < 100)
    throw Error("at least 100 distinct funded ledger notes are required");
  const [a, b] = inputs;
  let rows: number[][];
  if (origins[a] === origins[b]) {
    const pool: number[][] = [];
    for (let i = 1; i < origins.length; i++)
      if (!blocked.has(i) && !blocked.has(i - 1) && origins[i] === origins[i - 1] && origins[i] !== origins[a])
        pool.push([i - 1, i]);
    if (pool.length < 49)
      throw Error("49 distinct co-created funded candidate pairs are required");
    rows = pick(pool, 49);
  } else {
    const candidates = Array.from(
      { length: origins.length },
      (_, i) => i,
    ).filter((i) => i !== a && i !== b && !blocked.has(i));
    // Each origin contains at most two notes. For m≥98 eligible notes the expected
    // sibling collisions are ≤49/(m−1), so fewer than two draws suffice on average.
    rows = [];
    for (let attempt = 0; attempt < 128 && rows.length === 0; attempt++) {
      const selected = pick(candidates, 98);
      const pairs = Array.from({ length: 49 }, (_, j) =>
        selected.slice(2 * j, 2 * j + 2),
      );
      if (pairs.every(([x, y]) => origins[x!] !== origins[y!])) rows = pairs;
    }
    if (rows.length === 0)
      throw Error("unable to sample 49 distinct mixed-origin candidate pairs");
  }
  const row = sample(50);
  rows.splice(row, 0, inputs.slice());
  for (const pair of rows) if (sample(2)) pair.reverse();
  return { row, refs: rows.flat() };
}

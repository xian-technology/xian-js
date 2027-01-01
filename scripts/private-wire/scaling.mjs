// Sizing sensitivity only. These are published, rounded proof estimates for
// two inputs and two outputs from Lyubashevsky, Nguyen & Seiler, Figure 3.
// https://opencryptology.org/2021/564/versions/20210516T091008Z.pdf#page=12
// No implementation, measured latency or equivalence claim for SMILE.
import { PAY_BYTES } from "../../packages/client/dist/matrict/bytes.js";
import { COMPACT_AUTH_BYTES } from "../../packages/client/dist/transaction.js";

const table = [
  [32, 24],
  [1024, 27],
  [32768, 30],
  [1048576, 33],
  [33554432, 36],
];
const proof = 66864,
  references = 100 * 4;

export function project(signedBytes) {
  if (
    !Number.isSafeInteger(signedBytes) ||
    signedBytes <= PAY_BYTES + 5 + COMPACT_AUTH_BYTES
  )
    throw Error("expected a signed pay frame length");
  const shell = signedBytes - proof - references;
  return table.map(([candidates, paperKB]) => {
    // Interpret each published KB as 1024 bytes for this model. Retain the
    // old 48-byte ring digest in the shell even with the hypothetical ID.
    const overhead = shell + paperKB * 1024;
    return {
      candidates,
      paperKB,
      explicitShared: overhead + 4 * candidates,
      explicitSeparate: overhead + 8 * candidates,
      oneDescriptor: overhead + 48,
    };
  });
}

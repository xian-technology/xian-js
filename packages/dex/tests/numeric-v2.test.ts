import { describe, expect, it } from "vitest";
import {
  fixedText,
  fixedUnits,
  minimumAmountOutV2,
  selectBestXianDexV2ExactInRoute,
  planXianDexV2ExactInExecution,
  deadlineFromNow,
} from "../src/index";

describe("v2 exact-input routing", () => {
  const pairs = [
    {
      id: 1,
      token0: "a",
      token1: "b",
      reserve0: "3",
      reserve1: "6",
      precision0: 2,
      precision1: 2,
    },
    {
      id: 2,
      token0: "b",
      token1: "c",
      reserve0: "5",
      reserve1: "10",
      precision0: 2,
      precision1: 1,
    },
  ];
  it("never routes through a token that takes a fee on transfers", () => {
    const direct = { id: 3, token0: "a", token1: "c", reserve0: "3", reserve1: "6" };
    const best = (fees: string[], fromToken = "a", toToken = "c") =>
      selectBestXianDexV2ExactInRoute({
        pairs: [...pairs, direct],
        fromToken,
        toToken,
        amountIn: "1",
        feeOnTransferTokens: fees,
      })?.path;
    expect(best([])).toEqual([1, 2]);
    expect(best(["b"])).toEqual([3]);
    expect(best(["a", "c"])).toEqual([1, 2]);
    expect(best(["b"], "a", "b")).toEqual([1]);
  });
  it("uses a pair only for a plain one-hop swap on the canonical router", () => {
    const quote = selectBestXianDexV2ExactInRoute({
      pairs,
      fromToken: "a",
      toToken: "b",
      amountIn: "1.23",
      feeBps: 0,
    })!;
    const request = {
      quote,
      recipient: "alice",
      slippageBps: 0,
      allowance: "2",
      deadline: deadlineFromNow(5),
    };
    const plan = planXianDexV2ExactInExecution(request);
    expect(plan.call).toEqual({
      contract: "con_dex",
      function: "swapExactTokenForToken",
      kwargs: {
        amountIn: { __fixed__: "1.23" },
        amountOutMin: { __fixed__: "1.74" },
        pair: 1,
        src: "a",
        to: "alice",
        deadline: request.deadline,
      },
    });
    const fee = planXianDexV2ExactInExecution({
      ...request,
      feeOnTransferTokens: ["b"],
    });
    expect(fee.call.function).toBe(
      "swapExactTokensForTokensSupportingFeeOnTransferTokens",
    );
    expect(fee.call.kwargs.path).toEqual([1]);
    const custom = planXianDexV2ExactInExecution({
      ...request,
      routerContract: "con_other",
    });
    expect(custom.call.function).toBe("swapExactTokensForTokens");
    expect(custom.call.kwargs.path).toEqual([1]);
  });
  it("truncates source and each hop at token precision", () => {
    const quote = selectBestXianDexV2ExactInRoute({
      pairs,
      fromToken: "a",
      toToken: "c",
      amountIn: "1.239",
      feeBps: 0,
    })!;
    expect(quote.amountIn).toBe("1.23");
    expect(quote.hops.map((h) => h.amountOut)).toEqual(["1.74", "2.5"]);
    const plan = planXianDexV2ExactInExecution({
      quote,
      recipient: "alice",
      slippageBps: 100,
      allowance: "1.229999999999999999999999999999",
      deadline: deadlineFromNow(5),
    });
    expect(plan.amountOutMin).toBe("2.4");
    expect(plan.approval?.kwargs.amount).toEqual({ __fixed__: "1.23" });
    expect(plan.call.kwargs).toMatchObject({
      amountIn: { __fixed__: "1.23" },
      amountOutMin: { __fixed__: "2.4" },
      path: [1, 2],
    });
  });
  it("refuses a supplied route that returns through its first pool in reverse", () => {
    const quote = selectBestXianDexV2ExactInRoute({
      pairs,
      fromToken: "a",
      toToken: "c",
      amountIn: "1",
    })!;
    const hop = (pairId: number, fromToken: string, toToken: string) => ({
      ...quote.hops[0]!, pairId, fromToken, toToken,
    });
    const hops = [...quote.hops, hop(3, "c", "d"), hop(4, "d", "b"), hop(1, "b", "a")];
    expect(() => planXianDexV2ExactInExecution({
      quote: { ...quote, hops, path: hops.map((step) => step.pairId) },
      recipient: "alice",
      allowance: "0",
      slippageBps: 100,
      supportingFeeOnTransfer: true,
      deadline: deadlineFromNow(5),
    })).toThrow(/repeat.*pool/);
  });

  it("uses every input digit in slippage and wide integer comparisons", () => {
    expect(fixedText(fixedUnits("9007199254740993.1"))).toBe(
      "9007199254740993.1",
    );
    expect(minimumAmountOutV2("9007199254740993.1", 1)).toBe(
      "9006298534815519.00069",
    );
    const candidate = (id: number, reserve: string) => ({
      id,
      token0: "a",
      token1: "b",
      reserve0: "1",
      reserve1: reserve,
    });
    const quote = selectBestXianDexV2ExactInRoute({
      pairs: [
        candidate(1, "1"),
        candidate(2, "1.000000000000000000000000000002"),
      ],
      fromToken: "a",
      toToken: "b",
      amountIn: "1",
      feeBps: 0,
    });
    expect(quote?.path).toEqual([2]);
    expect(quote?.amountOut).toBe("0.500000000000000000000000000001");
  });
});

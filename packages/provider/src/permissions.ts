import type { XianNumber, XianProviderRequest } from "./provider.js";
import { isTreasuryPayoutCall } from "./treasury.js";

export const XIAN_WALLETCONNECT_NAMESPACE = "xian";

export const XIAN_WALLETCONNECT_METHODS = [
  "xian_requestAccounts",
  "xian_getWalletInfo",
  "xian_accounts",
  "xian_chainId",
  "xian_prepareTransaction",
  "xian_signMessage",
  "xian_signTransaction",
  "xian_sendTransaction",
  "xian_sendCall",
  "xian_watchAsset"
] as const;

export const XIAN_WALLETCONNECT_EVENTS = [
  "accountsChanged",
  "chainChanged",
  "connect",
  "disconnect"
] as const;

export type XianWalletConnectMethod =
  (typeof XIAN_WALLETCONNECT_METHODS)[number];

export type XianWalletConnectEvent =
  (typeof XIAN_WALLETCONNECT_EVENTS)[number];

export type XianAutoApproveMethod =
  | "xian_signTransaction"
  | "xian_sendTransaction"
  | "xian_sendCall";

export type XianDappPolicyArgumentScope = "exact" | "any";

export interface XianDappRequestContext {
  origin: string;
  account: string;
  chainId: string;
  now?: number;
}

export interface XianDappAction {
  method: XianAutoApproveMethod;
  sender?: string;
  chainId?: string;
  contract?: string;
  function?: string;
  chi?: XianNumber | string;
  kwargs?: Record<string, unknown>;
}

export interface XianDappPolicy {
  id: string;
  origin: string;
  account: string;
  chainId: string;
  methods: XianAutoApproveMethod[];
  contract?: string;
  function?: string;
  /** Required positive chi limit; a policy without one never auto-approves. */
  maxChi?: XianNumber | string;
  argumentScope?: XianDappPolicyArgumentScope;
  kwargs?: Record<string, unknown>;
  label?: string;
  createdAt: number;
  updatedAt?: number;
  expiresAt?: number;
  lastUsedAt?: number;
  useCount?: number;
}

export interface XianDappPolicyMatch {
  matched: boolean;
  policy?: XianDappPolicy;
  action?: XianDappAction;
  reason?: string;
}

function firstParamObject(
  params: unknown[] | Record<string, unknown> | undefined
): Record<string, unknown> {
  if (Array.isArray(params)) {
    const [first] = params;
    return isRecord(first) ? first : {};
  }
  return isRecord(params) ? params : {};
}

/** A plain object: not an array, date, map or boxed value, which can carry other data. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function recordAt(root: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = root[key];
  return isRecord(value) ? value : {};
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeNumber(value: unknown): bigint | null {
  if (value == null) {
    return null;
  }
  if (typeof value === "bigint") {
    return value >= 0n ? value : null;
  }
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return null;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (typeof left !== typeof right) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false;
    }
    return (
      left.length === right.length &&
      left.every((entry, index) => deepEqual(entry, right[index]))
    );
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) {
      return false;
    }
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => key in right && deepEqual(left[key], right[key]))
    );
  }
  return false;
}

function normalizeKwargs(
  kwargs: Record<string, unknown> | undefined
): Record<string, unknown> {
  return kwargs ?? {};
}

function policyArgumentScope(
  policy: XianDappPolicy
): XianDappPolicyArgumentScope {
  return policy.argumentScope === "any" ? "any" : "exact";
}

function methodsMatch(
  left: XianAutoApproveMethod[],
  right: XianAutoApproveMethod[]
): boolean {
  return (
    left.length === right.length &&
    left.every((method) => right.includes(method))
  );
}

function policyArgumentsMatch(
  policy: XianDappPolicy,
  actionKwargs: Record<string, unknown> | undefined
): boolean {
  if (policyArgumentScope(policy) === "any") {
    return true;
  }
  return deepEqual(normalizeKwargs(policy.kwargs), normalizeKwargs(actionKwargs));
}

export function xianDappPoliciesHaveSameScope(
  left: XianDappPolicy,
  right: XianDappPolicy
): boolean {
  const leftArgumentScope = policyArgumentScope(left);
  const rightArgumentScope = policyArgumentScope(right);
  return (
    left.origin === right.origin &&
    left.account === right.account &&
    left.chainId === right.chainId &&
    left.contract === right.contract &&
    left.function === right.function &&
    methodsMatch(left.methods, right.methods) &&
    leftArgumentScope === rightArgumentScope &&
    (leftArgumentScope === "any" ||
      deepEqual(normalizeKwargs(left.kwargs), normalizeKwargs(right.kwargs)))
  );
}

export function xianChainIdToCaip2(chainId: string): string {
  if (!chainId.trim()) {
    throw new TypeError("chainId is required");
  }
  return `${XIAN_WALLETCONNECT_NAMESPACE}:${chainId.trim()}`;
}

export function xianAccountToCaip10(chainId: string, account: string): string {
  const normalizedAccount = account.trim();
  if (!normalizedAccount) {
    throw new TypeError("account is required");
  }
  return `${xianChainIdToCaip2(chainId)}:${normalizedAccount}`;
}

export function xianChainIdFromCaip2(value: string): string | null {
  const prefix = `${XIAN_WALLETCONNECT_NAMESPACE}:`;
  return value.startsWith(prefix) && value.length > prefix.length
    ? value.slice(prefix.length)
    : null;
}

export function xianAccountFromCaip10(value: string): {
  chainId: string;
  account: string;
} | null {
  const prefix = `${XIAN_WALLETCONNECT_NAMESPACE}:`;
  if (!value.startsWith(prefix)) {
    return null;
  }
  const withoutNamespace = value.slice(prefix.length);
  const separator = withoutNamespace.lastIndexOf(":");
  if (separator <= 0 || separator === withoutNamespace.length - 1) {
    return null;
  }
  return {
    chainId: withoutNamespace.slice(0, separator),
    account: withoutNamespace.slice(separator + 1)
  };
}

/**
 * The transaction a request asks for, read from the object wallets execute:
 * `params[0].intent` or `params[0].tx.payload`. No other shape is an action.
 */
export function parseXianDappAction(
  request: XianProviderRequest
): XianDappAction | null {
  switch (request.method) {
    case "xian_sendCall": {
      const intent = recordAt(firstParamObject(request.params), "intent");
      const kwargs = isRecord(intent.kwargs) ? intent.kwargs : undefined;
      return {
        method: "xian_sendCall",
        chainId: optionalString(intent.chainId),
        contract: optionalString(intent.contract),
        function: optionalString(intent.function),
        chi: (intent.chiSupplied ?? intent.chi) as XianNumber | string | undefined,
        kwargs
      };
    }
    case "xian_signTransaction":
    case "xian_sendTransaction": {
      const payload = recordAt(recordAt(firstParamObject(request.params), "tx"), "payload");
      const kwargs = isRecord(payload.kwargs) ? payload.kwargs : undefined;
      return {
        method: request.method,
        sender: optionalString(payload.sender),
        chainId: optionalString(payload.chain_id),
        contract: optionalString(payload.contract),
        function: optionalString(payload.function),
        chi: payload.chi_supplied as XianNumber | string | undefined,
        kwargs
      };
    }
    default:
      return null;
  }
}

type PolicyScopeCheck = [
  reason: string,
  fails: (policy: XianDappPolicy, context: XianDappRequestContext, action: XianDappAction) => boolean
];

// Checked in order; the first failing check names why a policy does not apply.
const POLICY_SCOPE_CHECKS: PolicyScopeCheck[] = [
  ["always asked", (_policy, _context, action) => isTreasuryPayoutCall(action)],
  ["policy expired", (policy, context) =>
    policy.expiresAt != null && policy.expiresAt <= (context.now ?? Date.now())],
  ["origin mismatch", (policy, context) => policy.origin !== context.origin],
  ["account mismatch", (policy, context) => policy.account !== context.account],
  ["active chain mismatch", (policy, context) => policy.chainId !== context.chainId],
  ["request chain mismatch", (policy, _context, action) =>
    Boolean(action.chainId) && action.chainId !== policy.chainId],
  ["sender mismatch", (policy, _context, action) =>
    Boolean(action.sender) && action.sender !== policy.account],
  ["method mismatch", (policy, _context, action) => !policy.methods.includes(action.method)],
  ["contract mismatch", (policy, _context, action) =>
    Boolean(policy.contract) && action.contract !== policy.contract],
  ["function mismatch", (policy, _context, action) =>
    Boolean(policy.function) && action.function !== policy.function],
  // A stored policy without a positive limit would approve unbounded fees.
  ["chi limit missing", (policy) => {
    const limit = normalizeNumber(policy.maxChi);
    return limit == null || limit <= 0n;
  }],
  ["chi limit exceeded", (policy, _context, action) => {
    const limit = normalizeNumber(policy.maxChi);
    const actionChi = normalizeNumber(action.chi);
    return limit == null || actionChi == null || actionChi > limit;
  }],
  ["arguments mismatch", (policy, _context, action) => !policyArgumentsMatch(policy, action.kwargs)]
];

export function evaluateXianDappPolicy(
  policy: XianDappPolicy,
  context: XianDappRequestContext,
  request: XianProviderRequest
): XianDappPolicyMatch {
  const action = parseXianDappAction(request);
  if (!action) {
    return { matched: false, reason: "request is not auto-approvable" };
  }

  const failed = POLICY_SCOPE_CHECKS.find(([, fails]) => fails(policy, context, action));
  if (failed) {
    return { matched: false, action, reason: failed[0] };
  }

  return { matched: true, policy, action };
}

export function findMatchingXianDappPolicy(
  policies: XianDappPolicy[],
  context: XianDappRequestContext,
  request: XianProviderRequest
): XianDappPolicyMatch {
  let lastAction: XianDappAction | undefined;
  for (const policy of policies) {
    const match = evaluateXianDappPolicy(policy, context, request);
    if (match.matched) {
      return match;
    }
    lastAction = match.action ?? lastAction;
  }
  return {
    matched: false,
    action: lastAction ?? parseXianDappAction(request) ?? undefined,
    reason: policies.length === 0 ? "no policies" : "no matching policy"
  };
}

function policyTarget(action: XianDappAction): { contract: string; fn: string } | null {
  const contract = action.contract?.trim();
  const fn = action.function?.trim();
  // Without a positive chi limit the policy would auto-approve unbounded fees.
  const chi = normalizeNumber(action.chi);
  if (!contract || !fn || chi == null || chi <= 0n) {
    return null;
  }
  return { contract, fn };
}

/**
 * Build a trusted-dapp policy from an approved request, or null when the
 * request cannot be scoped. The request's chi becomes the policy's `maxChi`;
 * a request without a known positive chi yields null so a policy can never
 * auto-approve unbounded fees. Payouts of the treasury never get one.
 */
export function createXianDappPolicyForRequest(input: {
  id: string;
  origin: string;
  account: string;
  chainId: string;
  request: XianProviderRequest;
  now: number;
  expiresAt?: number;
  label?: string;
  argumentScope?: XianDappPolicyArgumentScope;
}): XianDappPolicy | null {
  const action = parseXianDappAction(input.request);
  const target = action ? policyTarget(action) : null;
  if (!action || !target || isTreasuryPayoutCall(action)) {
    return null;
  }
  const { contract, fn } = target;
  const argumentScope = input.argumentScope === "any" ? "any" : "exact";
  return {
    id: input.id,
    origin: input.origin,
    account: input.account,
    chainId: input.chainId,
    methods: [action.method],
    contract,
    function: fn,
    maxChi: action.chi,
    argumentScope,
    kwargs: argumentScope === "exact" ? normalizeKwargs(action.kwargs) : undefined,
    label: input.label ?? `${contract}.${fn}`,
    createdAt: input.now,
    updatedAt: input.now,
    expiresAt: input.expiresAt
  };
}

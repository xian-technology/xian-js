import { NO_COMMAS } from "./decimal-input.js";
import { fixed } from "./numeric.js";
import { costsMore, endangersValidator, type StakePosition, type StakingOverview, type StakingTerms, type StakingValidator, type StakingValidatorState } from "./staking.js";

const SHOWN_DECIMALS = 8;

/** An amount as a person reads it: `1,234.5`. It is cut after 8 decimals, and a smaller rest is not called 0. */
export function stakeAmountText(amount: string): string {
  const [whole = "0", rest = ""] = fixed(amount).__fixed__.split(".");
  const fraction = rest.slice(0, SHOWN_DECIMALS).replace(/0+$/, "");
  if (whole === "0" && fraction === "" && rest !== "") return `less than 0.${"0".repeat(SHOWN_DECIMALS - 1)}1`;
  return whole.replace(/\B(?=(\d{3})+$)/g, ",") + (fraction && `.${fraction}`);
}

/** The exact amount somebody typed; the error says what to type instead. */
export function readStakeAmount(text: string): string {
  const typed = text.trim();
  if (typed.includes(",")) throw new TypeError(NO_COMMAS);
  let amount = "0";
  if (/^(\d+\.?\d*|\.\d+)$/.test(typed)) {
    try {
      amount = fixed(typed).__fixed__;
    } catch {
      // More digits than the network has.
    }
  }
  if (amount === "0") throw new TypeError("Enter an amount like 1000 or 0.5.");
  return amount;
}

export function daysText(days: number): string {
  return days === 1 ? "1 day" : `${days} days`;
}

/** What a validator is doing, for a label, and what that means for stake there if it is not all well. */
export function validatorStatus({ state, penalty }: StakingValidator): { label: string; text: string | null } {
  const status = STATUS[state];
  return penalty ? { label: "Penalty open", text: status.text ? `${status.text} ${PENALTY}` : PENALTY } : status;
}

const PENALTY = "A penalty for this validator is being decided. Until then nothing can be staked, taken out or moved, and stake there can shrink.";
const LEAVE = "Take your stake out and choose another validator.";
const STATUS: Record<StakingValidatorState, { label: string; text: string | null }> = {
  earning: { label: "Active", text: null },
  waiting: { label: "Not active yet", text: "This validator is not active yet. Until it is, stake there earns nothing." },
  low: { label: "Too little stake", text: "This validator has less stake than it needs to be active. While it is not active, stake there earns nothing." },
  jailed: { label: "Shut out", text: "The network has shut this validator out for a fault. Until it is let in again, stake there earns nothing." },
  leaving: { label: "Stops soon", text: `This validator stops soon. From then on, stake there earns nothing. ${LEAVE}` },
  left: { label: "Stopped", text: `This validator has stopped, so stake there earns nothing. ${LEAVE}` }
};

/** What somebody has to know before the first transaction of staking. */
export function stakeFacts({ days }: StakingTerms, { fee }: StakingValidator): string[] {
  return [
    `Taking it out again takes ${daysText(days)}. In that time it earns nothing.`,
    "If the validator breaks the rules, the network takes a part of its stake, and the same part of yours.",
    `Rewards come from the fees people pay on the network. That can be very little, and nobody can promise an amount. The validator keeps ${fee} % of them.`
  ];
}

/** What happens when `amount` is taken out, and what it does to the validator if that matters. */
export function takeOutFacts(overview: StakingOverview, { validator, amount: held }: StakePosition, amount: string): { facts: string[]; warning: string | null } {
  if (held === "0") {
    return { facts: ["Penalties have taken all of this stake. This only takes the entry off your list."], warning: null };
  }
  const { days, minimumTotal, voted } = overview.terms;
  return {
    facts: [
      `The money is free ${validator.state === "left" ? "at the latest in" : "in"} ${daysText(days)}. Then you move it to your wallet with a second transaction. The wallet reminds you.`,
      "Until then it earns nothing, and a penalty for the validator can still reduce it."
    ],
    warning: endangersValidator(overview, validator, amount)
      ? `Without this the validator has less than ${stakeAmountText(minimumTotal)} XIAN in total and stops being active${voted ? " until the other validators let it in again" : ""}. ` +
        "All stake left there, yours and that of others, then earns nothing."
      : null
  };
}

const COST_WARNINGS = {
  stake: "Taking it out again costs more than this amount.",
  takeOut: "The fees for taking this out and moving it to your wallet are higher than what you get.",
  collect: "The fee is higher than the rewards. Wait until more has come together.",
  fetch: "The fee is higher than what you get."
};

/** Says so if a step brings less than it costs. `amount` is what goes in or comes out, `chi` what the step takes. */
export function costWarning(step: keyof typeof COST_WARNINGS, amount: string, chi: number, chiRate: number | null): string | null {
  const both = step === "stake" || step === "takeOut";
  return chiRate !== null && costsMore(amount, chi, chiRate, both) ? COST_WARNINGS[step] : null;
}

const NOT_YET = "The network has not reached the date yet. Try again in a minute.";
const TAKES_NOTHING = "This validator takes no new stake now. Choose another one.";
const REFUSALS: [reason: string, sentence: string][] = [
  ["Validator penalty pending.", "A penalty for this validator is being decided. Until then nothing can be staked, taken out or moved. Try again later."],
  ["Closed.", TAKES_NOTHING],
  ["Delegation pool fully slashed.", TAKES_NOTHING],
  ["Not enough delegated stake.", "Your stake is worth less than this now. Look at the amount again."],
  ["Undelegation too small.", "This amount is too small. Take out a larger amount."],
  ["Unbond time anchor pending.", NOT_YET],
  ["Unbond is still locked.", NOT_YET],
  ["Unbond already claimed.", "This is already in your wallet."],
  ["hybrid authorization is required by this network", "This account has no keys for this network yet. Create them in Settings, Hybrid account keys."],
  ["Use bond_self.", "This is your own validator. Its stake is managed with the validator's tools, not here."]
];

/** What to do about a refusal of the contract, or null if the message is none of them. */
export function stakingRefusal(message: string): string | null {
  const reason = /^AssertionError\('(.*)'\)$/s.exec(message)?.[1] ?? message.replace(/^This transaction would fail: /, "");
  if (reason.startsWith("Not enough coins approved to send.")) return "The permission for this amount is missing. Start again with the first step.";
  if (reason.startsWith("Not enough coins to send.")) return "Your balance does not cover this. Choose a smaller amount.";
  return REFUSALS.find(([known]) => known === reason)?.[1] ?? null;
}

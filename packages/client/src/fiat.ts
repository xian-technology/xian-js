import { fixedValueText } from "./numeric.js";

/** What the balance can be shown in: every one has a rate from the European Central Bank. */
export const FIAT_CURRENCIES = {
  USD: { name: "US dollar", decimals: 2 },
  EUR: { name: "Euro", decimals: 2 },
  GBP: { name: "British pound", decimals: 2 },
  CHF: { name: "Swiss franc", decimals: 2 },
  JPY: { name: "Japanese yen", decimals: 0 },
  CNY: { name: "Chinese yuan", decimals: 2 },
  AUD: { name: "Australian dollar", decimals: 2 },
  CAD: { name: "Canadian dollar", decimals: 2 },
  INR: { name: "Indian rupee", decimals: 2 },
  BRL: { name: "Brazilian real", decimals: 2 },
  KRW: { name: "South Korean won", decimals: 0 },
  TRY: { name: "Turkish lira", decimals: 2 },
  PLN: { name: "Polish zloty", decimals: 2 },
  SEK: { name: "Swedish krona", decimals: 2 }
} as const;
export type FiatCurrency = keyof typeof FIAT_CURRENCIES;

/** Why there is no fiat amount, in words for the user. */
export class FiatProblem extends Error {}

const positive = (value: unknown): number | null => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

/** Dollars for one XIAN, by the reserves of its pool with a token that is worth a dollar. */
export async function loadXianDollars(
  rpc: { getState(contract: string, variable: string, keys?: string[]): Promise<unknown> },
  dollarToken: string
): Promise<number> {
  // The DEX files a pool under its two tokens in this order.
  const tokens = ["currency", dollarToken].sort();
  const pool = await rpc.getState("con_pairs", "toks_to_pair", tokens);
  const reserve = async (token: string) => {
    const value = await rpc.getState("con_pairs", "pairs", [String(pool), `reserve${tokens.indexOf(token)}`]);
    return positive(fixedValueText(value) ?? value);
  };
  const [xian, dollars] = pool == null ? [null, null] : await Promise.all([reserve("currency"), reserve(dollarToken)]);
  if (!xian || !dollars) throw new FiatProblem("There is no price for XIAN on this network yet.");
  return dollars / xian;
}

const RATE_LASTS_MS = 60 * 60_000;
const ANSWER_WITHIN_MS = 8_000;
const rates = new Map<FiatCurrency, { rate: number; loadedAt: number }>();

/** What a dollar costs in the currency. The service learns the currency, nothing about the wallet. */
export async function loadDollarRate(currency: FiatCurrency): Promise<number> {
  if (currency === "USD") return 1;
  const known = rates.get(currency);
  if (known && Date.now() - known.loadedAt < RATE_LASTS_MS) return known.rate;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ANSWER_WITHIN_MS);
  try {
    const answer = await fetch(`https://api.frankfurter.dev/v1/latest?base=USD&symbols=${currency}`, { signal: abort.signal });
    const rate = answer.ok ? positive((await answer.json())?.rates?.[currency]) : null;
    if (!rate) throw new Error("no rate");
    rates.set(currency, { rate, loadedAt: Date.now() });
    return rate;
  } catch {
    throw new FiatProblem(`The ${currency} exchange rate could not be loaded.`);
  } finally {
    clearTimeout(timer);
  }
}

/** An estimate for reading, never for paying. */
export function formatFiat(balance: string | null | undefined, price: number, currency: FiatCurrency): string {
  if (balance == null) return "—";
  const { decimals } = FIAT_CURRENCIES[currency];
  const value = Number(balance) * price;
  const smallest = 10 ** -decimals;
  const digits = { minimumFractionDigits: decimals, maximumFractionDigits: decimals };
  const text = (amount: number) => amount.toLocaleString("en-US", digits);
  return value > 0 && value < smallest ? `< ${text(smallest)}` : text(value);
}

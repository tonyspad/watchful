/**
 * API-equivalent pricing per million tokens (Anthropic first-party rates, cached 2026-06).
 * Subscription users are not billed per token; these numbers make waste legible, not invoiced.
 */
interface Price { input: number; output: number; cacheWrite: number; cacheRead: number }

const TABLE: [RegExp, Price][] = [
  [/fable-5|mythos-5/, { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 }],
  [/opus-5|opus-4-[678]/, { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 }],
  [/sonnet-5/, { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 }],
  [/sonnet-4-6/, { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 }],
  [/haiku-4-5/, { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 }],
];
const DEFAULT: Price = { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 };

/** The models a note about model fit calls expensive (ADR-0062 item 1). */
export const isTopTier = (model?: string): boolean => Boolean(model) && /fable-5|mythos-5|opus-/.test(model!);

/** The model that note recommends for small jobs: its id for pricing, its name, and what `/model` takes. */
export const CHEAPER = { id: "claude-sonnet-5", name: "Sonnet", alias: "sonnet" };

function priceFor(model?: string): Price {
  if (!model) return DEFAULT;
  for (const [re, p] of TABLE) if (re.test(model)) return p;
  return DEFAULT;
}

export function usd(
  tokens: { input?: number; output?: number; cacheWrite?: number; cacheRead?: number },
  model?: string,
): number {
  const p = priceFor(model);
  return (
    ((tokens.input ?? 0) * p.input +
      (tokens.output ?? 0) * p.output +
      (tokens.cacheWrite ?? 0) * p.cacheWrite +
      (tokens.cacheRead ?? 0) * p.cacheRead) /
    1e6
  );
}

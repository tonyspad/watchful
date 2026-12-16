/** The numbers the live hook (./run.ts) flags on. */
/** When the hook flags a call: the same input failing, the same input repeated, a result this large. */
export const DEFAULT_THRESHOLDS = {
    failureLoopMin: 3,
    repeatCallMin: 4,
    oversizedResultBytes: 50_000,
};
/** A session this long and this heavy gets one carry flag from the hook. */
export const CARRY = { contextTokens: 300_000, minTurns: 200 };
/**
 * When the model-fit note fires (ADR-0062 item 1): the session's first `jobs` requests each stayed within
 * `maxOutput` output tokens and `maxCalls` tool calls, with the context still under `maxContext`. `stopAfter`
 * showings in a row with no switch end the note for good (item 4).
 */
export const FIT = { jobs: 5, maxOutput: 1500, maxCalls: 3, maxContext: 60_000, stopAfter: 3 };

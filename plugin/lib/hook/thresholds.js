/** The numbers the live hook (./run.ts) flags on. */
/** When the hook flags a call: the same input failing, the same input repeated, a result this large. */
export const DEFAULT_THRESHOLDS = {
    failureLoopMin: 3,
    repeatCallMin: 4,
    oversizedResultBytes: 50_000,
};
/** A session this long and this heavy gets one carry flag from the hook. */
export const CARRY = { contextTokens: 300_000, minTurns: 200 };

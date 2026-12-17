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
 * When the model-fit note fires (ADR-0064 item 1): at least `jobs` requests are finished, every one was chat or
 * document work on a top model, and the saving per request so far, over `paybackJobs` more requests, covers the
 * cache the cheaper model would re-write. `stopAfter` showings in a row with no switch pause the note for
 * `pauseDays` days (item 4).
 */
export const FIT = { jobs: 5, paybackJobs: 5, stopAfter: 3, pauseDays: 10 };

/** Tools that make a request more than chat or document work (ADR-0064 item 2). */
export const HEAVY_TOOLS = new Set(["Bash", "Agent", "Task", "Workflow", "NotebookEdit"]);

/** Tools that mark a request as planning, which the note never counts as chat (ADR-0064 item 3). */
export const PLAN_TOOLS = new Set(["EnterPlanMode", "ExitPlanMode"]);

/** Tools that write a file. Writing a file that is not prose is heavy work. */
export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);

/** Files the note counts as documents. */
export const PROSE_FILE = /\.(md|mdx|txt|rst|rtf|docx?)$/i;

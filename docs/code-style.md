# Code style

Rules for `src/` and `test/`. `npm run check` enforces the mechanical ones (typecheck with `noUnusedLocals` and
`noUnusedParameters`, then tests). The rest are for review.

## Shape

- One helper per job. A helper that two modules need moves to `src/util/`, and the copies go away.
- Functions stay under about 60 lines. Split by step, and name each step.
- No nested ternaries. Use a `switch`, an early `return`, or a small named function.
- Lines stay under 120 characters. Long HTML templates become an array of parts joined with `""`, or named
  pieces built first. Inline CSS, inline browser scripts and long regular-expression
  literals are data and are exempt.
- HTML lives only in template modules (`render.ts`, `html.ts`). Logic modules return data.
- Mark an intentionally unused parameter with a leading `_`.

## Traceability

- The why lives in ADRs (`docs/decisions/`). Code comments explain behavior and may cite `ADR-NNNN item k`.
- What was built and when lives in commit messages, which name the ticket.
- Code comments never cite ticket numbers. Scratch tickets move and get renumbered, so the reference rots.

## Refactors

- A refactor must not change output. For HTML, render the live pages before and after and compare byte for
  byte.

/** Day arithmetic and date stamps. */

export const DAY_MS = 86_400_000;

/** YYYY-MM-DD in UTC. Use for file names and stored keys that must sort and not depend on the zone. */
export const isoDay = (d: Date = new Date()): string => d.toISOString().slice(0, 10);

/** YYYY-MM-DD in the user's time zone. Use for anything a person reads as "today". */
export const localDay = (d: Date = new Date()): string => d.toLocaleDateString("en-CA");

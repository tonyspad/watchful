import { homedir } from "node:os";
import { join } from "node:path";

/** Where Watchful keeps its data: $WATCHFUL_HOME, or ~/.watchful. */
export const watchfulHome = (): string => process.env.WATCHFUL_HOME ?? join(homedir(), ".watchful");

import type { Ctx } from "../context.ts";

/**
 * One bot feature. To add a feature: create a new file in this folder that
 * exports a Handler, then add it to the list in handlers/index.ts.
 */
export type Handler = {
  /** Short name, used in logs. */
  name: string;
  /** Return true if this handler should take the update. */
  matches(ctx: Ctx): boolean;
  handle(ctx: Ctx): Promise<void>;
};

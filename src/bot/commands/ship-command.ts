import type { Context } from "grammy";
import { createIncomingPrompt } from "../../app/types/prompt.js";
import { parseCommandArguments } from "../../autopilot/job-command-helpers.js";
import { t } from "../../i18n/index.js";
import { getIncomingPrompt } from "../handlers/rich-message-handler.js";
import { processUserPrompt, type ProcessPromptDeps } from "../handlers/prompt.js";

export interface ShipCommandOptions {
  processPrompt?: typeof processUserPrompt;
}

/**
 * `/ship <task>` forwards the task into the normal prompt path. The forwarded
 * text keeps the `/ship ` prefix so the OpenCode orchestrator agent recognizes
 * the dispatch intent; the bot itself never dispatches or runs the runner.
 */
export async function shipCommand(
  ctx: Context,
  deps: ProcessPromptDeps,
  options: ShipCommandOptions = {},
): Promise<void> {
  const remainder = parseCommandArguments(ctx.message?.text, "ship");
  if (!remainder) {
    await ctx.reply(t("autopilot.ship.usage"));
    return;
  }

  const incoming = getIncomingPrompt(ctx) ?? createIncomingPrompt("");
  const input = {
    ...incoming,
    text: `/ship ${remainder}`,
  };
  const dispatch = options.processPrompt ?? processUserPrompt;
  await dispatch(ctx, input, deps);
}

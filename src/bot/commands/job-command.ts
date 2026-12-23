import type { CommandContext, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import {
  buildJobDetailsText,
  buildJobDisambiguationView,
  formatJobNotFound,
  parseCommandArguments,
  parseJobIdArgument,
  resolveJobQuery,
} from "../../autopilot/job-command-helpers.js";
import { isValidJobId } from "../../autopilot/job-store.js";
import type { JobMonitorService } from "../../autopilot/job-monitor-service.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";

export type JobCommandDeps = Pick<AppContainer, "autopilotJobMonitor">;

export interface JobCommandOptions {
  now?: () => number;
}

function getEnabledJobStore(monitor: JobMonitorService | null): ReturnType<JobMonitorService["getJobStore"]> | null {
  if (!monitor) return null;
  const jobStore = monitor.getJobStore();
  if (jobStore.getConfiguredRoots().length === 0) return null;
  return jobStore;
}

export async function jobCommand(
  ctx: CommandContext<Context>,
  deps: JobCommandDeps,
  options: JobCommandOptions = {},
): Promise<void> {
  const jobStore = getEnabledJobStore(deps.autopilotJobMonitor);
  if (!jobStore) {
    await ctx.reply(t("autopilot.jobs.disabled"));
    return;
  }

  const args = parseCommandArguments(ctx.message?.text, "job");
  const query = parseJobIdArgument(args);
  if (!query) {
    await ctx.reply(t("autopilot.job.usage"));
    return;
  }
  if (!isValidJobId(query)) {
    await ctx.reply(t("autopilot.job.invalid_id"));
    return;
  }

  try {
    const jobs = await jobStore.listJobs();
    const result = resolveJobQuery(jobs, query);
    if (result.kind === "not_found" || !result.job) {
      if (result.kind === "ambiguous") {
        const view = buildJobDisambiguationView(result.matches, query);
        await ctx.reply(view.text, { reply_markup: view.keyboard });
        return;
      }
      await ctx.reply(formatJobNotFound(query));
      return;
    }
    await ctx.reply(buildJobDetailsText(result.job, (options.now ?? Date.now)()));
  } catch (error) {
    logger.error("[AutopilotJobCommand] Failed to load job details:", error);
    await ctx.reply(t("autopilot.jobs.load_error"));
  }
}

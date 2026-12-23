import type { CommandContext, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import {
  buildJobsView,
  filterJobsForProject,
  parseCommandArguments,
  parseJobsCommandArgs,
  sortJobsRecent,
} from "../../autopilot/job-command-helpers.js";
import type { JobMonitorService } from "../../autopilot/job-monitor-service.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";

export type JobsCommandDeps = Pick<AppContainer, "autopilotJobMonitor">;

export interface JobsCommandOptions {
  getProject?: () => { worktree: string; name?: string | undefined } | undefined;
  now?: () => number;
}

function getEnabledJobStore(monitor: JobMonitorService | null): ReturnType<JobMonitorService["getJobStore"]> | null {
  if (!monitor) return null;
  const jobStore = monitor.getJobStore();
  if (jobStore.getConfiguredRoots().length === 0) return null;
  return jobStore;
}

export async function jobsCommand(
  ctx: CommandContext<Context>,
  deps: JobsCommandDeps,
  options: JobsCommandOptions = {},
): Promise<void> {
  const jobStore = getEnabledJobStore(deps.autopilotJobMonitor);
  if (!jobStore) {
    await ctx.reply(t("autopilot.jobs.disabled"));
    return;
  }

  const args = parseCommandArguments(ctx.message?.text, "jobs");
  const parsed = parseJobsCommandArgs(args);
  if ("error" in parsed) {
    await ctx.reply(t("autopilot.jobs.usage"));
    return;
  }

  try {
    const project = (options.getProject ?? getCurrentProject)();
    const projectPath = project?.worktree;
    let scope = parsed.scope;
    if (scope === "current" && !projectPath) {
      // No current project selected: fall back to all allowed projects.
      scope = "all";
    }

    const scanned = await jobStore.scanJobs();
    const scopedJobs =
      scope === "all"
        ? scanned.jobs
        : await filterJobsForProject(scanned.jobs, projectPath as string);
    const view = buildJobsView(sortJobsRecent(scopedJobs), {
      scope,
      page: parsed.page,
      projectName: project?.name ?? (projectPath ? projectPath.split(/[\\/]/).pop() : undefined),
      nowMs: (options.now ?? Date.now)(),
    });

    await ctx.reply(view.text, { reply_markup: view.keyboard });
  } catch (error) {
    logger.error("[AutopilotJobsCommand] Failed to load jobs:", error);
    await ctx.reply(t("autopilot.jobs.load_error"));
  }
}

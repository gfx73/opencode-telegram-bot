import type { Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import {
  AUTOPILOT_CALLBACK_PREFIX,
  buildJobDetailsText,
  buildJobsView,
  filterJobsForProject,
  findJobByHash,
  formatJobNotFound,
  parseJobsCallbackData,
  sortJobsRecent,
} from "../../autopilot/job-command-helpers.js";
import type { JobMonitorService } from "../../autopilot/job-monitor-service.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";

export type AutopilotCallbackDeps = Pick<AppContainer, "autopilotJobMonitor">;

export interface AutopilotCallbackOptions {
  getProject?: () => { worktree: string; name?: string | undefined } | undefined;
  now?: () => number;
}

function getEnabledJobStore(monitor: JobMonitorService | null): ReturnType<JobMonitorService["getJobStore"]> | null {
  if (!monitor) return null;
  const jobStore = monitor.getJobStore();
  if (jobStore.getConfiguredRoots().length === 0) return null;
  return jobStore;
}

export async function handleAutopilotCallback(
  ctx: Context,
  deps: AutopilotCallbackDeps,
  options: AutopilotCallbackOptions = {},
): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data?.startsWith(AUTOPILOT_CALLBACK_PREFIX)) {
    return false;
  }

  const parsed = parseJobsCallbackData(data);
  if (!parsed) {
    await ctx.answerCallbackQuery({ text: t("callback.unknown_command") });
    return true;
  }

  const jobStore = getEnabledJobStore(deps.autopilotJobMonitor);
  if (!jobStore) {
    await ctx.answerCallbackQuery({
      text: t("autopilot.jobs.disabled"),
      show_alert: true,
    });
    return true;
  }

  try {
    if (parsed.kind === "job") {
      const jobs = await jobStore.listJobs();
      const job = findJobByHash(jobs, parsed.hash);
      if (!job) {
        await ctx.answerCallbackQuery({
          text: formatJobNotFound(parsed.hash),
          show_alert: true,
        });
        return true;
      }
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(buildJobDetailsText(job, (options.now ?? Date.now)()), {
        reply_markup: { inline_keyboard: [] },
      });
      return true;
    }

    const project = (options.getProject ?? getCurrentProject)();
    const projectPath = project?.worktree;
    let scope = parsed.scope;
    if (scope === "current" && !projectPath) {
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
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(view.text, { reply_markup: view.keyboard });
    return true;
  } catch (error) {
    logger.error("[AutopilotCallback] Failed to handle callback:", error);
    await ctx
      .answerCallbackQuery({ text: t("callback.processing_error") })
      .catch(() => {});
    return true;
  }
}

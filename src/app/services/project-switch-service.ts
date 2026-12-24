import type { Context } from "grammy";
import type {
  ForceReply,
  InlineKeyboardMarkup,
  ReplyKeyboardMarkup,
  ReplyKeyboardRemove,
} from "grammy/types";
import type { ProjectInfo } from "../types/project.js";
import type { ModelInfo } from "../types/model.js";
import { clearProject, setCurrentProject } from "../stores/settings-store.js";
import { getCurrentSession } from "./session-service.js";
import { leaveSessionOnSwitch } from "./session-leave-service.js";
import type { DetachSessionDeps } from "./attach-service.js";
import { stopEventListening } from "../../opencode/events.js";
import { getStoredAgent, resolveProjectAgent } from "./agent-selection-service.js";
import { getStoredModel } from "./model-selection-service.js";
import { formatVariantForButton } from "./variant-selection-service.js";
import type { AppContainer } from "../bootstrap/app-container.js";
import { config } from "../../config.js";

interface ProjectSwitchContextInfo {
  tokensUsed: number;
  tokensLimit: number;
}

type ProjectSwitchReplyMarkup =
  InlineKeyboardMarkup | ReplyKeyboardMarkup | ReplyKeyboardRemove | ForceReply;

export interface ProjectSwitchPresentation {
  initializeKeyboard(ctx: Context): void;
  refreshContextLimit(): Promise<number>;
  updateKeyboardContext(contextInfo: ProjectSwitchContextInfo): void;
  updateKeyboardAgent(agent: string): void;
  createMainKeyboard(
    agent: string,
    model: ModelInfo,
    contextInfo: ProjectSwitchContextInfo,
    variantName: string,
  ): ProjectSwitchReplyMarkup;
}

export type ProjectSwitchDeps = DetachSessionDeps &
  Pick<AppContainer, "assistantRunState" | "foregroundSessionState" | "resetInteractions">;

interface SwitchToProjectOptions extends ProjectSwitchDeps {
  ensureEventSubscription?: AppContainer["ensureEventSubscription"] | undefined;
  presentation: ProjectSwitchPresentation;
  /** The selected session is read-only; its missing folder is not subscribed to. */
  readOnly?: boolean | undefined;
}

function readCurrentSession() {
  try {
    return getCurrentSession?.() ?? null;
  } catch {
    return null;
  }
}

export async function switchToProject(
  ctx: Context,
  project: ProjectInfo | undefined,
  reason: string,
  options: SwitchToProjectOptions,
) {
  const previousSession = readCurrentSession();
  await leaveSessionOnSwitch(previousSession, options, reason);
  if (!config.bot.trackBackgroundSessions) stopEventListening();
  if (project) setCurrentProject(project);
  else clearProject();

  options.presentation.initializeKeyboard(ctx);
  if (config.bot.trackBackgroundSessions && !options.readOnly) {
    await options.ensureEventSubscription?.(project?.worktree);
  }

  const contextLimit = await options.presentation.refreshContextLimit();
  options.presentation.updateKeyboardContext({ tokensUsed: 0, tokensLimit: contextLimit });

  const currentAgent = await resolveProjectAgent(getStoredAgent());
  const currentModel = getStoredModel();
  const contextInfo = { tokensUsed: 0, tokensLimit: contextLimit };
  const variantName = formatVariantForButton(currentModel.variant || "default");
  options.presentation.updateKeyboardAgent(currentAgent);

  return options.presentation.createMainKeyboard(
    currentAgent,
    currentModel,
    contextInfo,
    variantName,
  );
}

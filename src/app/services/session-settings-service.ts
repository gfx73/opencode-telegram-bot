/**
 * Session Settings Service - adopts the agent and model a session last ran with
 */
import type { Session } from "@opencode-ai/sdk/v2";
import { selectAgent } from "./agent-selection-service.js";
import { getStoredModel, resolveModelToAdopt, selectModel } from "./model-selection-service.js";
import { isSameModel, type ModelInfo } from "../types/model.js";
import { isSessionNonInteractive } from "./session-metadata-cache.js";
import { isSessionReadOnly } from "./folder-presence-service.js";
import { logger } from "../../utils/logger.js";

export interface ApplySessionSettingsOptions {
  /** Already determined read-only state; otherwise checked from the session folder. */
  readOnly?: boolean | undefined;
}

/**
 * Apply the agent and model stored on a session to the current settings.
 * Agent and model are adopted independently: a session that carries only one of
 * them changes only that one, and a session that was never prompted changes
 * nothing. The variant is part of the model record and is never adopted on its
 * own, so a model without a variant is stored at "default". A model OpenCode no
 * longer offers is replaced by the config model, or not adopted at all.
 * Noninteractive task sessions and read-only missing-folder sessions never change the
 * stored chat settings, so a worker agent cannot leak from a task into interactive chats.
 * @param session Session to read the settings from
 * @param options Optional already-known read-only state
 * @returns Whether the stored model (provider, id or variant) changed
 */
export async function applySessionSettings(
  session: Session,
  options: ApplySessionSettingsOptions = {},
): Promise<boolean> {
  if (isSessionNonInteractive(session.id)) {
    logger.debug(`[SessionSettings] Skipping noninteractive session ${session.id}`);
    return false;
  }
  const readOnly = options.readOnly ?? (await isSessionReadOnly(session));
  if (readOnly) {
    logger.debug(`[SessionSettings] Skipping read-only session ${session.id}`);
    return false;
  }

  const model = session.model;
  const modelBefore = { ...getStoredModel() };

  if (session.agent) {
    selectAgent(session.agent);
  }

  let pulledModel: ModelInfo | null = null;
  if (model?.providerID && model.id) {
    const adoptedModel = await resolveModelToAdopt({
      providerID: model.providerID,
      modelID: model.id,
    });

    if (adoptedModel) {
      const isSessionModel =
        adoptedModel.providerID === model.providerID && adoptedModel.modelID === model.id;
      pulledModel = {
        providerID: adoptedModel.providerID,
        modelID: adoptedModel.modelID,
        variant: isSessionModel ? model.variant || "default" : "default",
      };
      selectModel(pulledModel);
    }
  }

  if (!session.agent && !model) {
    logger.debug(`[SessionSettings] Session ${session.id} carries no agent or model to pull`);
    return false;
  }

  logger.info(
    `[SessionSettings] Pulled from session ${session.id}: agent=${session.agent ?? "unchanged"}, model=${
      pulledModel
        ? `${pulledModel.providerID}/${pulledModel.modelID} (${pulledModel.variant})`
        : "unchanged"
    }`,
  );

  return !isSameModel(modelBefore, getStoredModel());
}

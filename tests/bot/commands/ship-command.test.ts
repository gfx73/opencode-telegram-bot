import { describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { createIncomingPrompt } from "../../../src/app/types/prompt.js";
import { setIncomingPrompt } from "../../../src/bot/handlers/rich-message-handler.js";
import { shipCommand } from "../../../src/bot/commands/ship-command.js";
import { createTestAppContainer } from "../../helpers/app-container.js";

function createDeps() {
  return { ...createTestAppContainer(), bot: {} as never };
}

function createContext(text: string, reply = vi.fn().mockResolvedValue({ message_id: 1 })): Context {
  return {
    chat: { id: 42, type: "private" },
    message: { text },
    reply,
  } as unknown as Context;
}

describe("bot/commands/ship-command", () => {
  it("forwards /ship text into the prompt handler with the /ship prefix preserved", async () => {
    const processPrompt = vi.fn().mockResolvedValue(true);
    const ctx = createContext("/ship fix the widget and add tests");
    const deps = createDeps();

    await shipCommand(ctx, deps, { processPrompt });

    expect(processPrompt).toHaveBeenCalledTimes(1);
    expect(processPrompt).toHaveBeenCalledWith(
      ctx,
      {
        text: "/ship fix the widget and add tests",
        fileParts: [],
        photos: [],
      },
      deps,
    );
  });

  it("strips the bot mention and keeps line breaks in the remainder", async () => {
    const processPrompt = vi.fn().mockResolvedValue(true);
    const ctx = createContext("/ship@my_bot line one\nline two");

    await shipCommand(ctx, createDeps(), { processPrompt });

    expect(processPrompt.mock.calls[0]?.[1]).toMatchObject({
      text: "/ship line one\nline two",
    });
  });

  it("preserves attachments already collected for the message", async () => {
    const processPrompt = vi.fn().mockResolvedValue(true);
    const ctx = createContext("/ship inspect this screenshot");
    const photo = { fileId: "photo-1", filename: "screen.jpg", source: "rich" as const };
    setIncomingPrompt(
      ctx,
      createIncomingPrompt("/ship inspect this screenshot", {
        photos: [photo],
      }),
    );

    await shipCommand(ctx, createDeps(), { processPrompt });

    expect(processPrompt.mock.calls[0]?.[1]).toEqual({
      text: "/ship inspect this screenshot",
      fileParts: [],
      photos: [photo],
    });
  });

  it("replies with usage when the task remainder is empty", async () => {
    for (const text of ["/ship", "/ship@my_bot", "/ship   "]) {
      const processPrompt = vi.fn().mockResolvedValue(true);
      const reply = vi.fn().mockResolvedValue({ message_id: 1 });
      const ctx = createContext(text, reply);

      await shipCommand(ctx, createDeps(), { processPrompt });

      expect(processPrompt).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith(expect.stringContaining("Usage: /ship"));
    }
  });
});

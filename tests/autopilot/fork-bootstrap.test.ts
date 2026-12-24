import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const UPSTREAM_BASE_TAG = "v0.31.0";
const UPSTREAM_BASE_COMMIT = "3841f74546898cbc2968809b02810dd96f6ccec3";
const REMOVED_ENV_PREFIX = ["AUTOPILOT", "_"].join("");
const REMOVED_JOBS_PATH = [".autopilot", "jobs"].join("/");

function readText(relativePath: string): string {
  return readFileSync(relativePath, "utf-8");
}

function collectSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return collectSourceFiles(fullPath);
    }
    return entry.name.endsWith(".ts") ? [fullPath] : [];
  });
}

describe("Autopilot fork bootstrap", () => {
  it("keeps the upstream MIT license and documents fork provenance", () => {
    const license = readText("LICENSE");
    const notice = readText("NOTICE");
    const readme = readText("README.md");

    expect(license).toContain("MIT License");
    expect(license).toContain("Copyright (c) 2026 Ruslan Grinev");

    expect(notice).toContain("grinev/opencode-telegram-bot");
    expect(notice).toContain(UPSTREAM_BASE_TAG);
    expect(notice).toContain(UPSTREAM_BASE_COMMIT);
    expect(notice).toContain("Autopilot");

    expect(readme).toContain("Autopilot fork");
    expect(readme).toContain("docs/fork.md");
  });

  it("publishes fork-scoped package metadata with documented bins", () => {
    const packageJson = JSON.parse(readText("package.json")) as {
      name: string;
      version: string;
      bin: Record<string, string>;
      repository: { url: string };
      homepage: string;
      bugs: { url: string };
      files: string[];
    };

    expect(packageJson.name).toBe("@gfx73/opencode-telegram-bot");
    expect(packageJson.version).toMatch(/^0\.31\.0-autopilot\.\d+$/);
    expect(packageJson.bin).toEqual({
      "opencode-telegram": "dist/cli.js",
      "opencode-telegram-autopilot": "dist/cli.js",
    });
    expect(packageJson.repository.url).toBe(
      "git+https://github.com/gfx73/opencode-telegram-bot.git",
    );
    expect(packageJson.homepage).toBe("https://github.com/gfx73/opencode-telegram-bot#readme");
    expect(packageJson.bugs.url).toBe("https://github.com/gfx73/opencode-telegram-bot/issues");
    expect(packageJson.files).toEqual(
      expect.arrayContaining(["LICENSE", "NOTICE", "docs/fork.md"]),
    );

    const lockfile = readText("package-lock.json");
    expect(lockfile).toContain('"name": "@gfx73/opencode-telegram-bot"');
    expect(lockfile).not.toContain("@grinev/opencode-telegram-bot");
  });

  it("keeps the fork release workflow free of upstream npm publishing", () => {
    const workflow = readText(".github/workflows/publish.yml");

    expect(workflow).not.toMatch(/\bnpm\s+publish\b/);
    expect(workflow).not.toContain("registry.npmjs.org");
    expect(workflow).toContain("github.repository == 'gfx73/opencode-telegram-bot'");
    expect(workflow).toContain("@gfx73/opencode-telegram-bot");
    expect(workflow).toContain("sha256sum");
    expect(workflow).toContain("softprops/action-gh-release");
    expect(workflow).toContain("branches: [main]");
    expect(workflow).toContain("[skip release]");
    expect(workflow).toContain("chore(release): v${VERSION}");
  });

  it("runs CI across the supported Node matrix", () => {
    const workflow = readText(".github/workflows/ci.yml");

    expect(workflow).toContain('node-version: ["22.14", "24", "26"]');
    expect(workflow).toContain("npm run lint");
    expect(workflow).toContain("npm run typecheck");
    expect(workflow).toContain("npm run build");
    expect(workflow).toContain("npm run test");
  });

  it("keeps the Autopilot job, merge, and ship layers removed", () => {
    expect(UPSTREAM_BASE_TAG).toBe("v0.31.0");
    expect(UPSTREAM_BASE_COMMIT).toBe("3841f74546898cbc2968809b02810dd96f6ccec3");

    expect(existsSync("src/autopilot")).toBe(false);
    for (const removed of [
      "src/bot/commands/job-command.ts",
      "src/bot/commands/jobs-command.ts",
      "src/bot/commands/ship-command.ts",
      "src/bot/commands/merge-command.ts",
      "src/bot/callbacks/autopilot-jobs-callback-handler.ts",
      "src/bot/callbacks/merge-callback-handler.ts",
      "src/autopilot/config.ts",
      "src/autopilot/job-store.ts",
      "src/autopilot/merge-service.ts",
    ]) {
      expect(existsSync(removed), removed).toBe(false);
    }

    expect(existsSync("src/app/services/session-delete-service.ts")).toBe(true);
    expect(existsSync("src/bot/menus/session-delete-menu.ts")).toBe(true);
    expect(existsSync("src/bot/callbacks/session-delete-callback-handler.ts")).toBe(true);

    for (const file of collectSourceFiles("src")) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toContain(REMOVED_ENV_PREFIX);
      expect(source, file).not.toContain(REMOVED_JOBS_PATH);
    }
    for (const file of [
      "docs/fork.md",
      "README.md",
      ".env.example",
      "src/config.ts",
      "src/bot/commands/definitions.ts",
      "src/bot/routers/command-router.ts",
      "src/bot/callbacks/callback-router.ts",
    ]) {
      const source = readText(file);
      expect(source, file).not.toContain(REMOVED_ENV_PREFIX);
      expect(source, file).not.toContain(REMOVED_JOBS_PATH);
    }

    expect(readText("src/bot/commands/definitions.ts")).not.toMatch(
      /command:\s*"(?:jobs|job|ship|merge)"/,
    );
    expect(readText("src/bot/routers/command-router.ts")).not.toMatch(
      /bot\.command\("(?:jobs|job|ship|merge)"/,
    );
    expect(readText("src/config.ts")).not.toContain("parseAutopilotConfig");
    expect(readText("src/bot/menus/settings-menu.ts")).not.toContain("AutopilotJobs");
    expect(readText("src/bot/menus/settings-menu.ts")).not.toContain("autopilot_jobs");
    expect(readText("src/i18n/en.ts")).not.toContain('"autopilot.');
    expect(readText("src/bot/callbacks/callback-router.ts")).not.toContain('"autopilot"');
    expect(readText("src/bot/callbacks/callback-router.ts")).toContain('"sdel"');
    expect(readText("src/bot/middleware/interaction-guard-decision.ts")).not.toMatch(
      /"(?:\/jobs|\/job|\/ship|\/merge)"/,
    );
  });
});

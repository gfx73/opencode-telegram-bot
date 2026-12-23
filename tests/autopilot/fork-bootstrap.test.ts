import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AUTOPILOT_UPSTREAM_BASE_COMMIT,
  AUTOPILOT_UPSTREAM_BASE_TAG,
} from "../../src/autopilot/index.js";

function readText(relativePath: string): string {
  return readFileSync(relativePath, "utf-8");
}

describe("Autopilot fork bootstrap", () => {
  it("keeps the upstream MIT license and documents fork provenance", () => {
    const license = readText("LICENSE");
    const notice = readText("NOTICE");
    const readme = readText("README.md");

    expect(license).toContain("MIT License");
    expect(license).toContain("Copyright (c) 2026 Ruslan Grinev");

    expect(notice).toContain("grinev/opencode-telegram-bot");
    expect(notice).toContain("v0.31.0");
    expect(notice).toContain(AUTOPILOT_UPSTREAM_BASE_COMMIT);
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

  it("keeps the additive Autopilot scaffold and documented hook points", () => {
    const forkDocs = readText("docs/fork.md");
    const hookFiles = [
      "src/config.ts",
      "src/app/bootstrap/app-container.ts",
      "src/app/bootstrap/start-bot-app.ts",
      "src/bot/index.ts",
      "src/bot/commands/definitions.ts",
      "src/bot/routers/command-router.ts",
      "src/bot/callbacks/callback-router.ts",
      "src/app/managers/background-session-manager.ts",
      "src/app/stores/settings-store.ts",
      "src/bot/menus/settings-menu.ts",
    ];

    expect(AUTOPILOT_UPSTREAM_BASE_TAG).toBe("v0.31.0");
    expect(AUTOPILOT_UPSTREAM_BASE_COMMIT).toBe("3841f74546898cbc2968809b02810dd96f6ccec3");

    for (const file of hookFiles) {
      expect(readText(file)).toContain("// autopilot hook");
      expect(forkDocs).toContain(`\`${file}\``);
    }
  });
});

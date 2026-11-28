import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import antigravity from "../src/index.ts";

const root = new URL("../", import.meta.url);

test("the extension registers explicit delegation interfaces and lifecycle hooks", () => {
  const tools = [];
  const commands = [];
  const messageRenderers = [];
  const events = [];
  const pi = {
    on(event, handler) {
      events.push({ event, handler });
      return () => {};
    },
    registerMessageRenderer(type, renderer) {
      messageRenderers.push({ type, renderer });
    },
    registerTool(tool) {
      tools.push(tool);
    },
    registerCommand(name, options) {
      commands.push({ name, options });
    },
  };

  assert.equal(antigravity(pi), undefined);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["agy"],
  );
  assert.equal(tools[0].executionMode, "sequential");
  assert.ok(tools[0].promptSnippet);
  assert.ok(Array.isArray(tools[0].promptGuidelines));
  assert.equal(typeof tools[0].renderCall, "function");
  assert.equal(typeof tools[0].renderResult, "function");

  assert.deepEqual(
    messageRenderers.map(({ type }) => type),
    ["agy-delegation"],
  );
  assert.deepEqual(
    commands.map(({ name }) => name),
    ["agy"],
  );
  assert.deepEqual(
    events.map(({ event }) => event),
    ["session_start", "session_tree", "session_shutdown"],
  );
});

test("the package ships the delegation client, documentation, and GitHub Packages publish config", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("package.json", root), "utf8"),
  );
  assert.equal(manifest.name, "@pi-contrib/pi-antigravity");
  assert.equal(manifest.publishConfig?.registry, "https://npm.pkg.github.com");
  assert.deepEqual(manifest.pi.extensions, ["./src/index.ts"]);
  assert.equal(manifest.dependencies, undefined);

  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run package tests via npm test");
  const [pack] = JSON.parse(
    execFileSync(
      process.execPath,
      [npm, "pack", "--dry-run", "--ignore-scripts", "--json"],
      {
        cwd: root,
        encoding: "utf8",
      },
    ),
  );
  assert.deepEqual(pack.files.map(({ path }) => path).sort(), [
    "CHANGELOG.md",
    "LICENSE",
    "README.md",
    "docs/issue-1-evaluation.md",
    "docs/spec.md",
    "package.json",
    "src/acp-client.ts",
    "src/index.ts",
  ]);
});

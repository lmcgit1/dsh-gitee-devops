import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { apply } from "../lib/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function asciiEscaped(text) {
  return [...text]
    .map((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint < 128 ? character : `\\u${codePoint.toString(16).padStart(4, "0")}`;
    })
    .join("")
    .toLowerCase();
}

const AGENT_TOOL_NAMES = [
  "git_auto_pr_prepare",
  "git_push_and_create_pr",
  "get_devops_preferences",
  "open_devops_panel",
  "pipe_get_latest_runs",
  "team_collect_today_activity",
  "team_create_task",
  "team_list_sprint_stories",
  "team_stage_task_draft",
  "team_submit_worklog_range",
  "team_transition_task",
].sort();

test("bundle manifest exposes the migrated Gitee UI, DSH model controls, client entry, icons, locales, skill, and platform CLI dependencies", async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "dsh-gitee-devops");
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(pkg.dsh.client.platform, "web");
  assert.equal(pkg.exports["./client"], "./lib/client.js");
  assert.equal(pkg.exports["./icon"], "./icon.svg");
  assert.equal(pkg.exports["./locale/*.json"], "./locale/*.json");
  for (const required of ["lib/index.js", "lib/client.js", "assets/ui/index.html", "icon.svg", "skills"]) {
    assert.ok(pkg.files.some((entry) => entry === required || entry.startsWith(`${required}/`)), `missing files entry: ${required}`);
  }
  assert.equal(pkg.files.includes("vendor/gitee-cli"), false, "platform binaries must not be included in the main tarball");
  for (const dependency of [
    "dsh-gitee-devops-cli-darwin-arm64",
    "dsh-gitee-devops-cli-darwin-x64",
    "dsh-gitee-devops-cli-linux-arm64",
    "dsh-gitee-devops-cli-linux-x64",
    "dsh-gitee-devops-cli-win32-x64",
  ]) {
    assert.equal(pkg.optionalDependencies?.[dependency], pkg.version);
  }

  const ui = await fs.readFile(path.join(ROOT, "assets/ui/index.html"));
  const uiHtml = ui.toString("utf8");
  assert.match(uiHtml, /<title>Gitee DevOps<\/title>/);
  assert.match(uiHtml, /set-ai-model-source/);
  assert.match(uiHtml, /set-ai-dsh-provider/);
  assert.match(uiHtml, /DSH 可用模型/);
  assert.equal(uiHtml.includes("set-team-ai-exec"), false);
  assert.equal(uiHtml.toLowerCase().includes("antigravity"), false);
  assert.equal(uiHtml.includes("无可用无推理模型"), false);
  assert.match(uiHtml, /id="weekly-created-card"/);
  assert.match(uiHtml, /id="btn-weekly-continue"/);
  assert.match(uiHtml, /--color-background-primary/);
  assert.match(uiHtml, /--font-sans/);

  for (const locale of ["zh", "en"]) {
    const meta = JSON.parse(await fs.readFile(path.join(ROOT, `locale/${locale}.json`), "utf8")).meta;
    assert.equal(meta.title, "Gitee DevOps");
    assert.ok(meta.description.length > 80);
    assert.equal(meta.description.toLowerCase().includes("antigravity"), false);
    assert.equal(meta.description.includes("ui/message"), false);
    assert.equal(meta.detail, undefined);
  }

  const client = await fs.readFile(path.join(ROOT, "lib/client.js"), "utf8");
  assert.match(client, /window\.__ModuleLoader__\.load/);
  assert.match(client, /id: "dsh-gitee-devops"/);
  assert.match(client, /"sidebar\.panellist"/);
  assert.match(client, /"main"/);
  assert.match(client, /gitee-devops\/ui/);
  assert.equal(client.includes("dsh-ai-fallback-note"), false);
  assert.equal(client.toLowerCase().includes("antigravity"), false);
  assert.ok(client.toLowerCase().includes(asciiEscaped("面板加载失败")));
  assert.ok(client.toLowerCase().includes(asciiEscaped("重试")));
});

test("host registers the 11 model tools and authenticated routes, and cleans them up", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dsh-gitee-devops-test-"));
  const tools = new Map();
  const routes = new Map();
  const skills = new Map();
  const disposers = [];
  const errors = [];
  const ctx = {
    logger: {
      info: () => {},
      error: (...args) => errors.push(args.map(String).join(" ")),
    },
    tools: {
      register(tool) {
        if (tools.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`);
        assert.ok(tool.description);
        assert.equal(tool.parameters.type, "object");
        assert.equal(tool.output.schema.type, "object");
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
    webServer: {
      register(route) {
        if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`);
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
    skills: {
      register(skill) {
        if (skills.has(skill.name)) throw new Error(`duplicate skill ${skill.name}`);
        assert.equal(skill.source, "runtime");
        assert.match(skill.content, /^# Gitee DevOps Workflow/);
        skills.set(skill.name, skill);
        return () => skills.delete(skill.name);
      },
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") disposers.push(dispose);
    },
  };

  try {
    apply(ctx, { dataDir: path.join(tmp, "data") });
    for (let i = 0; i < 100 && tools.size < AGENT_TOOL_NAMES.length; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual([...tools.keys()].sort(), AGENT_TOOL_NAMES);
    assert.deepEqual([...routes.keys()].sort(), [
      "/gitee-devops/api/health",
      "/gitee-devops/api/tool",
      "/gitee-devops/ui",
    ]);
    assert.deepEqual([...skills.keys()], ["gitee-devops"]);
    assert.equal(errors.length, 0, errors.join("\n"));

    const health = await (await routes.get("/gitee-devops/api/health").resource()).json();
    assert.deepEqual(
      { ok: health.ok, ready: health.ready, agentTools: health.agentTools, error: health.error },
      { ok: true, ready: true, agentTools: 11, error: null },
    );

    const uiResponse = await routes.get("/gitee-devops/ui").resource();
    assert.equal(uiResponse.status, 200);
    assert.match(uiResponse.headers.get("content-type"), /text\/html/);
    assert.equal(await uiResponse.text(), await fs.readFile(path.join(ROOT, "assets/ui/index.html"), "utf8"));
    assert.equal(tools.has("app_get_state"), false);
    assert.equal(tools.has("app_get_overview"), false);
  } finally {
    for (const dispose of disposers.splice(0).reverse()) dispose();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(tools.size, 0);
    assert.equal(routes.size, 0);
    assert.equal(skills.size, 0);
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

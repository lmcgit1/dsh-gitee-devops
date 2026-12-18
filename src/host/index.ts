/**
 * DeepSeek Harness host half for Gitee DevOps.
 *
 * The original Antigravity plugin is an MCP App: its server exposes tools and
 * an inline HTML panel. This host adapts those tools to DSH's tool registry,
 * serves the original single-file panel UI, and exposes an authenticated tool
 * proxy for the MCP Apps bridge in the client half.
 */
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGiteeDevOpsServer } from "../server/index.ts";
import { createDshModelRuntime, getDshModelCatalog } from "./dsh-models.ts";

export const name = "gitee-devops";
export const inject = ["tools", "webServer", "skills"];

interface HostConfig {
  dataDir?: string;
  legacyDataDir?: string;
  giteeCliPath?: string;
}

/** The original Antigravity plugin exposed these 11 tools to the model. */
const AGENT_TOOLS = new Set([
  "open_devops_panel",
  "get_devops_preferences",
  "git_auto_pr_prepare",
  "git_push_and_create_pr",
  "team_list_sprint_stories",
  "team_submit_worklog_range",
  "team_create_task",
  "team_collect_today_activity",
  "team_stage_task_draft",
  "team_transition_task",
  "pipe_get_latest_runs",
]);

const PANEL_FILE = fileURLToPath(new URL("../assets/ui/index.html", import.meta.url));
const SKILL_FILE = fileURLToPath(new URL("../skills/gitee-devops/SKILL.md", import.meta.url));

function readSkillRegistration(): { name: string; description: string; content: string } {
  const raw = readFileSync(SKILL_FILE, "utf8");
  const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!frontmatter) throw new Error("gitee-devops skill is missing its frontmatter");
  const fields = new Map<string, string>();
  for (const line of frontmatter[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  const name = fields.get("name");
  const description = fields.get("description");
  if (!name || !description) throw new Error("gitee-devops skill frontmatter must define name and description");
  return { name, description, content: raw.slice(frontmatter[0].length).trimStart() };
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function plainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function extractErrorText(result: any): string {
  const text = Array.isArray(result?.content)
    ? result.content
        .filter((block: any) => block && block.type === "text" && typeof block.text === "string")
        .map((block: any) => block.text)
        .join("\n")
    : "";
  if (text.trim()) return text;
  if (result?.structuredContent && typeof result.structuredContent.error === "string") {
    return result.structuredContent.error;
  }
  return "Gitee DevOps tool failed";
}

function renderMcpResult(_args: unknown, value: any) {
  const text: string[] = [];
  if (Array.isArray(value?.content)) {
    for (const block of value.content) {
      if (block && block.type === "text" && typeof block.text === "string") text.push(block.text);
      else if (block !== undefined) text.push(JSON.stringify(block));
    }
  }
  if (text.length === 0) {
    text.push(value?.structuredContent !== undefined ? JSON.stringify(value.structuredContent) : JSON.stringify(value));
  }
  return [{ type: "text", text: text.join("\n") }];
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function readRequestBody(request: any, limit = 2 * 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    request.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(new Error("request body is too large"));
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response: any, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

async function copyLegacyPreferences(dataDir: string, legacyDataDir: string): Promise<void> {
  await fs.mkdir(dataDir, { recursive: true });
  for (const name of ["preferences.json", "cache.json"]) {
    const target = path.join(dataDir, name);
    try {
      await fs.access(target);
      continue;
    } catch {
      // Missing in the new data directory: copy the original Antigravity state once.
    }
    try {
      await fs.copyFile(path.join(legacyDataDir, name), target, fs.constants.COPYFILE_EXCL);
    } catch (error: any) {
      if (error?.code !== "ENOENT" && error?.code !== "EEXIST") throw error;
    }
  }
}

export function apply(ctx: any, config: HostConfig = {}): void {
  const dataDir = path.resolve(config.dataDir?.trim() || path.join(os.homedir(), ".dsh", "gitee-devops"));
  const legacyDataDir = path.resolve(
    config.legacyDataDir?.trim() || path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "gitee-devops"),
  );
  if (config.giteeCliPath?.trim()) process.env.GITEE_CLI_PATH = config.giteeCliPath.trim();

  let stopped = false;
  let client: Client | undefined;
  let server: any;
  let stopSummarizer: (() => void) | undefined;
  let startupError: unknown;
  let htmlCache: string | undefined;
  let registeredToolCount = 0;
  const toolDisposers: Array<() => void> = [];
  let disposeSkill: (() => void) | undefined;
  const dshModel = createDshModelRuntime(ctx);

  try {
    disposeSkill = ctx.skills.register({
      ...readSkillRegistration(),
      source: "runtime",
      path: SKILL_FILE,
      resourceBase: { kind: "directory", path: path.dirname(SKILL_FILE) },
    });
  } catch (error) {
    ctx.logger?.warn?.(`[gitee-devops] failed to register skill: ${messageOf(error)}`);
  }

  const ensureClient = async (): Promise<Client> => {
    await ready;
    if (!client) throw new Error(`Gitee DevOps service is unavailable${startupError ? `: ${messageOf(startupError)}` : ""}`);
    return client;
  };

  const callTool = async (name: string, args: Record<string, any>, signal?: AbortSignal) => {
    const mcp = await ensureClient();
    const result = await mcp.callTool({ name, arguments: args as any }, undefined, signal ? { signal } : undefined);
    return plainJson(result);
  };

  const loadUiHtml = async (): Promise<string> => {
    if (htmlCache !== undefined) return htmlCache;
    htmlCache = await fs.readFile(PANEL_FILE, "utf8");
    return htmlCache;
  };

  const ready = (async () => {
    await copyLegacyPreferences(dataDir, legacyDataDir);
    if (stopped) return;

    const created = createGiteeDevOpsServer(dataDir, { dshModel });
    server = created.server;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcpClient = new Client({ name: "dsh-gitee-devops", version: "0.2.0" });
    await mcpClient.connect(clientTransport);
    client = mcpClient;
    if (stopped) return;

    const listed = await mcpClient.listTools();
    for (const tool of listed.tools ?? []) {
      if (stopped) break;
      if (!AGENT_TOOLS.has(tool.name)) continue;
      const inputSchema = (tool.inputSchema && typeof tool.inputSchema === "object"
        ? tool.inputSchema
        : { type: "object", properties: {} }) as Record<string, unknown>;
      const description = tool.name === "open_devops_panel"
        ? "Read and refresh the Gitee DevOps snapshot for the current context (CLI login, tenant, space, repo, worklog preset, cached overview). In DeepSeek Harness the visual panel is opened from the Gitee DevOps item in the left sidebar."
        : (tool.description ?? tool.name);
      const dispose = ctx.tools.register({
        name: tool.name,
        description,
        parameters: inputSchema,
        output: {
          schema: { type: "object", additionalProperties: true },
          render: renderMcpResult,
        },
        async execute(args: any, exec: any) {
          const result = await callTool(tool.name, args as Record<string, any>, exec?.signal);
          if ((result as any).isError) throw new Error(extractErrorText(result));
          return result as Record<string, unknown>;
        },
      });
      if (typeof dispose === "function") toolDisposers.push(dispose);
      registeredToolCount += 1;
    }
    if (!stopped) {
      stopSummarizer = created.startBackgroundSummarizer();
      ctx.logger?.info?.(`[gitee-devops] ready with ${registeredToolCount} agent tools (data: ${dataDir})`);
    }
  })().catch((error) => {
    startupError = error;
    ctx.logger?.error?.(`[gitee-devops] failed to initialize: ${messageOf(error)}`);
  });

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "exact",
        path: "/gitee-devops/ui",
        resource: async () => {
          try {
            const html = await loadUiHtml();
            return new Response(html, {
              headers: {
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              },
            });
          } catch (error) {
            return new Response(`Gitee DevOps UI is unavailable: ${messageOf(error)}`, {
              status: 500,
              headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
            });
          }
        },
      }),
    "gitee-devops: original panel UI",
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "exact",
        path: "/gitee-devops/api/tool",
        handler: async (request: any, response: any) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          let body: any;
          try {
            body = await readRequestBody(request);
          } catch (error) {
            sendJson(response, 400, { error: `invalid request body: ${messageOf(error)}` });
            return;
          }
          if (!body || typeof body.name !== "string" || body.name.length === 0) {
            sendJson(response, 400, { error: "missing MCP tool name" });
            return;
          }
          if (body.name === "app_get_dsh_models") {
            try {
              const catalog = await getDshModelCatalog(ctx);
              sendJson(response, 200, {
                content: [{ type: "text", text: "ok" }],
                structuredContent: catalog,
              });
            } catch (error) {
              sendJson(response, 200, {
                isError: true,
                content: [{ type: "text", text: messageOf(error) }],
                structuredContent: { error: messageOf(error) },
              });
            }
            return;
          }
          try {
            const result = await callTool(body.name, body.arguments && typeof body.arguments === "object" ? body.arguments : {});
            sendJson(response, 200, result);
          } catch (error) {
            sendJson(response, 200, {
              isError: true,
              content: [{ type: "text", text: messageOf(error) }],
              structuredContent: { error: messageOf(error) },
            });
          }
        },
      }),
    "gitee-devops: MCP Apps tool bridge",
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "exact",
        path: "/gitee-devops/api/health",
        resource: () => {
          return jsonResponse({
            ok: Boolean(client) && !startupError,
            ready: Boolean(client),
            agentTools: registeredToolCount,
            dataDir,
            error: startupError ? messageOf(startupError) : null,
          });
        },
      }),
    "gitee-devops: health endpoint",
  );

  ctx.effect(
    () => () => {
      stopped = true;
      for (const dispose of toolDisposers.splice(0)) {
        try {
          dispose();
        } catch {
          // The context may already be disposing this registration.
        }
      }
      try {
        disposeSkill?.();
      } catch {
        // ignore skill cleanup failures during unload
      }
      try {
        stopSummarizer?.();
      } catch {
        // ignore timer cleanup failures during unload
      }
      const closingClient = client;
      const closingServer = server;
      client = undefined;
      server = undefined;
      if (closingClient) void closingClient.close().catch(() => {});
      if (closingServer) void closingServer.close().catch(() => {});
    },
    "gitee-devops: MCP lifecycle",
  );
}

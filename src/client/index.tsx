/**
 * DeepSeek Harness client half for Gitee DevOps.
 *
 * The original Antigravity panel is kept byte-for-byte as its single-file
 * HTML/CSS/JS app and rendered in the main panel. A small MCP Apps host bridge
 * connects that UI to DSH: it provides host theme variables, forwards the
 * UI's tool calls to the DSH host, and primes the panel with the same
 * open_devops_panel snapshot used by the original host.
 */
import React, { useEffect, useRef, useState } from "react";
import {
  AppBridge,
  PostMessageTransport,
} from "@modelcontextprotocol/ext-apps/app-bridge";

const PANEL_ID = "gitee-devops";
const PANEL_URL = "gitee-devops/ui";
const TOOL_URL = "gitee-devops/api/tool";
const HOST_INFO = { name: "DeepSeek Harness", version: "0.3.0-rc.2" };

type ThemeSnapshot = {
  revision?: number;
  active?: { colorScheme?: "light" | "dark" };
};

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function readColor(variable: string, fallback: string): string {
  const probe = document.createElement("span");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.color = `var(${variable})`;
  document.body.appendChild(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value && value !== "rgba(0, 0, 0, 0)" ? value : fallback;
}

function readFont(value: string, fallback: string): string {
  const probe = document.createElement("span");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.fontFamily = value;
  document.body.appendChild(probe);
  const resolved = getComputedStyle(probe).fontFamily;
  probe.remove();
  return resolved || fallback;
}

/**
 * Map DSH's semantic aliases to the CSS variables the original Antigravity
 * panel already consumes. No page-local hex colors are introduced: the
 * values are read live from the host theme and forwarded through the MCP
 * Apps hostContext, so switching DSH themes also restyles the original UI.
 */
function makeHostContext(theme?: ThemeSnapshot): any {
  const dark =
    theme?.active?.colorScheme === "dark" ||
    (theme?.active?.colorScheme === undefined && document.body.hasAttribute("data-ds-dark-theme"));
  const fallback = dark
    ? {
        bg: "#09090b",
        surface: "#18181b",
        fg: "#f4f4f5",
        muted: "#a1a1aa",
        border: "rgba(255, 255, 255, 0.1)",
        accent: "#60a5fa",
        success: "#4ade80",
        warning: "#fbbf24",
        danger: "#f87171",
      }
    : {
        bg: "#ffffff",
        surface: "#f6f8fa",
        fg: "#1f2328",
        muted: "#667085",
        border: "rgba(31, 35, 40, 0.14)",
        accent: "#2563eb",
        success: "#16a34a",
        warning: "#d97706",
        danger: "#dc2626",
      };
  const variables = {
    "--color-background-primary": readColor("--dsw-alias-bg-base", fallback.bg),
    "--color-background-secondary": readColor("--dsw-alias-bg-layer-1", fallback.surface),
    "--color-background-inverse": readColor("--dsw-alias-brand-primary", fallback.fg),
    "--color-border-primary": readColor("--dsw-alias-border-l2", fallback.border),
    "--color-text-primary": readColor("--dsw-alias-label-primary", fallback.fg),
    "--color-text-secondary": readColor("--dsw-alias-label-secondary", fallback.muted),
    "--color-text-inverse": readColor("--dsw-alias-label-primary-inverted", fallback.bg),
    "--color-text-info": readColor("--dsw-alias-link", fallback.accent),
    "--color-text-success": readColor("--dsw-alias-state-success-primary", fallback.success),
    "--color-text-warning": readColor("--dsw-alias-state-warn-primary", fallback.warning),
    "--color-text-danger": readColor("--dsw-alias-state-error-primary", fallback.danger),
    "--font-sans": getComputedStyle(document.body).fontFamily || "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    "--font-mono": readFont("var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)", "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"),
  };
  return {
    theme: dark ? "dark" : "light",
    styles: { variables },
    locale: document.documentElement.lang || navigator.language || "zh-CN",
    platform: "desktop",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userAgent: navigator.userAgent,
  };
}

async function postTool(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
  const response = await fetch(TOOL_URL, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, arguments: args }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Gitee DevOps host returned HTTP ${response.status}`);
  }
  return (await response.json()) as any;
}

/**
 * The original HTML file stays byte-for-byte untouched. Add one runtime note
 * in its settings section so the DSH limitation is visible where the affected
 * AI-execution options live.
 */
function annotateIntegratedUi(iframe: HTMLIFrameElement): void {
  try {
    const doc = iframe.contentDocument;
    if (!doc || doc.getElementById("dsh-ai-fallback-note")) return;
    const select = doc.getElementById("set-team-ai-exec");
    const section = select?.closest(".pt-settings-section");
    if (!section) return;
    const note = doc.createElement("div");
    note.id = "dsh-ai-fallback-note";
    note.className = "pt-command-box";
    note.textContent = "DSH 集成说明：当前宿主未接入 MCP Apps 的 ui/message（对话转发）。选择「当前对话 Agent」或「后台 Antigravity 会话」时，会自动回退为直连模型或本地规则。";
    section.querySelector(".pt-settings-header")?.insertAdjacentElement("afterend", note);
  } catch {
    // A cross-origin or unloaded document simply gets no integration note.
  }
}

function GiteeFrame({ theme }: { theme?: ThemeSnapshot }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeRef = useRef<AppBridge | null>(null);
  const themeRef = useRef<ThemeSnapshot | undefined>(theme);
  themeRef.current = theme;
  const [attempt, setAttempt] = useState(0);
  const [bridgeError, setBridgeError] = useState<string | null>(null);

  useEffect(() => {
    const iframe = iframeRef.current;
    let disposed = false;
    let bridge: AppBridge | null = null;
    let initialized = false;
    if (!iframe || !iframe.contentWindow) return;
    const timeout = window.setTimeout(() => {
      if (disposed || initialized) return;
      setBridgeError("Gitee DevOps 面板初始化超时。点击重试重新连接。");
    }, 15000);

    const syncContext = () => {
      if (disposed || !bridgeRef.current) return;
      bridgeRef.current.setHostContext(makeHostContext(themeRef.current));
    };

    const prime = async (activeBridge: AppBridge) => {
      try {
        const result = await postTool("open_devops_panel", {});
        if (disposed || result?.isError) return;
        await activeBridge.sendToolInput({ arguments: {} });
        await activeBridge.sendToolResult(result);
      } catch (error) {
        // The original UI falls back to its own app_get_state refresh after 90 ms.
        console.warn("[gitee-devops] initial snapshot push failed", error);
      }
    };

    const start = async () => {
      const initialContext = makeHostContext(themeRef.current);
      bridge = new AppBridge(
        null,
        HOST_INFO,
        { serverTools: {}, openLinks: {}, logging: {} },
        { hostContext: initialContext },
      );
      bridgeRef.current = bridge;
      bridge.oncalltool = async (params, extra) => {
        try {
          return await postTool(params.name, params.arguments ?? {}, extra?.signal);
        } catch (error) {
          return {
            isError: true,
            content: [{ type: "text", text: errorText(error) }],
            structuredContent: { error: errorText(error) },
          };
        }
      };
      bridge.onopenlink = async ({ url }) => {
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { isError: true };
          window.open(parsed.href, "_blank", "noopener,noreferrer");
          return {};
        } catch {
          return { isError: true };
        }
      };
      bridge.onloggingmessage = (params) => {
        console.debug("[gitee-devops]", params);
      };
      bridge.oninitialized = () => {
        if (disposed || !bridge) return;
        initialized = true;
        window.clearTimeout(timeout);
        setBridgeError(null);
        syncContext();
        void prime(bridge);
      };
      try {
        await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
        if (!disposed) syncContext();
      } catch (error) {
        if (!disposed) {
          console.error("[gitee-devops] failed to connect panel bridge", error);
          setBridgeError(`面板桥接连接失败：${errorText(error)}`);
        }
      }
    };
    void start();

    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      const activeBridge = bridge;
      bridge = null;
      bridgeRef.current = null;
      try {
        void activeBridge?.close();
      } catch {
        // ignore close failures during teardown
      }
    };
  }, [attempt]);

  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      if (!bridgeRef.current) return;
      bridgeRef.current.setHostContext(makeHostContext(themeRef.current));
    });
    return () => cancelAnimationFrame(frame);
  }, [theme?.revision, theme?.active?.colorScheme]);

  const handleFrameLoad = (event: React.SyntheticEvent<HTMLIFrameElement>) => {
    const iframe = event.currentTarget;
    annotateIntegratedUi(iframe);
    try {
      if (!iframe.contentDocument?.getElementById("app")) {
        setBridgeError("Gitee DevOps 面板 UI 未能加载。点击重试重新加载。");
      }
    } catch {
      // The bridge timeout remains the fallback diagnostic for inaccessible documents.
    }
  };

  return (
    <div
      data-dsh-gitee-devops-panel=""
      style={{
        display: "flex",
        flex: "1 1 auto",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        minHeight: 0,
        background: "var(--dsw-alias-bg-base)",
      }}
    >
      {bridgeError ? (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.75em",
            padding: "0.6em 1em",
            borderBottom: "1px solid var(--dsw-alias-state-error-primary)",
            background: "var(--dsw-alias-bg-layer-1)",
            color: "var(--dsw-alias-state-error-primary)",
            fontSize: "13px",
          }}
        >
          <span style={{ flex: "1 1 auto" }}>Gitee DevOps 面板加载失败：{bridgeError}</span>
          <button
            type="button"
            onClick={() => {
              setBridgeError(null);
              setAttempt((value) => value + 1);
            }}
            style={{
              border: "1px solid currentColor",
              borderRadius: "6px",
              padding: "0.25em 0.75em",
              background: "transparent",
              color: "inherit",
              cursor: "pointer",
            }}
          >
            重试
          </button>
        </div>
      ) : null}
      <iframe
        key={attempt}
        ref={iframeRef}
        src={PANEL_URL}
        title="Gitee DevOps"
        onLoad={handleFrameLoad}
        onError={() => setBridgeError("Gitee DevOps 面板 UI 未能加载。点击重试重新加载。")}
        style={{
          display: "block",
          flex: "1 1 auto",
          width: "100%",
          height: "100%",
          minHeight: 0,
          border: 0,
          background: "transparent",
        }}
      />
    </div>
  );
}

function ThemedPanel(props: { useTheme: (selector: (snapshot: ThemeSnapshot) => unknown) => ThemeSnapshot }) {
  const theme = props.useTheme((snapshot) => snapshot);
  return <GiteeFrame theme={theme} />;
}

function DomThemedPanel() {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const observer = new MutationObserver(() => setRevision((value) => value + 1));
    observer.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    return () => observer.disconnect();
  }, []);
  const theme: ThemeSnapshot = {
    revision,
    active: { colorScheme: document.body.hasAttribute("data-ds-dark-theme") ? "dark" : "light" },
  };
  return <GiteeFrame theme={theme} />;
}

export function GiteeDevOpsPage(props: any) {
  return typeof props?.useTheme === "function"
    ? <ThemedPanel useTheme={props.useTheme} />
    : <DomThemedPanel />;
}

function GiteePanelIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 128 128"
      aria-hidden="true"
      style={{ display: "block", color: "inherit" }}
    >
      <path
        d="M64 16C37.49 16 16 37.49 16 64s21.49 48 48 48h37.6c5.74 0 10.4-4.66 10.4-10.4V64c0-5.74-4.66-10.4-10.4-10.4H59.2c-5.3 0-9.6 4.3-9.6 9.6v4.8c0 5.3 4.3 9.6 9.6 9.6h23.2c3.09 0 5.6 2.51 5.6 5.6v4.8c0 3.09-2.51 5.6-5.6 5.6H64c-16.35 0-29.6-13.25-29.6-29.6S47.65 34.4 64 34.4h37.6c5.74 0 10.4-4.66 10.4-10.4S107.34 16 101.6 16H64z"
        fill="currentColor"
      />
    </svg>
  );
}

export const inject = ["slots"];

export function apply(ctx: any) {
  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      {
        name: "sidebar.panellist",
        id: PANEL_ID,
        order: 20,
        label: () => "Gitee DevOps",
      },
      GiteePanelIcon,
    ),
  );
  ctx.slots.inject("main", () =>
    ctx.slots.register({ name: "main", key: PANEL_ID }, GiteeDevOpsPage),
  );
}

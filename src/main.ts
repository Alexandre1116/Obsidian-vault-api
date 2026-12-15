import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { VaultMcpServer } from "./mcp-server";
import { BRIDGE_JS_SOURCE } from "./bridge-source";
import { upsertCodexMcpServer, upsertJsonMcpServer, type ConfigSyncStatus } from "./client-config";
import { ensureFileContent } from "./runtime-files";
import * as fs     from "node:fs";
import * as path   from "node:path";
import * as os     from "node:os";
import * as crypto from "node:crypto";

type ClientTarget = "cli" | "app";
type ClaudeTarget = "cli" | "desktop";

interface Settings {
  /** The selected Claude target whose config path the Connect button uses. */
  claudeTarget: ClaudeTarget;
  /** Absolute paths for Claude Code CLI and Claude Desktop config files. */
  claudeCliConfigPath: string;
  claudeDesktopConfigPath: string;
  /** The selected Codex target whose config path the Connect button uses. */
  codexTarget: ClientTarget;
  /** Absolute paths for Codex CLI and app/IDE config.toml. Empty = auto-detect. */
  codexCliConfigPath: string;
  codexAppConfigPath: string;
  /** The selected Antigravity target whose config path the Connect button uses. */
  antigravityTarget: ClientTarget;
  /** Absolute paths for Antigravity CLI and app/IDE mcp_config.json. Empty = auto-detect. */
  antigravityCliConfigPath: string;
  antigravityAppConfigPath: string;
  port: number;
  apiKey: string;
  autoStart: boolean;
  allowedCommands: string;
  /** Node command or absolute executable path used by connected clients. */
  nodeExecutablePath: string;
  /** Absolute path to claude_desktop_config.json. Empty = auto-detect. */
  claudeConfigPath: string;
  /** Legacy path kept for migration from the first Codex connection setting. */
  codexConfigPath: string;
  /** Legacy path kept for migration from the first Antigravity connection setting. */
  antigravityConfigPath: string;
}

const DEFAULTS: Settings = {
  claudeTarget: "desktop",
  claudeCliConfigPath: "",
  claudeDesktopConfigPath: "",
  codexTarget: "cli",
  codexCliConfigPath: "",
  codexAppConfigPath: "",
  antigravityTarget: "app",
  antigravityCliConfigPath: "",
  antigravityAppConfigPath: "",
  port: 2768,
  apiKey: "",
  autoStart: true,
  allowedCommands: "*",
  nodeExecutablePath: "",
  claudeConfigPath: "",
  codexConfigPath: "",
  antigravityConfigPath: "",
};

function generateKey() { return crypto.randomBytes(24).toString("hex"); }

function defaultClaudeConfigPath(): string {
  if (process.platform === "win32")
    return path.join(process.env.APPDATA!, "Claude", "claude_desktop_config.json");
  if (process.platform === "darwin")
    return path.join(os.homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");
  return path.join(
    process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"),
    "Claude", "claude_desktop_config.json"
  );
}

function defaultClaudeCliConfigPath(): string {
  return path.join(os.homedir(), ".claude.json");
}

function defaultCodexConfigPath(): string {
  return path.join(os.homedir(), ".codex", "config.toml");
}

function antigravityConfigCandidates(): string[] {
  return [
    path.join(os.homedir(), ".gemini", "config", "mcp_config.json"),
    path.join(os.homedir(), ".gemini", "antigravity", "mcp_config.json"),
  ];
}

export default class VaultApiPlugin extends Plugin {
  declare settings: Settings;
  private server: VaultMcpServer | null = null;

  resolveClaudeConfigPath(target: ClaudeTarget = this.settings.claudeTarget): string {
    const custom = target === "cli"
      ? this.settings.claudeCliConfigPath?.trim()
      : this.settings.claudeDesktopConfigPath?.trim();
    return custom || (target === "cli" ? defaultClaudeCliConfigPath() : defaultClaudeConfigPath());
  }

  resolveCodexConfigPath(target: ClientTarget = this.settings.codexTarget): string {
    const custom = target === "cli"
      ? this.settings.codexCliConfigPath?.trim()
      : this.settings.codexAppConfigPath?.trim();
    return custom || defaultCodexConfigPath();
  }

  resolveAntigravityConfigPath(target: ClientTarget = this.settings.antigravityTarget): string {
    const custom = target === "cli"
      ? this.settings.antigravityCliConfigPath?.trim()
      : this.settings.antigravityAppConfigPath?.trim();
    if (custom) return custom;
    return antigravityConfigCandidates().find(candidate => fs.existsSync(candidate)) ?? antigravityConfigCandidates()[0];
  }

  resolveNodeExecutablePath(): string {
    return this.settings.nodeExecutablePath?.trim() || "node";
  }

  getSelectedTargetLabel(client: "Codex" | "Google Antigravity"): string {
    const target = client === "Codex" ? this.settings.codexTarget : this.settings.antigravityTarget;
    return `${client} ${target === "cli" ? "CLI" : "app/IDE"}`;
  }

  getSelectedCodexTargetLabel(): string {
    return `ChatGPT app / Codex ${this.settings.codexTarget === "cli" ? "CLI" : "app"}`;
  }

  getSelectedClaudeTargetLabel(): string {
    return this.settings.claudeTarget === "cli" ? "Claude CLI" : "Claude Desktop";
  }

  async onload() {
    await this.loadSettings();
    if (!this.settings.apiKey) { this.settings.apiKey = generateKey(); await this.saveSettings(); }
    const bridgeErr = this.ensureBridgeFile();
    if (bridgeErr) new Notice(`Vault API: could not write bridge.js — ${bridgeErr}`, 8000);
    if (this.settings.autoStart) await this.startServer();

    // Self-heal: if claude_desktop_config.json already has an "obsidian"
    // entry (from a previous "Connect Claude"), keep its bridge path and API
    // key in sync automatically. Never adds a new entry here — only "Connect
    // Claude" does that — so this can't surprise a user who never opted in.
    // This is what would have prevented the 1.1.2 bridge.js relocation from
    // silently breaking existing connections.
    for (const target of ["desktop", "cli"] as const) {
      const syncResult = this.syncClaudeConfig(/* onlyIfPresent */ true, target);
    if (syncResult === "updated" && target === "desktop") {
      new Notice("Vault API: Claude Desktop config was out of date (bridge path or key had changed) — fixed automatically. Restart Claude Desktop to apply.", 9000);
    } else if (syncResult !== "unchanged" && syncResult !== "skipped") {
      console.warn(`[vault-api] could not self-heal Claude ${target} config:`, syncResult);
    }
    }

    this.addSettingTab(new SettingsTab(this.app, this));
    this.addCommand({ id: "connect-claude",  name: "Connect to selected Claude client", callback: () => this.connectClaude() });
    this.addCommand({ id: "connect-codex", name: "Connect to ChatGPT app / Codex", callback: () => this.connectCodex() });
    this.addCommand({ id: "connect-antigravity", name: "Connect to Google Antigravity", callback: () => this.connectAntigravity() });
    this.addCommand({ id: "restart-server",  name: "Restart MCP server",        callback: () => this.restartServer() });
  }

  // BRAT only fetches manifest.json/main.js/styles.css from a release, so
  // bridge.js (needed by Claude Desktop) is embedded in main.js and written
  // out here — this also keeps it in sync on every upgrade.
  //
  // It is written to the OS temp dir, NOT the vault's plugin folder: vaults
  // are often stored inside cloud-sync folders (OneDrive, Synology Drive,
  // Google Drive, etc.), and those sync clients can leave a just-written
  // file un-materialized (placeholder/reparse point) for long enough that
  // Claude Desktop's `node <path>` spawn fails with MODULE_NOT_FOUND even
  // though the write itself reported success. The OS temp dir is always a
  // genuine local path.
  private getBridgeDir(): string {
    return path.join(os.tmpdir(), "obsidian-vault-api-bridge");
  }

  // Returns null on success, or an error message on failure. Callers must
  // check the result instead of assuming the file is there afterwards.
  private ensureBridgeFile(): string | null {
    const bridgePath = path.join(this.getBridgeDir(), "bridge.js");
    try {
      // Client configs keep this stable path between sessions. Avoid touching
      // the file unless a plugin update changes the embedded bridge.
      ensureFileContent(bridgePath, BRIDGE_JS_SOURCE);
      if (!fs.existsSync(bridgePath)) return `${bridgePath} was not created`;
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn("[vault-api] could not write bridge.js:", msg);
      return msg;
    }
  }

  async onunload() { await this.stopServer(); }

  async startServer(): Promise<void> {
    if (this.server) return;
    this.server = new VaultMcpServer(this.app, this.settings.port, this.settings.apiKey, this.settings.allowedCommands);
    try {
      await this.server.start();
      console.log(`[vault-api] MCP server started on port ${this.settings.port}`);
    } catch (err) {
      new Notice(`Vault API: could not start on port ${this.settings.port}. Is it already in use?`);
      this.server = null;
    }
  }

  async stopServer(): Promise<void> {
    if (!this.server) return;
    await this.server.stop();
    this.server = null;
  }

  async restartServer() {
    await this.stopServer();
    await this.startServer();
    if (this.isRunning())
      new Notice(`Vault API: restarted on port ${this.settings.port}`);
  }

  isRunning() { return this.server !== null; }

  connectClaude() {
    // Restart server so it uses the current API key (fixes stale-key after regenerate)
    this.restartServer();

    const result = this.syncClaudeConfig(/* onlyIfPresent */ false);
    if (result === "added" || result === "updated") {
      new Notice(`${this.getSelectedClaudeTargetLabel()} configured! Restart it to apply.`, 6000);
    } else if (result === "unchanged") {
      new Notice(`${this.getSelectedClaudeTargetLabel()} is already configured correctly.`, 4000);
    } else {
      new Notice(`Vault API: could not write config — ${result}`, 8000);
    }
  }

  connectCodex() {
    this.restartServer();
    const result = this.syncCodexConfig();
    this.showConnectionNotice(this.getSelectedCodexTargetLabel(), result);
  }

  connectAntigravity() {
    this.restartServer();
    const result = this.syncJsonClientConfig(this.resolveAntigravityConfigPath(), "Google Antigravity");
    this.showConnectionNotice(this.getSelectedTargetLabel("Google Antigravity"), result);
  }

  private showConnectionNotice(client: string, result: ConfigSyncStatus | string) {
    if (result === "added" || result === "updated") {
      new Notice(`${client} configured! Restart ${client} to apply.`, 6000);
    } else if (result === "unchanged") {
      new Notice(`${client} is already configured correctly.`, 4000);
    } else {
      new Notice(`Vault API: could not write ${client} config — ${result}`, 8000);
    }
  }

  private syncJsonClientConfig(cfgPath: string, client: string): ConfigSyncStatus | string {
    const bridgeErr = this.ensureBridgeFile();
    if (bridgeErr) return `could not write bridge.js — ${bridgeErr}`;
    const bridgePath = path.join(this.getBridgeDir(), "bridge.js");
    let raw: string | undefined;
    if (fs.existsSync(cfgPath)) {
      try { raw = fs.readFileSync(cfgPath, "utf-8"); }
      catch (e) { return `could not read ${client} config — ${e instanceof Error ? e.message : e}`; }
    }
    let result;
    try {
      result = upsertJsonMcpServer(
        raw,
        bridgePath,
        this.settings.port,
        this.settings.apiKey,
        this.resolveNodeExecutablePath(),
      );
    }
    catch (e) { return `could not parse ${client} config — ${e instanceof Error ? e.message : e}`; }
    if (result.status === "unchanged") return result.status;
    return this.writeClientConfig(cfgPath, result.content, result.status);
  }

  private syncCodexConfig(): ConfigSyncStatus | string {
    const bridgeErr = this.ensureBridgeFile();
    if (bridgeErr) return `could not write bridge.js — ${bridgeErr}`;
    const bridgePath = path.join(this.getBridgeDir(), "bridge.js");
    const cfgPath = this.resolveCodexConfigPath();
    let raw: string | undefined;
    if (fs.existsSync(cfgPath)) {
      try { raw = fs.readFileSync(cfgPath, "utf-8"); }
      catch (e) { return `could not read Codex config — ${e instanceof Error ? e.message : e}`; }
    }
    let result;
    try {
      result = upsertCodexMcpServer(
        raw,
        bridgePath,
        this.settings.port,
        this.settings.apiKey,
        this.resolveNodeExecutablePath(),
      );
    }
    catch (e) { return `could not parse Codex config — ${e instanceof Error ? e.message : e}`; }
    if (result.status === "unchanged") return result.status;
    return this.writeClientConfig(cfgPath, result.content, result.status);
  }

  private writeClientConfig(cfgPath: string, content: string, status: ConfigSyncStatus): ConfigSyncStatus | string {
    try {
      const dir = path.dirname(cfgPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(cfgPath, content, "utf-8");
      return status;
    } catch (err) {
      return `could not write config — ${err instanceof Error ? err.message : err}`;
    }
  }

  // Writes or updates the "obsidian" entry in claude_desktop_config.json
  // without touching any other MCP server the user has configured there.
  // When onlyIfPresent is true, does nothing unless an "obsidian" entry
  // already exists — used by the silent on-load self-heal, so it can never
  // inject a new entry the user hasn't explicitly opted into via
  // "Connect Claude" at least once.
  private syncClaudeConfig(onlyIfPresent: boolean, target: ClaudeTarget = this.settings.claudeTarget): "added" | "updated" | "unchanged" | "skipped" | string {
    const bridgeErr = this.ensureBridgeFile();
    if (bridgeErr) return `could not write bridge.js — ${bridgeErr}`;
    const bridgePath = path.join(this.getBridgeDir(), "bridge.js");

    const cfgPath = this.resolveClaudeConfigPath(target);
    let cfg: Record<string, unknown> = {};
    if (fs.existsSync(cfgPath)) {
      try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8")); }
      catch (e) { return `could not parse Claude config — ${e instanceof Error ? e.message : e}`; }
    }
    const servers = (cfg.mcpServers ?? {}) as Record<string, unknown>;
    const existing = servers["obsidian"];
    if (!existing && onlyIfPresent) return "skipped";

    const desired = {
      command: this.resolveNodeExecutablePath(),
      args: [bridgePath, String(this.settings.port)],
      env: { VAULT_API_KEY: this.settings.apiKey },
    };
    if (existing && JSON.stringify(existing) === JSON.stringify(desired)) return "unchanged";

    servers["obsidian"] = desired;
    cfg.mcpServers = servers;
    const dir = path.dirname(cfgPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
    } catch (err) {
      return `could not write config — ${err instanceof Error ? err.message : err}`;
    }
    return existing ? "updated" : "added";
  }

  async loadSettings() {
    const saved = (await this.loadData() ?? {}) as Partial<Settings>;
    this.settings = Object.assign({}, DEFAULTS, saved);

    // Migrate the single path fields introduced in v1.2.1 to the selected
    // target fields without changing where an existing connection writes.
    let migrated = false;
    if (saved.claudeConfigPath?.trim() && !saved.claudeCliConfigPath?.trim() && !saved.claudeDesktopConfigPath?.trim()) {
      this.settings.claudeDesktopConfigPath = saved.claudeConfigPath.trim();
      migrated = true;
    }
    if (saved.codexConfigPath?.trim() && !saved.codexCliConfigPath?.trim() && !saved.codexAppConfigPath?.trim()) {
      this.settings.codexCliConfigPath = saved.codexConfigPath.trim();
      migrated = true;
    }
    if (saved.antigravityConfigPath?.trim() && !saved.antigravityCliConfigPath?.trim() && !saved.antigravityAppConfigPath?.trim()) {
      this.settings.antigravityAppConfigPath = saved.antigravityConfigPath.trim();
      migrated = true;
    }
    if (migrated) await this.saveSettings();
  }
  async saveSettings() { await this.saveData(this.settings); }
}

// ── Settings tab ──────────────────────────────────────────────────────────
class SettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: VaultApiPlugin) { super(app, plugin); }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Vault API — MCP connections" });

    // Status badge
    const badge = containerEl.createEl("p");
    const refresh = () => {
      badge.textContent = this.plugin.isRunning()
        ? `Running on port ${this.plugin.settings.port}`
        : "Stopped";
      badge.style.color = this.plugin.isRunning() ? "var(--color-green)" : "var(--color-red)";
    };
    refresh();

    containerEl.createEl("h3", { text: "Claude" });
    this.addClaudeTargetAndPathSettings(containerEl);

    // Connect button
    new Setting(containerEl)
      .setName("Connect to selected Claude client")
      .setDesc("Writes the MCP server entry to the selected Claude CLI or Desktop config file. Restart Claude after.")
      .addButton(b => b.setButtonText("Connect Claude").setCta().onClick(() => this.plugin.connectClaude()));

    containerEl.createEl("h3", { text: "ChatGPT app / Codex" });
    this.addTargetAndPathSettings(containerEl, "codex");

    new Setting(containerEl)
      .setName("Connect to ChatGPT app / Codex")
      .setDesc("Writes the MCP server entry to the selected Codex CLI or ChatGPT app config file. Restart it after.")
      .addButton(b => b.setButtonText("Connect ChatGPT app / Codex").setCta().onClick(() => this.plugin.connectCodex()));

    containerEl.createEl("h3", { text: "Google Antigravity" });
    this.addTargetAndPathSettings(containerEl, "antigravity");

    new Setting(containerEl)
      .setName("Connect to Google Antigravity")
      .setDesc("Writes the MCP server entry to the selected Antigravity CLI or app/IDE config file. Restart Antigravity after.")
      .addButton(b => b.setButtonText("Connect Antigravity").setCta().onClick(() => this.plugin.connectAntigravity()));

    new Setting(containerEl)
      .setName("Node executable")
      .setDesc("Command or absolute path used to start the MCP bridge. Leave empty to use 'node'. Reconnect clients after changing it.")
      .addText(text => {
        text.setPlaceholder("node").setValue(this.plugin.settings.nodeExecutablePath).onChange(async value => {
          this.plugin.settings.nodeExecutablePath = value.trim();
          await this.plugin.saveSettings();
        });
        text.inputEl.style.minWidth = "320px";
        text.inputEl.style.fontFamily = "var(--font-monospace)";
      })
      .addExtraButton(button => button
        .setIcon("reset")
        .setTooltip("Reset to node from PATH")
        .onClick(async () => {
          this.plugin.settings.nodeExecutablePath = "";
          await this.plugin.saveSettings();
          this.display();
        }));

    // Auto-start
    new Setting(containerEl)
      .setName("Auto-start")
      .setDesc("Start the MCP server when Obsidian loads.")
      .addToggle(t => t.setValue(this.plugin.settings.autoStart).onChange(async v => {
        this.plugin.settings.autoStart = v; await this.plugin.saveSettings();
      }));

    // Allowed commands
    new Setting(containerEl)
      .setName("Allowed commands")
      .setDesc("Glob patterns for allowed shell commands, separated by commas. Use '*' to allow all (default). Examples: 'git status, git log *'. Each pattern must match the whole command. A pattern like 'git *' or 'node *' allows everything that program can do, including running other commands. With a restricted list, shell operators such as ; & | $ > are rejected.")
      .addText(t => t.setValue(this.plugin.settings.allowedCommands).onChange(async v => {
        this.plugin.settings.allowedCommands = v || "*";
        await this.plugin.saveSettings();
      }));

    // Port
    new Setting(containerEl)
      .setName("Port")
      .setDesc("Port to listen on (default 2768). Requires restart to take effect.")
      .addText(t => t.setValue(String(this.plugin.settings.port)).onChange(async v => {
        const n = Number(v);
        if (Number.isInteger(n) && n > 0 && n < 65536) { this.plugin.settings.port = n; await this.plugin.saveSettings(); }
      }));

    // API key
    new Setting(containerEl)
      .setName("API Key")
      .setDesc("Auto-generated. Regenerating requires reconnecting each configured client.")
      .addText(t => {
        t.setValue(this.plugin.settings.apiKey);
        t.inputEl.setAttribute("readonly", "true");
        t.inputEl.type = "password";   // hidden by default so screenshots do not leak it
      })
      .addButton(b => b.setButtonText("Copy key").onClick(async () => {
        await navigator.clipboard.writeText(this.plugin.settings.apiKey);
        new Notice("API key copied.");
      }))
      .addButton(b => b.setButtonText("Regenerate").setWarning().onClick(async () => {
        this.plugin.settings.apiKey = generateKey();
        await this.plugin.saveSettings();
        await this.plugin.restartServer();   // update in-memory key immediately
        new Notice("Key regenerated. Click each client's Connect button again.");
        this.display();
      }));

    // Server controls
    new Setting(containerEl)
      .setName("Server control")
      .addButton(b => b.setButtonText("Restart").onClick(async () => {
        await this.plugin.restartServer(); refresh();
      }))
      .addButton(b => b.setButtonText("Stop").setWarning().onClick(async () => {
        await this.plugin.stopServer(); refresh();
      }));

    // URL info box
    const box = containerEl.createEl("div");
    box.style.cssText = "margin-top:16px;padding:12px;background:var(--background-secondary);border-radius:6px;" +
                        "font-family:var(--font-monospace);font-size:0.82em;word-break:break-all;";
    box.createEl("div", { text: `MCP URL: http://127.0.0.1:${this.plugin.settings.port}/sse` });
    box.createEl("div", {
      text: "Send the API key in the X-Api-Key request header. Use the Copy key button above. Clients that cannot set headers can append ?key=<key> to the URL.",
      attr: { style: "margin-top:6px;opacity:0.65;font-family:var(--font-text);font-size:0.9em;" },
    });

    // Health link — /health is now public, no key needed
    const link = containerEl.createEl("a", {
      text: "Check /health",
      href: `http://127.0.0.1:${this.plugin.settings.port}/health`,
    });
    link.style.cssText = "display:block;margin-top:8px;font-size:0.85em;";
    link.target = "_blank";
  }

  private addClaudeTargetAndPathSettings(containerEl: HTMLElement) {
    const target = this.plugin.settings.claudeTarget;
    const isCli = target === "cli";
    const defaultPath = isCli ? defaultClaudeCliConfigPath() : defaultClaudeConfigPath();
    const customPath = isCli ? this.plugin.settings.claudeCliConfigPath : this.plugin.settings.claudeDesktopConfigPath;

    new Setting(containerEl)
      .setName("Claude target")
      .setDesc("Choose Claude Code CLI or Claude Desktop for the Connect button.")
      .addDropdown(dropdown => dropdown
        .addOption("cli", "CLI")
        .addOption("desktop", "Desktop app")
        .setValue(target)
        .onChange(async value => {
          this.plugin.settings.claudeTarget = value as ClaudeTarget;
          await this.plugin.saveSettings();
          this.display();
        }));

    new Setting(containerEl)
      .setName(`Claude config file path (${isCli ? "CLI" : "Desktop app"})`)
      .setDesc(`Path to ${isCli ? "~/.claude.json" : "claude_desktop_config.json"}. Leave empty to use ${defaultPath}.`)
      .addText(text => {
        text.setPlaceholder(defaultPath).setValue(customPath).onChange(async value => {
          if (isCli) this.plugin.settings.claudeCliConfigPath = value.trim();
          else this.plugin.settings.claudeDesktopConfigPath = value.trim();
          await this.plugin.saveSettings();
        });
        text.inputEl.style.minWidth = "320px";
        text.inputEl.style.fontFamily = "var(--font-monospace)";
      })
      .addExtraButton(button => button
        .setIcon("reset")
        .setTooltip("Reset to auto-detected path")
        .onClick(async () => {
          if (isCli) this.plugin.settings.claudeCliConfigPath = "";
          else this.plugin.settings.claudeDesktopConfigPath = "";
          await this.plugin.saveSettings();
          this.display();
        }));
  }

  private addTargetAndPathSettings(containerEl: HTMLElement, client: "codex" | "antigravity") {
    const isCodex = client === "codex";
    const target = isCodex ? this.plugin.settings.codexTarget : this.plugin.settings.antigravityTarget;
    const defaultPath = isCodex ? defaultCodexConfigPath() : antigravityConfigCandidates()[0];
    const targetLabel = isCodex ? "ChatGPT app / Codex target" : "Antigravity target";
    const pathLabel = isCodex ? "ChatGPT app / Codex config file path" : "Antigravity config file path";
    const pathDescription = isCodex
      ? `Path to config.toml for the selected target. Leave empty to use ${defaultPath}.`
      : `Path to mcp_config.json for the selected target. Leave empty to use ${defaultPath}.`;

    new Setting(containerEl)
      .setName(targetLabel)
      .setDesc("Choose which client installation the Connect button will configure.")
      .addDropdown(dropdown => dropdown
        .addOption("cli", "CLI")
        .addOption("app", isCodex ? "ChatGPT app / Codex" : "App / IDE")
        .setValue(target)
        .onChange(async value => {
          if (isCodex) this.plugin.settings.codexTarget = value as ClientTarget;
          else this.plugin.settings.antigravityTarget = value as ClientTarget;
          await this.plugin.saveSettings();
          this.display();
        }));

    const customPath = isCodex
      ? target === "cli" ? this.plugin.settings.codexCliConfigPath : this.plugin.settings.codexAppConfigPath
      : target === "cli" ? this.plugin.settings.antigravityCliConfigPath : this.plugin.settings.antigravityAppConfigPath;
    new Setting(containerEl)
      .setName(`${pathLabel} (${target === "cli" ? "CLI" : isCodex ? "ChatGPT app / Codex" : "App / IDE"})`)
      .setDesc(pathDescription)
      .addText(text => {
        text.setPlaceholder(defaultPath).setValue(customPath).onChange(async value => {
          const valueTrimmed = value.trim();
          if (isCodex) {
            if (target === "cli") this.plugin.settings.codexCliConfigPath = valueTrimmed;
            else this.plugin.settings.codexAppConfigPath = valueTrimmed;
          } else if (target === "cli") {
            this.plugin.settings.antigravityCliConfigPath = valueTrimmed;
          } else {
            this.plugin.settings.antigravityAppConfigPath = valueTrimmed;
          }
          await this.plugin.saveSettings();
        });
        text.inputEl.style.minWidth = "320px";
        text.inputEl.style.fontFamily = "var(--font-monospace)";
      })
      .addExtraButton(button => button
        .setIcon("reset")
        .setTooltip("Reset to auto-detected path")
        .onClick(async () => {
          if (isCodex) {
            if (target === "cli") this.plugin.settings.codexCliConfigPath = "";
            else this.plugin.settings.codexAppConfigPath = "";
          } else if (target === "cli") {
            this.plugin.settings.antigravityCliConfigPath = "";
          } else {
            this.plugin.settings.antigravityAppConfigPath = "";
          }
          await this.plugin.saveSettings();
          this.display();
        }));
  }
}

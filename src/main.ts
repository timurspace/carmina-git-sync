import { Modal, Notice, Plugin, TFile, FileView, parseYaml, stringifyYaml } from "obsidian";
import { DEFAULT_SETTINGS, GitOperationResult, PluginSettings, SyncStatus } from "./types";
import { MultiSyncSettingsTab } from "./ui/settings-tab";
import { StatusBarItem } from "./ui/status-bar";
import { GitSync } from "./sync/git-sync";
import { repoExists } from "./github/api";
import { CANONICAL_CATALOG, LOCAL_CATALOG, projectCatalog, sameCatalog, sameCatalogStructure } from "./sync/local-catalog";

export type SyncProgress = Readonly<{ kind: "pull" | "push"; phase: string }> | null;

export default class CarminaGitSyncPlugin extends Plugin {
  settings!: PluginSettings;
  private statusBar!: StatusBarItem;
  private gitSync: GitSync | null = null;
  private syncInProgress: "pull" | "push" | null = null;
  private syncProgress: SyncProgress = null;
  private localCatalogBusy = false;
  private progressListeners = new Set<(progress: SyncProgress) => void>();

  /** A live, non-persistent indicator for manual Pull/Push operations. */
  subscribeSyncProgress(listener: (progress: SyncProgress) => void): () => void {
    this.progressListeners.add(listener);
    listener(this.syncProgress);
    return () => this.progressListeners.delete(listener);
  }

  private updateSyncProgress(kind: "pull" | "push", phase: string): void {
    this.syncProgress = { kind, phase };
    this.setStatus(kind === "pull" ? "pulling" : "pushing", phase);
    for (const listener of this.progressListeners) listener(this.syncProgress);
  }

  private clearSyncProgress(): void {
    this.syncProgress = null;
    for (const listener of this.progressListeners) listener(null);
  }

  async onload(): Promise<void> {
    await this.loadSettings();

    this.statusBar = new StatusBarItem(this);
    this.statusBar.onClick(() => void this.triggerPull());

    this.addSettingTab(new MultiSyncSettingsTab(this.app, this));

    this.addCommand({
      id: "pull-from-github",
      name: "Pull canonical state from GitHub",
      callback: () => void this.triggerPull(),
    });

    this.addCommand({
      id: "push-local-changes",
      name: "Push local changes to GitHub",
      callback: () => void this.triggerPush(),
    });

    this.addCommand({
      id: "adopt-github-canonical",
      name: "Adopt GitHub as canonical (destructive)",
      callback: () => void this.adoptGithubAsCanonical(),
    });

    this.addCommand({
      id: "open-local-carmina-catalog",
      name: "Open local Carmina catalog (device sorting)",
      callback: () => void this.openLocalCatalog(),
    });

    this.addCommand({
      id: "show-last-sync-log",
      name: "Show last sync log",
      callback: () => this.showLastSyncLog(),
    });

    if (this.isConfigured()) {
      await this.bootSyncEngine();
    }

    this.app.workspace.onLayoutReady(() => {
      if (this.settings.pullOnOpen && this.gitSync) {
        void this.triggerPull(false);
      }
    });
  }

  private isConfigured(): boolean {
    return Boolean(
      this.settings.githubToken &&
      this.settings.githubUsername &&
      this.settings.repoOwner &&
      this.settings.repoName &&
      this.settings.branch
    );
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) ?? {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);

    // Migration from upstream settings: preserve an explicitly selected repo when
    // possible, but never restore upstream auto-push behavior.
    if (!this.settings.repoOwner) {
      this.settings.repoOwner =
        (loaded as { githubUsername?: string }).githubUsername ||
        DEFAULT_SETTINGS.repoOwner;
    }
    if (!this.settings.branch) this.settings.branch = "main";
    this.settings.pullOnOpen = this.settings.pullOnOpen !== false;
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  setStatus(status: SyncStatus, detail?: string): void {
    this.statusBar.set(status, detail);
  }

  async connectConfiguredRepo(): Promise<GitOperationResult> {
    if (!this.settings.githubToken || !this.settings.githubUsername) {
      return {
        success: false,
        changed: false,
        message: "GitHub account is not connected.",
        error: "Connect GitHub first.",
        logs: [],
      };
    }

    const exists = await repoExists(
      this.settings.githubToken,
      this.settings.repoOwner,
      this.settings.repoName
    );
    if (!exists) {
      return {
        success: false,
        changed: false,
        message: "Configured repository was not found or is not accessible.",
        error: `${this.settings.repoOwner}/${this.settings.repoName}`,
        logs: [],
      };
    }

    await this.bootSyncEngine();
    return this.gitSync!.attachExistingRemote();
  }

  async bootSyncEngine(): Promise<void> {
    const {
      githubToken,
      githubUsername,
      repoOwner,
      repoName,
      branch,
      syncProfile,
    } = this.settings;

    if (!githubToken || !githubUsername || !repoOwner || !repoName || !branch) {
      this.gitSync = null;
      return;
    }

    const adapter = this.app.vault.adapter;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const vaultPath: string = (adapter as any).basePath ?? "";

    this.gitSync = new GitSync(
      adapter,
      vaultPath,
      githubToken,
      githubUsername,
      repoOwner,
      repoName,
      branch,
      (path) => this.isExcluded(path),
      syncProfile
    );
  }

  async triggerPull(showSuccessNotice = true): Promise<void> {
    if (!this.gitSync) {
      new Notice("Carmina Git Sync: connect and apply repository settings first.");
      return;
    }

    if (this.localCatalogBusy) {
      if (showSuccessNotice) new Notice("Local catalog is being prepared. Try Pull again.");
      return;
    }
    if (this.syncInProgress) {
      if (showSuccessNotice) {
        new Notice(
          `Carmina Git Sync: ${this.syncInProgress === "pull" ? "Pull" : "Push"} is already running.`
        );
      }
      return;
    }

    this.syncInProgress = "pull";
    try {
      this.updateSyncProgress("pull", "Preparing repository");
      let result = await this.gitSync.pullCanonical(
        showSuccessNotice ? "prompt" : "auto-keep-local",
        (detail) => this.updateSyncProgress("pull", detail)
      );

      if (showSuccessNotice && result.conflictPaths?.length) {
        const firstLogs = [...result.logs];
        this.updateSyncProgress("pull", "Waiting for your conflict decision");
        this.setStatus("conflict", `${result.conflictPaths.length} local difference(s)`);
        const choice = await choosePullConflictResolution(this.app, result.conflictPaths);

        if (choice === "cancel") {
          const logs = [...firstLogs, "DECISION Cancel Pull"];
          await this.recordLastOperation("pull", "Pull canceled. No local file was overwritten.", logs);
          this.setStatus("idle");
          new Notice("Pull canceled. No local file was overwritten.");
          return;
        }

        this.updateSyncProgress("pull", "Preparing repository");
        const resolved = await this.gitSync.pullCanonical(
          choice,
          (detail) => this.updateSyncProgress("pull", detail)
        );
        result = {
          ...resolved,
          logs: [
            ...firstLogs,
            `DECISION ${choice === "use-github" ? "Use GitHub" : "Keep local"}`,
            ...resolved.logs,
          ],
        };
      }

      if (!showSuccessNotice && result.conflictPaths?.length) {
        new Notice(
          `Carmina Git Sync: Pull paused for ${result.conflictPaths.length} conflicting file(s). ` +
          "Press Pull manually to choose a version."
        );
      }
      await this.finishOperation("pull", result, showSuccessNotice);
    } finally {
      this.syncInProgress = null;
      this.clearSyncProgress();
    }
  }

  async triggerPush(): Promise<void> {
    if (this.settings.readOnly) {
      new Notice("Carmina Git Sync: read-only mode is enabled. Push is blocked.");
      return;
    }

    if (!this.gitSync) {
      new Notice("Carmina Git Sync: connect and apply repository settings first.");
      return;
    }

    if (this.localCatalogBusy) {
      new Notice("Local catalog is being prepared. Try Push again.");
      return;
    }
    if (this.syncInProgress) {
      new Notice(
        `Carmina Git Sync: ${this.syncInProgress === "pull" ? "Pull" : "Push"} is already running.`
      );
      return;
    }

    this.syncInProgress = "push";
    try {
      const now = new Date().toISOString().replace("T", " ").slice(0, 19);
      const message = this.settings.commitMessageTemplate.split("{{datetime}}").join(now);

      this.updateSyncProgress("push", "Preparing repository");
      const result = await this.gitSync.pushLocalChanges(
        message,
        (detail) => this.updateSyncProgress("push", detail)
      );
      await this.finishOperation("push", result, true);
    } finally {
      this.syncInProgress = null;
      this.clearSyncProgress();
    }
  }

  async adoptGithubAsCanonical(): Promise<void> {
    if (this.syncInProgress || this.localCatalogBusy) {
      new Notice("Another Carmina operation is running.");
      return;
    }
    if (!this.gitSync) {
      new Notice("Carmina Git Sync: connect and apply repository settings first.");
      return;
    }

    const confirmed = window.confirm(
      "Adopt GitHub as canonical?\n\n" +
      "This rewrites the local configured branch to the current GitHub branch and " +
      "checks out GitHub's tracked files. Local tracked changes can be overwritten. " +
      "Use this only when GitHub is definitely the source of truth."
    );
    if (!confirmed) return;

    this.syncInProgress = "pull";
    try {
      this.setStatus("pulling");
      const result = await this.gitSync.adoptRemoteAsCanonical();
      await this.finishOperation("pull", result, true);
    } finally {
      this.syncInProgress = null;
    }
  }

  async applyRepositorySettings(): Promise<void> {
    if (this.syncInProgress || this.localCatalogBusy) {
      new Notice("Another Carmina operation is running.");
      return;
    }
    this.syncInProgress = "pull";
    try {
      this.setStatus("connecting");
      const result = await this.connectConfiguredRepo();
      if (result.success) {
        await this.saveSettings();
      }
      await this.finishOperation("pull", result, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus("error", message);
      new Notice(`Repository connection failed: ${message}`);
    } finally {
      this.syncInProgress = null;
    }
  }

  private async recordLastOperation(
    kind: "pull" | "push",
    message: string,
    logs: string[]
  ): Promise<void> {
    this.settings.lastOperationTime = Date.now();
    this.settings.lastOperationKind = kind;
    this.settings.lastOperationMessage = message;
    this.settings.lastOperationLog = logs.slice(-250);
    await this.saveSettings();
  }

  showLastSyncLog(): void {
    const logs = this.settings.lastOperationLog ?? [];
    if (logs.length === 0) {
      new Notice("Carmina Git Sync: no sync log is available yet.");
      return;
    }

    const when = this.settings.lastOperationTime
      ? new Date(this.settings.lastOperationTime).toLocaleString()
      : "unknown time";
    const kind = this.settings.lastOperationKind || "sync";
    const header = `Carmina Git Sync — last ${kind} — ${when}`;
    const body = [
      this.settings.lastOperationMessage,
      "",
      ...logs,
    ].filter((line, index, all) => line || (index > 0 && all[index - 1] !== ""));

    showLogModal(this.app, header, body);
  }

  private async finishOperation(
    kind: "pull" | "push",
    result: GitOperationResult,
    showSuccessNotice: boolean
  ): Promise<void> {
    this.settings.lastOperationTime = Date.now();
    this.settings.lastOperationKind = kind;
    this.settings.lastOperationMessage = result.message;
    this.settings.lastOperationLog = result.logs.slice(-250);

    if (result.success) {
      if (kind === "pull" && !result.conflictPaths?.length) this.settings.lastPullTime = Date.now();
      if (kind === "push" && result.changed) this.settings.lastPushTime = Date.now();
      if (!result.conflictPaths?.length && this.settings.localCatalogSource && this.isCarminaCatalogTarget()) {
        try {
          await this.refreshLocalCatalog(false);
          this.settings.lastOperationLog.push("LOCAL CATALOG refreshed; device sort kept when applicable");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.settings.lastOperationLog.push("LOCAL CATALOG not refreshed: " + message);
          new Notice("Git sync succeeded; local catalog not refreshed: " + message);
        }
      }
      await this.saveSettings();
      if (kind === "pull" && result.conflictPaths?.length) {
        // Background Pull must not silently mark an unresolved conflict as idle.
        this.setStatus("conflict", `${result.conflictPaths.length} path(s): run manual Pull`);
      } else {
        this.setStatus("idle");
      }
      if (showSuccessNotice) new Notice(result.message);
      return;
    }

    await this.saveSettings();
    this.setStatus("error", result.error ?? result.message);
    new Notice(`${result.message} ${result.error ?? ""}`.trim());
    showLogModal(this.app, "Carmina Git Sync", result.logs);
  }

  private isCarminaCatalogTarget(): boolean {
    return this.settings.repoOwner.toLowerCase() === "timurspace" &&
      this.settings.repoName.toLowerCase() === "carmina-et-sententiae" &&
      this.settings.branch === "main";
  }

  /** Opt-in, and optionally migrate a sort-only edit from the original Base. */
  async openLocalCatalog(): Promise<void> {
    if (this.syncInProgress || this.localCatalogBusy) {
      new Notice("Wait for the current Carmina operation to finish.");
      return;
    }
    this.localCatalogBusy = true;
    try {
      const file = await this.refreshLocalCatalog(true);
      if (file) await this.app.workspace.getLeaf(false).openFile(file);
    } catch (error) {
      new Notice("Local catalog: " + (error instanceof Error ? error.message : String(error)));
    } finally {
      this.localCatalogBusy = false;
    }
  }

  private async refreshLocalCatalog(interactive: boolean): Promise<TFile | null> {
    if (!this.gitSync || !this.isCarminaCatalogTarget()) {
      throw new Error("Connect and Pull Carmina main first.");
    }
    const snapshot = await this.gitSync.catalogSnapshot();
    const canonical = parseYaml(snapshot.canonical);
    const previous = this.settings.localCatalogSource ? parseYaml(this.settings.localCatalogSource) : null;
    const vault = this.app.vault;
    const found = vault.getAbstractFileByPath(LOCAL_CATALOG);
    if ((found && !(found instanceof TFile)) || (!found && await vault.adapter.exists(LOCAL_CATALOG))) {
      throw new Error("Reserved local catalog path exists, but is not a readable Bases file.");
    }
    let file = found instanceof TFile ? found : null;
    const oldLocalText = file ? await vault.read(file) : null;
    let local = oldLocalText === null ? null : parseYaml(oldLocalText);
    let migrate = false;

    if (interactive && !file && snapshot.working !== snapshot.canonical) {
      if (snapshot.staged || !sameCatalogStructure(canonical, parseYaml(snapshot.working))) {
        throw new Error("Original catalog has staged or structural changes. Resolve them first; no file was overwritten.");
      }
      let originalOpen = false;
      this.app.workspace.iterateAllLeaves(leaf => {
        if (leaf.view instanceof FileView && leaf.view.file?.path === CANONICAL_CATALOG) originalOpen = true;
      });
      if (originalOpen) throw new Error("Close the original Base tab before migrating its sorting, then run Open local Carmina catalog again.");
      if (!window.confirm(
        "Move the original catalog's local sorting to this device's catalog?\n\n" +
        "Close the original Base before continuing. Its Git version will be restored only after the local copy is saved. " +
        "No cards or structural changes will be touched."
      )) return null;
      local = parseYaml(snapshot.working);
      migrate = true;
    } else if (interactive && snapshot.working !== snapshot.canonical) {
      new Notice("Original catalog has local edits. They are unchanged; use the local catalog for sorting.");
    }

    const plan = projectCatalog(canonical, migrate ? canonical : previous, local);
    // Use the original YAML when no override is needed. Obsidian handles serialization otherwise.
    const next = sameCatalog(canonical, plan.catalog) ? snapshot.canonical : stringifyYaml(plan.catalog);
    await this.gitSync.ensureCatalogIgnored();
    if (!file) {
      file = await vault.create(LOCAL_CATALOG, next);
    } else if (!sameCatalog(local, plan.catalog)) {
      await vault.process(file, (current) => {
        if (current !== oldLocalText) throw new Error("Local catalog changed during refresh; try again.");
        return next;
      });
    }
    this.settings.localCatalogSource = snapshot.canonical;
    await this.saveSettings();
    if (migrate) await this.gitSync.restoreMigratedCatalog(snapshot, next);
    if (plan.droppedSorts.length) {
      new Notice("Default sort restored in changed view(s): " + plan.droppedSorts.join(", "));
    }
    return file;
  }

  private isExcluded(filepath: string): boolean {
    return this.settings.excludePatterns.some((pattern) => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      const regexStr = escaped.replace(/\*/g, ".*");
      return new RegExp(`^${regexStr}$`).test(filepath);
    });
  }
}

function showLogModal(
  app: import("obsidian").App,
  header: string,
  logs: string[]
): void {
  if (logs.length === 0) return;

  const modal = new Modal(app);
  modal.titleEl.setText(header);

  const body = logs.join("\n");
  const pre = modal.contentEl.createEl("pre");
  pre.style.cssText =
    "white-space:pre-wrap;word-break:break-word;font-family:monospace;" +
    "font-size:12px;max-height:60vh;overflow:auto;user-select:text;" +
    "background:var(--background-secondary);padding:8px;border-radius:6px;";
  pre.setText(body);

  const button = modal.contentEl.createEl("button", { text: "Copy log" });
  button.style.marginTop = "8px";
  button.onclick = () => {
    void navigator.clipboard?.writeText(body);
    new Notice("Sync log copied.");
  };

  modal.open();
}


type PullConflictChoice = "use-github" | "keep-local" | "cancel";

function choosePullConflictResolution(
  app: import("obsidian").App,
  paths: string[]
): Promise<PullConflictChoice> {
  return new Promise((resolve) => {
    const modal = new Modal(app);
    let settled = false;

    const finish = (choice: PullConflictChoice) => {
      if (settled) return;
      settled = true;
      resolve(choice);
      modal.close();
    };

    modal.titleEl.setText("Local files differ from GitHub");
    modal.contentEl.createEl("p", {
      text:
        "GitHub is canonical, but these local paths differ from the canonical state. " +
        "This can be a phone edit, a stale file, or a file left behind by an interrupted Pull. " +
        "Use GitHub replaces the phone copy. Keep local explicitly preserves " +
        "the phone copy and updates Git history; a later Push will send the local " +
        "version to GitHub. Cancel changes nothing. " +
        "Automatic Pull never resolves conflicting edits by itself.",
    });

    const list = modal.contentEl.createEl("ul");
    for (const path of paths.slice(0, 10)) {
      list.createEl("li", { text: path });
    }
    if (paths.length > 10) {
      list.createEl("li", { text: `…and ${paths.length - 10} more` });
    }

    const actions = modal.contentEl.createDiv();
    actions.style.cssText =
      "display:flex;gap:8px;flex-wrap:wrap;margin-top:16px;justify-content:flex-end;";

    const keepLocal = actions.createEl("button", { text: "Keep local" });
    keepLocal.onclick = () => finish("keep-local");

    const useGithub = actions.createEl("button", { text: "Use GitHub" });
    useGithub.addClass("mod-cta");
    useGithub.onclick = () => finish("use-github");

    const cancel = actions.createEl("button", { text: "Cancel Pull" });
    cancel.onclick = () => finish("cancel");

    modal.onClose = () => {
      if (!settled) {
        settled = true;
        resolve("cancel");
      }
    };

    modal.open();
  });
}

import * as path from 'path';
import * as vscode from 'vscode';
import { ScriptItemData } from './models';
import {
  ProjectTreeDataProvider,
  ScriptCommandTreeItem,
  ScriptGroupTreeItem,
  ScriptTreeElement,
} from './treeDataProvider';

const CONFIG_WATCH_GLOB =
  '**/{package.json,pyproject.toml,Pipfile,Makefile,makefile,GNUmakefile,Justfile,justfile,.justfile,Cargo.toml,build.gradle,build.gradle.kts,pom.xml,*.sln,*.slnx,*.csproj,*.fsproj,*.vbproj,dotnet-tools.json,tasks.json,pnpm-lock.yaml,yarn.lock,bun.lockb,bun.lock,package-lock.json,poetry.lock,pdm.lock,uv.lock,Pipfile.lock}';

/**
 * Manages reusable integrated VS Code terminals keyed by working directory.
 */
export class ScriptTerminalManager implements vscode.Disposable {
  private readonly terminalsByCwd = new Map<string, vscode.Terminal>();
  private readonly closeListener: vscode.Disposable;

  constructor() {
    this.closeListener = vscode.window.onDidCloseTerminal((closedTerminal) => {
      for (const [cwd, term] of this.terminalsByCwd.entries()) {
        if (term === closedTerminal) {
          this.terminalsByCwd.delete(cwd);
        }
      }
    });
  }

  /**
   * Executes a script inside a reused integrated terminal for its working directory.
   */
  public runScript(script: ScriptItemData): vscode.Terminal {
    let terminal = this.terminalsByCwd.get(script.cwd);
    if (!terminal || terminal.exitStatus !== undefined) {
      const folderName = path.basename(script.cwd) || 'Projekt';
      terminal = vscode.window.createTerminal({
        name: `Skripte (${folderName})`,
        cwd: script.cwd,
      });
      this.terminalsByCwd.set(script.cwd, terminal);
    }

    terminal.show(false);
    terminal.sendText(script.executionCommand, true);
    return terminal;
  }

  public dispose(): void {
    this.closeListener.dispose();
    this.terminalsByCwd.clear();
  }
}

/**
 * Opens a configuration file in the text editor and reveals the given 1-based line number.
 */
export async function openConfigFileAtLine(
  configPath: string,
  lineNumber = 1
): Promise<void> {
  const uri = vscode.Uri.file(configPath);
  const document = await vscode.workspace.openTextDocument(uri);
  const zeroBasedLine = Math.max(0, lineNumber - 1);
  const position = new vscode.Position(zeroBasedLine, 0);
  const selection = new vscode.Selection(position, position);

  await vscode.window.showTextDocument(document, {
    selection,
    preview: false,
  });
}

/**
 * Type guard checking whether a value is a valid executable ScriptItemData object.
 */
export function isScriptItemData(value: unknown): value is ScriptItemData {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.executionCommand === 'string' &&
    candidate.executionCommand.trim().length > 0 &&
    typeof candidate.cwd === 'string'
  );
}

/**
 * Resolves a ScriptItemData payload from a command argument (class instance, plain object,
 * serialized wrapper, or script ID) with optional fallback to the current TreeView selection.
 */
export function resolveScriptData(
  arg: unknown,
  selection: readonly ScriptTreeElement[] = [],
  findById?: (id: string) => ScriptItemData | undefined
): ScriptItemData | undefined {
  if (typeof arg === 'string') {
    return findById ? findById(arg) : undefined;
  }
  if (arg instanceof ScriptCommandTreeItem) {
    return isScriptItemData(arg.script) ? arg.script : undefined;
  }
  if (isScriptItemData(arg)) {
    return arg;
  }
  if (arg && typeof arg === 'object' && 'script' in arg) {
    const wrapped = (arg as { script: unknown }).script;
    if (isScriptItemData(wrapped)) {
      return wrapped;
    }
  }
  if ((arg === undefined || arg === null) && selection.length > 0) {
    return resolveScriptData(selection[0], [], findById);
  }
  return undefined;
}

/**
 * Resolves a config file path and 1-based line number from a command argument or TreeView selection.
 */
export function resolveConfigTarget(
  arg: unknown,
  selection: readonly ScriptTreeElement[] = []
): { configPath: string; lineNumber: number } | undefined {
  if (arg instanceof ScriptCommandTreeItem) {
    return arg.script.configPath
      ? { configPath: arg.script.configPath, lineNumber: arg.script.lineNumber ?? 1 }
      : undefined;
  }
  if (arg instanceof ScriptGroupTreeItem) {
    return arg.group.configPath
      ? { configPath: arg.group.configPath, lineNumber: 1 }
      : undefined;
  }
  if (isScriptItemData(arg)) {
    return arg.configPath
      ? { configPath: arg.configPath, lineNumber: arg.lineNumber ?? 1 }
      : undefined;
  }
  if (arg && typeof arg === 'object') {
    if ('script' in arg) {
      const wrapped = (arg as { script: unknown }).script;
      if (wrapped && typeof wrapped === 'object') {
        const scriptObj = wrapped as Record<string, unknown>;
        if (typeof scriptObj.configPath === 'string' && scriptObj.configPath.length > 0) {
          return {
            configPath: scriptObj.configPath,
            lineNumber: typeof scriptObj.lineNumber === 'number' ? scriptObj.lineNumber : 1,
          };
        }
      }
    }
    if ('group' in arg) {
      const wrapped = (arg as { group: unknown }).group;
      if (wrapped && typeof wrapped === 'object') {
        const groupObj = wrapped as Record<string, unknown>;
        if (typeof groupObj.configPath === 'string' && groupObj.configPath.length > 0) {
          return {
            configPath: groupObj.configPath,
            lineNumber: 1,
          };
        }
      }
    }
  }
  if ((arg === undefined || arg === null) && selection.length > 0) {
    return resolveConfigTarget(selection[0], []);
  }
  return undefined;
}

/**
 * Called when the extension is activated.
 */
export function activate(context: vscode.ExtensionContext): void {
  const treeProvider = new ProjectTreeDataProvider();
  const terminalManager = new ScriptTerminalManager();

  const treeView = vscode.window.createTreeView('vscode-script-panel.treeView', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });

  const runScriptDisposable = vscode.commands.registerCommand(
    'vscode-script-panel.runScript',
    (item?: unknown) => {
      const script = resolveScriptData(item, treeView.selection, (id) =>
        treeProvider.findScriptById(id)
      );
      if (!script) {
        vscode.window.showWarningMessage(
          'Kein gültiger Skriptbefehl zum Ausführen ausgewählt.'
        );
        return;
      }
      terminalManager.runScript(script);
    }
  );

  const openConfigDisposable = vscode.commands.registerCommand(
    'vscode-script-panel.openConfigFile',
    async (item?: unknown) => {
      const target = resolveConfigTarget(item, treeView.selection);

      if (!target) {
        vscode.window.showInformationMessage(
          'Für diesen Eintrag ist keine Konfigurationsdatei hinterlegt.'
        );
        return;
      }

      try {
        await openConfigFileAtLine(target.configPath, target.lineNumber);
      } catch {
        vscode.window.showErrorMessage(
          `Konfigurationsdatei konnte nicht geöffnet werden: ${target.configPath}`
        );
      }
    }
  );

  const refreshDisposable = vscode.commands.registerCommand(
    'vscode-script-panel.refreshTree',
    () => {
      treeProvider.refresh();
    }
  );

  // Watch project configuration files for automatic TreeView updates
  const fileWatcher = vscode.workspace.createFileSystemWatcher(CONFIG_WATCH_GLOB);
  const onFileChange = (): void => treeProvider.refresh();
  const watcherCreateSub = fileWatcher.onDidCreate(onFileChange);
  const watcherChangeSub = fileWatcher.onDidChange(onFileChange);
  const watcherDeleteSub = fileWatcher.onDidDelete(onFileChange);

  const configChangeSub = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('vscode-script-panel')) {
      treeProvider.refresh();
    }
  });

  const workspaceFoldersSub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    treeProvider.refresh();
  });

  context.subscriptions.push(
    treeProvider,
    terminalManager,
    treeView,
    runScriptDisposable,
    openConfigDisposable,
    refreshDisposable,
    fileWatcher,
    watcherCreateSub,
    watcherChangeSub,
    watcherDeleteSub,
    configChangeSub,
    workspaceFoldersSub
  );
}

/**
 * Called when the extension is deactivated.
 */
export function deactivate(): void {
  // Disposables registered in context.subscriptions are cleaned up automatically
}

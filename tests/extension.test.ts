import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockTerminals: Array<{
  name: string;
  cwd?: string;
  exitStatus?: unknown;
  show: ReturnType<typeof vi.fn>;
  sendText: ReturnType<typeof vi.fn>;
}> = [];

let closeTerminalCallback: ((term: unknown) => void) | undefined;
const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
let mockTreeView: {
  selection: unknown[];
  dispose: ReturnType<typeof vi.fn>;
} = {
  selection: [],
  dispose: vi.fn(),
};

vi.mock('vscode', () => ({
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TreeItem: class {
    label: string;
    collapsibleState: number;
    id?: string;
    tooltip?: string;
    description?: string;
    contextValue?: string;
    iconPath?: unknown;
    command?: unknown;
    constructor(label: string, collapsibleState: number) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  },
  ThemeIcon: class {
    constructor(public readonly id: string) {}
  },
  EventEmitter: class {
    event = vi.fn();
    fire = vi.fn();
    dispose = vi.fn();
  },
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
  },
  Position: class {
    constructor(
      public readonly line: number,
      public readonly character: number
    ) {}
  },
  Selection: class {
    constructor(
      public readonly anchor: unknown,
      public readonly active: unknown
    ) {}
  },
  window: {
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showTextDocument: vi.fn(async () => ({})),
    registerTreeDataProvider: vi.fn(() => ({ dispose: vi.fn() })),
    createTreeView: vi.fn(() => {
      mockTreeView = {
        selection: [],
        dispose: vi.fn(),
      };
      return mockTreeView;
    }),
    createTerminal: vi.fn((options: { name: string; cwd?: string }) => {
      const term = {
        name: options.name,
        cwd: options.cwd,
        exitStatus: undefined,
        show: vi.fn(),
        sendText: vi.fn(),
      };
      mockTerminals.push(term);
      return term;
    }),
    onDidCloseTerminal: vi.fn((cb: (term: unknown) => void) => {
      closeTerminalCallback = cb;
      return { dispose: vi.fn() };
    }),
  },
  commands: {
    registerCommand: vi.fn((command: string, callback: (...args: unknown[]) => unknown) => {
      registeredCommands.set(command, callback);
      return { dispose: vi.fn() };
    }),
  },
  workspace: {
    workspaceFolders: undefined as
      | Array<{ name: string; uri: { fsPath: string } }>
      | undefined,
    getConfiguration: vi.fn(() => ({
      get: vi.fn(() => undefined),
    })),
    openTextDocument: vi.fn(async (uri: { fsPath: string }) => ({ uri })),
    createFileSystemWatcher: vi.fn(() => ({
      onDidCreate: vi.fn(() => ({ dispose: vi.fn() })),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
      onDidDelete: vi.fn(() => ({ dispose: vi.fn() })),
      dispose: vi.fn(),
    })),
    onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
    onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
  },
}));

import {
  activate,
  openConfigFileAtLine,
  resolveConfigTarget,
  resolveScriptData,
  ScriptTerminalManager,
} from '../src/extension';
import {
  detectNodeRunner,
  parseCargoToml,
  parseCustomJsonConfigFile,
  parseDotnetProject,
  parseDotnetSolution,
  parseDotnetToolsJson,
  parseGradleFile,
  parseJustfile,
  parseMakefile,
  parsePackageJson,
  parsePipfile,
  parsePomXml,
  parsePyprojectToml,
  parseVsCodeTasksJson,
} from '../src/parsers';
import { DEFAULT_EXCLUDED_FOLDERS, scanWorkspaceForScripts } from '../src/scanner';
import {
  ProjectTreeDataProvider,
  ScriptCommandTreeItem,
  ScriptGroupTreeItem,
} from '../src/treeDataProvider';

describe('Parsers & Runner Detection', () => {
  it('detects Node.js runner from packageManager field and lockfiles', () => {
    expect(detectNodeRunner(new Set(), 'pnpm@9.1.0')).toBe('pnpm');
    expect(detectNodeRunner(new Set(['yarn.lock']))).toBe('yarn');
    expect(detectNodeRunner(new Set(['bun.lockb']))).toBe('bun');
    expect(detectNodeRunner(new Set(['pnpm-lock.yaml']))).toBe('pnpm');
    expect(detectNodeRunner(new Set(), undefined, 'npm')).toBe('npm');
  });

  it('parses package.json scripts with line numbers and detected runner', () => {
    const pkgContent = [
      '{',
      '  "name": "demo",',
      '  "scripts": {',
      '    "dev": "vite",',
      '    "build": "tsc && vite build"',
      '  }',
      '}',
    ].join('\n');

    const { runner, scripts } = parsePackageJson(
      pkgContent,
      '/proj/package.json',
      '/proj',
      new Set(['pnpm-lock.yaml'])
    );

    expect(runner).toBe('pnpm');
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toMatchObject({
      name: 'dev',
      detail: 'vite',
      executionCommand: 'pnpm run dev',
      lineNumber: 4,
    });
    expect(scripts[1]).toMatchObject({
      name: 'build',
      detail: 'tsc && vite build',
      executionCommand: 'pnpm run build',
      lineNumber: 5,
    });
  });

  it('parses pyproject.toml and Pipfile scripts', () => {
    const pyproject = [
      '[tool.poetry]',
      'name = "demo"',
      '',
      '[tool.poetry.scripts]',
      'serve = "app.main:run"',
      '',
      '[tool.taskipy.tasks]',
      'test = "pytest -v"',
    ].join('\n');

    const { runner, scripts } = parsePyprojectToml(
      pyproject,
      '/proj/pyproject.toml',
      '/proj',
      new Set(['poetry.lock'])
    );

    expect(runner).toBe('poetry');
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toMatchObject({
      name: 'serve',
      executionCommand: 'poetry run serve',
      lineNumber: 5,
    });
    expect(scripts[1]).toMatchObject({
      name: 'test',
      executionCommand: 'poetry run task test',
      lineNumber: 8,
    });

    const pipfile = ['[scripts]', 'lint = "flake8 src"'].join('\n');
    const pipScripts = parsePipfile(pipfile, '/proj/Pipfile', '/proj');
    expect(pipScripts).toHaveLength(1);
    expect(pipScripts[0].executionCommand).toBe('pipenv run lint');
  });

  it('parses Makefile and Justfile targets/recipes', () => {
    const makefile = [
      '.PHONY: build clean',
      'CC := gcc',
      '',
      'build: src/main.c',
      '\t@gcc -o app src/main.c',
      '',
      'clean:',
      '\trm -rf app',
    ].join('\n');

    const makeScripts = parseMakefile(makefile, '/proj/Makefile', '/proj');
    expect(makeScripts.map((s) => s.name)).toEqual(['build', 'clean']);
    expect(makeScripts[0].detail).toBe('gcc -o app src/main.c');
    expect(makeScripts[0].lineNumber).toBe(4);

    const justfile = [
      'set dotenv-load := true',
      '',
      '# Startet den Entwicklungsserver',
      'dev port="3000":',
      '  npm run dev -- --port {{port}}',
    ].join('\n');

    const justScripts = parseJustfile(justfile, '/proj/Justfile', '/proj');
    expect(justScripts).toHaveLength(1);
    expect(justScripts[0]).toMatchObject({
      name: 'dev',
      detail: 'Startet den Entwicklungsserver',
      executionCommand: 'just dev',
      lineNumber: 4,
    });
  });

  it('parses Cargo.toml, build.gradle, and pom.xml', () => {
    const cargo = [
      '[package]',
      'name = "rust-app"',
      'version = "0.1.0"',
      '',
      '[package.metadata.scripts]',
      ' migrate = "sqlx migrate run"',
    ].join('\n');

    const cargoScripts = parseCargoToml(cargo, '/proj/Cargo.toml', '/proj');
    expect(cargoScripts.map((s) => s.name)).toContain('build');
    expect(cargoScripts.map((s) => s.name)).toContain('test');
    expect(cargoScripts.find((s) => s.name === 'migrate')?.executionCommand).toBe(
      'sqlx migrate run'
    );

    const gradle = [
      'plugins { id("java") }',
      'tasks.register("integrationTest") {',
      '  println("Running integration tests")',
      '}',
    ].join('\n');

    const gradleScripts = parseGradleFile(
      gradle,
      '/proj/build.gradle.kts',
      '/proj',
      new Set(['gradlew']),
      false
    );
    expect(gradleScripts.find((s) => s.name === 'build')?.executionCommand).toBe(
      './gradlew build'
    );
    expect(
      gradleScripts.find((s) => s.name === 'integrationTest')?.executionCommand
    ).toBe('./gradlew integrationTest');

    const pom = '<project><modelVersion>4.0.0</modelVersion></project>';
    const mavenScripts = parsePomXml(pom, '/proj/pom.xml', '/proj', new Set(), false);
    expect(mavenScripts.map((s) => s.name)).toEqual([
      'compile',
      'test',
      'package',
      'install',
      'clean',
    ]);
  });

  it('parses .vscode/tasks.json with comments and custom JSON config files', () => {
    const tasksJson = [
      '{',
      '  // VS Code Tasks configuration',
      '  "version": "2.0.0",',
      '  "tasks": [',
      '    {',
      '      "label": "Docker Compose Up",',
      '      "type": "shell",',
      '      "command": "docker compose up -d",',
      '    }',
      '  ]',
      '}',
    ].join('\n');

    const tasks = parseVsCodeTasksJson(tasksJson, '/proj/.vscode/tasks.json', '/proj');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      name: 'Docker Compose Up',
      executionCommand: 'docker compose up -d',
      lineNumber: 6,
    });

    const composerJson = JSON.stringify({
      scripts: {
        'test:unit': 'phpunit',
      },
    });
    const customScripts = parseCustomJsonConfigFile(
      composerJson,
      '/proj/composer.json',
      '/proj',
      {
        fileName: 'composer.json',
        jsonScriptsKey: 'scripts',
        runnerCommand: 'composer run',
      }
    );
    expect(customScripts).toHaveLength(1);
    expect(customScripts[0].executionCommand).toBe('composer run test:unit');
  });

  it('parses .NET solutions (.sln with BOM and .slnx)', () => {
    const slnContent = [
      '\uFEFF',
      'Microsoft Visual Studio Solution File, Format Version 12.00',
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "MyApp", "src\\MyApp\\MyApp.csproj", "{11111111-1111-1111-1111-111111111111}"',
      'EndProject',
    ].join('\n');

    const slnScripts = parseDotnetSolution(
      slnContent,
      '/proj/My Solution.sln',
      '/proj'
    );
    expect(slnScripts.map((s) => s.name)).toEqual([
      'build',
      'test',
      'restore',
      'clean',
      'publish',
    ]);
    expect(slnScripts[0]).toMatchObject({
      executionCommand: 'dotnet build "My Solution.sln"',
      sourceType: 'dotnet',
      runner: 'dotnet',
      lineNumber: 2,
    });

    const slnxContent = [
      '<Solution>',
      '  <Project Path="src/App/App.csproj" />',
      '</Solution>',
    ].join('\n');
    const slnxScripts = parseDotnetSolution(slnxContent, '/proj/App.slnx', '/proj');
    expect(slnxScripts.map((s) => s.executionCommand)).toContain('dotnet test App.slnx');
    expect(slnxScripts[0].lineNumber).toBe(1);

    expect(parseDotnetSolution('not a solution', '/proj/Invalid.sln', '/proj')).toEqual([]);
    expect(parseDotnetSolution('<Project />', '/proj/Invalid.slnx', '/proj')).toEqual([]);
  });

  it('parses .NET projects (.csproj/.fsproj) by project type and custom MSBuild targets', () => {
    const consoleCsproj = [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup>',
      '    <OutputType>Exe</OutputType>',
      '    <TargetFramework>net9.0</TargetFramework>',
      '  </PropertyGroup>',
      '  <!-- <Target Name="CommentedOut" /> -->',
      '  <Target Name="_InternalHelper" />',
      '  <Target Name="GenerateDocs" AfterTargets="Build">',
      '    <Message Text="Generating docs..." Importance="high" />',
      '  </Target>',
      '</Project>',
    ].join('\n');

    const consoleScripts = parseDotnetProject(
      consoleCsproj,
      '/proj/src/My App.csproj',
      '/proj/src'
    );
    expect(consoleScripts.map((s) => s.name)).toEqual([
      'run',
      'watch',
      'build',
      'publish',
      'restore',
      'clean',
      'GenerateDocs',
    ]);
    expect(consoleScripts[0].executionCommand).toBe('dotnet run --project "My App.csproj"');
    expect(consoleScripts[6]).toMatchObject({
      name: 'GenerateDocs',
      executionCommand: 'dotnet build "My App.csproj" -t:GenerateDocs',
      lineNumber: 8,
    });

    const webCsproj = [
      '<Project Sdk="Microsoft.NET.Sdk.Web">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>',
      '</Project>',
    ].join('\n');
    const webScripts = parseDotnetProject(webCsproj, '/proj/WebApi.csproj', '/proj');
    expect(webScripts.map((s) => s.name)).toContain('run');
    expect(webScripts.map((s) => s.name)).toContain('watch');
    expect(webScripts.map((s) => s.name)).toContain('publish');

    const testCsproj = [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>',
      '  <ItemGroup>',
      '    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" />',
      '    <PackageReference Include="xunit" Version="2.9.2" />',
      '  </ItemGroup>',
      '</Project>',
    ].join('\n');
    const testScripts = parseDotnetProject(testCsproj, '/proj/App.Tests.csproj', '/proj');
    expect(testScripts.map((s) => s.name)).toEqual([
      'test',
      'watch',
      'build',
      'restore',
      'clean',
    ]);
    expect(testScripts[0].executionCommand).toBe('dotnet test App.Tests.csproj');
    expect(testScripts[1].executionCommand).toBe('dotnet watch test --project App.Tests.csproj');

    const libFsproj = [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>',
      '</Project>',
    ].join('\n');
    const libScripts = parseDotnetProject(libFsproj, '/proj/Core.fsproj', '/proj');
    expect(libScripts.map((s) => s.name)).toEqual(['build', 'pack', 'restore', 'clean']);
    expect(libScripts[1].executionCommand).toBe('dotnet pack Core.fsproj');
  });

  it('parses .config/dotnet-tools.json with UTF-8 BOM and resolves ${workspaceFolder} in tasks.json', () => {
    const toolsJson =
      '\uFEFF' +
      JSON.stringify(
        {
          version: 1,
          isRoot: true,
          tools: {
            'dotnet-ef': {
              version: '9.0.0',
              commands: ['dotnet-ef'],
            },
            fantomas: {
              version: '6.3.16',
              commands: ['fantomas'],
            },
          },
        },
        null,
        2
      );

    const toolScripts = parseDotnetToolsJson(
      toolsJson,
      '/proj/.config/dotnet-tools.json',
      '/proj'
    );
    expect(toolScripts).toHaveLength(2);
    expect(toolScripts[0]).toMatchObject({
      name: 'dotnet-ef',
      detail: 'Lokales .NET-Tool (dotnet-ef 9.0.0)',
      executionCommand: 'dotnet tool run dotnet-ef',
      runner: 'dotnet tool',
      sourceType: 'dotnet',
      lineNumber: 8,
    });
    expect(toolScripts[1]).toMatchObject({
      name: 'fantomas',
      executionCommand: 'dotnet tool run fantomas',
      lineNumber: 14,
    });

    const dotnetTasksJson = JSON.stringify({
      version: '2.0.0',
      tasks: [
        {
          label: 'build',
          command: 'dotnet',
          type: 'process',
          args: [
            'build',
            '${workspaceFolder}/App.csproj',
            '/property:GenerateFullPaths=true',
          ],
        },
      ],
    });
    const tasks = parseVsCodeTasksJson(
      dotnetTasksJson,
      '/my workspace/.vscode/tasks.json',
      '/my workspace'
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0].executionCommand).toBe(
      'dotnet build "/my workspace/App.csproj" /property:GenerateFullPaths=true'
    );
  });
  it('parses Godot-style .vscode/tasks.json with colons and deduplicates repeated labels', () => {
    const godotTasksJson = JSON.stringify({
      version: '2.0.0',
      tasks: [
        {
          label: 'Godot: Editor öffnen',
          type: 'shell',
          command: 'godot',
          args: ['--editor', '--path', '${workspaceFolder}'],
        },
        {
          label: 'Godot: Spiel starten',
          type: 'shell',
          command: 'godot',
          args: ['--path', '${workspaceFolder}'],
        },
        {
          label: 'Godot: Spiel starten',
          type: 'shell',
          command: 'godot',
          args: ['--debug', '--path', '${workspaceFolder}'],
        },
      ],
    });

    const tasks = parseVsCodeTasksJson(
      godotTasksJson,
      '/godot game/.vscode/tasks.json',
      '/godot game'
    );
    expect(tasks).toHaveLength(3);
    expect(tasks[0]).toMatchObject({
      name: 'Godot: Editor öffnen',
      executionCommand: 'godot --editor --path "/godot game"',
    });
    expect(tasks[1]).toMatchObject({
      name: 'Godot: Spiel starten',
      executionCommand: 'godot --path "/godot game"',
    });
    expect(tasks[2]).toMatchObject({
      name: 'Godot: Spiel starten',
      executionCommand: 'godot --debug --path "/godot game"',
    });
    expect(new Set(tasks.map((t) => t.id)).size).toBe(3);
    expect(tasks[1].id).toBe('/godot game/.vscode/tasks.json::Godot: Spiel starten');
    expect(tasks[2].id).toBe('/godot game/.vscode/tasks.json::Godot: Spiel starten::2');
  });
});

describe('Workspace Scanner & TreeView Integration', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    mockTerminals.length = 0;
    registeredCommands.clear();
    mockTreeView.selection = [];
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('scans workspace recursively (monorepo) while ignoring excluded folders', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'script-panel-test-'));
    await fs.writeFile(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ scripts: { build: 'tsc' } })
    );

    const subPkgDir = path.join(tempDir, 'packages', 'web');
    await fs.mkdir(subPkgDir, { recursive: true });
    await fs.writeFile(
      path.join(subPkgDir, 'package.json'),
      JSON.stringify({ scripts: { start: 'vite' } })
    );

    // Ignored node_modules folder
    const ignoredDir = path.join(tempDir, 'node_modules', 'some-pkg');
    await fs.mkdir(ignoredDir, { recursive: true });
    await fs.writeFile(
      path.join(ignoredDir, 'package.json'),
      JSON.stringify({ scripts: { shouldIgnore: 'echo nope' } })
    );

    const groups = await scanWorkspaceForScripts(
      [{ name: 'root', fsPath: tempDir }],
      {
        maxDepth: 4,
        excludeFolders: DEFAULT_EXCLUDED_FOLDERS,
        defaultNodeRunner: 'npm',
        defaultPythonRunner: 'python',
        customScripts: [
          {
            name: 'Eigenes Backup',
            command: './backup.sh',
            description: 'Sichert die Datenbank',
          },
        ],
        customConfigFiles: [],
      }
    );

    expect(groups.map((g) => g.label)).toEqual([
      'package.json',
      'packages/web/package.json',
      'Eigene Befehle (Settings)',
    ]);

    const provider = new ProjectTreeDataProvider();
    const vscodeMod = await import('vscode');
    (vscodeMod.workspace as { workspaceFolders?: unknown }).workspaceFolders = [
      { name: 'root', uri: { fsPath: tempDir } },
    ];

    const rootTreeItems = await provider.getChildren();
    expect(rootTreeItems.length).toBeGreaterThanOrEqual(2);
    expect(rootTreeItems[0]).toBeInstanceOf(ScriptGroupTreeItem);

    const childItems = await provider.getChildren(rootTreeItems[0]);
    expect(childItems).toHaveLength(1);
  });

  it('discovers .NET solutions, projects, and tools while ignoring bin and obj folders', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'script-panel-dotnet-'));

    await fs.writeFile(
      path.join(tempDir, 'Demo.sln'),
      'Microsoft Visual Studio Solution File, Format Version 12.00\n'
    );

    const appDir = path.join(tempDir, 'src', 'App');
    await fs.mkdir(appDir, { recursive: true });
    await fs.writeFile(
      path.join(appDir, 'App.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>'
    );

    const testDir = path.join(tempDir, 'tests', 'App.Tests');
    await fs.mkdir(testDir, { recursive: true });
    await fs.writeFile(
      path.join(testDir, 'App.Tests.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" /></ItemGroup></Project>'
    );

    const configDir = path.join(tempDir, '.config');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, 'dotnet-tools.json'),
      JSON.stringify({
        version: 1,
        tools: {
          'dotnet-ef': { version: '9.0.0', commands: ['dotnet-ef'] },
        },
      })
    );

    // Ignored bin and obj folders
    for (const ignoredName of ['bin', 'obj']) {
      const ignoredProjDir = path.join(appDir, ignoredName, 'Debug');
      await fs.mkdir(ignoredProjDir, { recursive: true });
      await fs.writeFile(
        path.join(ignoredProjDir, 'Generated.csproj'),
        '<Project Sdk="Microsoft.NET.Sdk"></Project>'
      );
    }

    const groups = await scanWorkspaceForScripts(
      [{ name: 'dotnet-root', fsPath: tempDir }],
      {
        maxDepth: 4,
        excludeFolders: DEFAULT_EXCLUDED_FOLDERS,
        defaultNodeRunner: 'npm',
        defaultPythonRunner: 'python',
        customScripts: [],
        customConfigFiles: [],
      }
    );

    expect(groups.map((g) => g.label)).toEqual([
      'Demo.sln',
      '.config/dotnet-tools.json',
      'src/App/App.csproj',
      'tests/App.Tests/App.Tests.csproj',
    ]);
    expect(groups[0].scripts.map((s) => s.name)).toContain('build');
    expect(groups[1].scripts.map((s) => s.executionCommand)).toEqual(['dotnet tool run dotnet-ef']);
    expect(groups[2].scripts.map((s) => s.name)).toContain('run');
    expect(groups[3].scripts.map((s) => s.name)[0]).toBe('test');
  });

  it('reuses terminals per working directory and registers extension subscriptions', async () => {
    const manager = new ScriptTerminalManager();
    const scriptA = {
      id: '1',
      name: 'build',
      detail: 'tsc',
      executionCommand: 'npm run build',
      cwd: '/workspace/app',
      sourceType: 'npm' as const,
      runner: 'npm',
    };

    const term1 = manager.runScript(scriptA);
    const term2 = manager.runScript(scriptA);
    expect(term1).toBe(term2);
    expect(mockTerminals).toHaveLength(1);
    expect(mockTerminals[0].sendText).toHaveBeenCalledWith('npm run build', true);

    if (closeTerminalCallback) {
      closeTerminalCallback(term1);
    }
    const term3 = manager.runScript(scriptA);
    expect(term3).not.toBe(term1);
    manager.dispose();

    await openConfigFileAtLine('/workspace/app/package.json', 4);

    const subscriptions: unknown[] = [];
    const mockContext = {
      subscriptions,
      extensionUri: { fsPath: '/test' },
    } as unknown as Parameters<typeof activate>[0];

    activate(mockContext);
    expect(subscriptions.length).toBeGreaterThanOrEqual(8);
  });

  it('passes serializable script data without circular references in ScriptCommandTreeItem', () => {
    const script = {
      id: '/godot/.vscode/tasks.json::Godot: Spiel starten',
      name: 'Godot: Spiel starten',
      detail: 'godot --path /godot',
      executionCommand: 'godot --path /godot',
      cwd: '/godot',
      configPath: '/godot/.vscode/tasks.json',
      lineNumber: 10,
      sourceType: 'vscode-tasks' as const,
      runner: 'task',
    };

    const item = new ScriptCommandTreeItem(script);
    expect(item.command?.arguments).toEqual([script]);
    expect(item.command?.arguments?.[0]).not.toBe(item);
    expect(() => JSON.stringify(item.command)).not.toThrow();
  });

  it('resolves scripts and config targets from instances, plain data, wrappers, IDs, and selection', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'script-panel-cmd-'));
    const vscodeDir = path.join(tempDir, '.vscode');
    await fs.mkdir(vscodeDir, { recursive: true });
    const tasksPath = path.join(vscodeDir, 'tasks.json');
    await fs.writeFile(
      tasksPath,
      JSON.stringify({
        version: '2.0.0',
        tasks: [
          {
            label: 'Godot: Spiel starten',
            type: 'shell',
            command: 'godot',
            args: ['--path', '${workspaceFolder}'],
          },
        ],
      })
    );

    const vscodeMod = await import('vscode');
    const warnSpy = vi.mocked(vscodeMod.window.showWarningMessage);
    const openDocSpy = vi.mocked(vscodeMod.workspace.openTextDocument);
    warnSpy.mockClear();
    openDocSpy.mockClear();

    (vscodeMod.workspace as { workspaceFolders?: unknown }).workspaceFolders = [
      { name: 'godot-game', uri: { fsPath: tempDir } },
    ];

    const subscriptions: unknown[] = [];
    const mockContext = {
      subscriptions,
      extensionUri: { fsPath: '/test' },
    } as unknown as Parameters<typeof activate>[0];

    activate(mockContext);

    const createTreeViewMock = vi.mocked(vscodeMod.window.createTreeView);
    const treeProvider = createTreeViewMock.mock.calls.at(-1)?.[1]
      .treeDataProvider as ProjectTreeDataProvider;
    const rootItems = await treeProvider.getChildren();
    const childItems = await treeProvider.getChildren(rootItems[0]);
    const treeItem = childItems[0] as ScriptCommandTreeItem;
    const script = treeItem.script;

    const runCmd = registeredCommands.get('vscode-script-panel.runScript');
    const openCmd = registeredCommands.get('vscode-script-panel.openConfigFile');
    expect(runCmd).toBeDefined();
    expect(openCmd).toBeDefined();

    // 1. ScriptCommandTreeItem instance
    runCmd?.(treeItem);
    // 2. Plain ScriptItemData
    runCmd?.(script);
    // 3. Cloned/serialized plain wrapper without prototype
    runCmd?.({ kind: 'script', script: { ...script } });
    // 4. String script ID (resolved via cached TreeDataProvider)
    runCmd?.(script.id);
    // 5. undefined with active TreeView selection
    mockTreeView.selection = [treeItem];
    runCmd?.(undefined);

    expect(mockTerminals).toHaveLength(1);
    expect(mockTerminals[0].sendText).toHaveBeenCalledTimes(5);
    expect(mockTerminals[0].sendText).toHaveBeenLastCalledWith(script.executionCommand, true);
    expect(warnSpy).not.toHaveBeenCalled();

    // Invalid arg with empty selection still shows German warning
    mockTreeView.selection = [];
    runCmd?.(undefined);
    runCmd?.({ foo: 'bar' });
    runCmd?.({ executionCommand: '   ', cwd: tempDir });
    expect(warnSpy).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenCalledWith(
      'Kein gültiger Skriptbefehl zum Ausführen ausgewählt.'
    );

    // Direct helper check for resolveScriptData
    expect(resolveScriptData('unknown-id', [], () => undefined)).toBeUndefined();

    // openConfigFile supports serialized wrapper and selection fallback
    const groupWrapper = { kind: 'group', group: { configPath: tasksPath } };
    expect(resolveConfigTarget({ kind: 'script', script: { ...script } })).toEqual({
      configPath: tasksPath,
      lineNumber: script.lineNumber ?? 1,
    });
    expect(resolveConfigTarget(groupWrapper)).toEqual({
      configPath: tasksPath,
      lineNumber: 1,
    });

    await openCmd?.({ kind: 'script', script: { ...script } });
    mockTreeView.selection = [treeItem];
    await openCmd?.(undefined);
    expect(openDocSpy).toHaveBeenCalledTimes(2);
  });
});

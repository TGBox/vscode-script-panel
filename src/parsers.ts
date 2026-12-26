import * as path from 'path';
import {
  CustomConfigFileRule,
  NodeRunner,
  PythonRunner,
  ScriptItemData,
} from './models';

/**
 * Strips a leading UTF-8 BOM, single-line (//) and multi-line (/* *\/) comments, and trailing commas from JSONC content.
 */
export function stripJsonComments(content: string): string {
  const clean = content.replace(/^\uFEFF/, '');
  let result = '';
  let inString = false;
  let stringChar = '';
  let i = 0;

  while (i < clean.length) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inString) {
      result += ch;
      if (ch === '\\' && i + 1 < clean.length) {
        result += clean[i + 1];
        i += 2;
        continue;
      }
      if (ch === stringChar) {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      stringChar = ch;
      result += ch;
      i++;
      continue;
    }

    // Single-line comment
    if (ch === '/' && next === '/') {
      while (i < clean.length && clean[i] !== '\n') {
        i++;
      }
      continue;
    }

    // Multi-line comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < clean.length && !(clean[i] === '*' && clean[i + 1] === '/')) {
        if (clean[i] === '\n') {
          result += '\n';
        }
        i++;
      }
      i += 2;
      continue;
    }

    result += ch;
    i++;
  }

  // Remove trailing commas before } or ]
  return result.replace(/,\s*([}\]])/g, '$1');
}

/**
 * Finds the 1-based line number of a key or pattern in text lines, optionally starting from a given line index.
 */
export function findLineNumber(
  lines: string[],
  matcher: (line: string) => boolean,
  startIndex = 0
): number {
  for (let i = startIndex; i < lines.length; i++) {
    if (matcher(lines[i])) {
      return i + 1;
    }
  }
  return 1;
}

/**
 * Escapes special regex characters in a literal string.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Wraps a shell argument in double quotes when it contains whitespace and is not already quoted.
 */
function quoteShellArg(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value;
  }
  return /\s/.test(value) ? `"${value}"` : value;
}

/**
 * Replaces common VS Code task path placeholders with concrete workspace values.
 */
function resolveTaskPlaceholders(value: string, cwd: string): string {
  return value
    .replace(/\$\{workspaceFolder\}/g, cwd)
    .replace(/\$\{workspaceFolderBasename\}/g, path.basename(cwd));
}

/**
 * Detects the appropriate Node.js package manager based on package.json fields, lockfiles, and fallback setting.
 */
export function detectNodeRunner(
  existingFiles: Set<string>,
  packageManagerField?: string,
  fallbackRunner: NodeRunner = 'npm'
): NodeRunner {
  if (typeof packageManagerField === 'string') {
    const normalized = packageManagerField.trim().toLowerCase();
    if (normalized.startsWith('pnpm')) return 'pnpm';
    if (normalized.startsWith('yarn')) return 'yarn';
    if (normalized.startsWith('bun')) return 'bun';
    if (normalized.startsWith('npm')) return 'npm';
  }

  if (existingFiles.has('pnpm-lock.yaml')) return 'pnpm';
  if (existingFiles.has('yarn.lock')) return 'yarn';
  if (existingFiles.has('bun.lockb') || existingFiles.has('bun.lock')) return 'bun';
  if (existingFiles.has('package-lock.json') || existingFiles.has('npm-shrinkwrap.json')) {
    return 'npm';
  }

  return fallbackRunner;
}

/**
 * Builds the shell command to run a Node.js script with the chosen runner.
 */
export function buildNodeExecutionCommand(runner: NodeRunner, scriptName: string): string {
  const needsQuotes = /\s/.test(scriptName);
  const safeName = needsQuotes ? `"${scriptName}"` : scriptName;
  return `${runner} run ${safeName}`;
}

/**
 * Parses scripts from a package.json file.
 */
export function parsePackageJson(
  content: string,
  configPath: string,
  cwd: string,
  existingFiles: Set<string>,
  fallbackRunner: NodeRunner = 'npm'
): { runner: NodeRunner; scripts: ScriptItemData[] } {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripJsonComments(content)) as Record<string, unknown>;
  } catch {
    return { runner: fallbackRunner, scripts: [] };
  }

  const packageManagerField =
    typeof parsed.packageManager === 'string' ? parsed.packageManager : undefined;
  const runner = detectNodeRunner(existingFiles, packageManagerField, fallbackRunner);

  const rawScripts = parsed.scripts;
  if (!rawScripts || typeof rawScripts !== 'object' || Array.isArray(rawScripts)) {
    return { runner, scripts: [] };
  }

  const lines = content.split(/\r?\n/);
  const scriptsSectionStart = lines.findIndex((line) => /"scripts"\s*:/.test(line));
  const searchStart = scriptsSectionStart >= 0 ? scriptsSectionStart : 0;

  const scripts: ScriptItemData[] = [];
  for (const [name, value] of Object.entries(rawScripts as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      continue;
    }

    const keyRegex = new RegExp(`"${escapeRegExp(name)}"\\s*:`);
    const lineNumber = findLineNumber(lines, (line) => keyRegex.test(line), searchStart);

    scripts.push({
      id: `${configPath}::${name}`,
      name,
      detail: value,
      executionCommand: buildNodeExecutionCommand(runner, name),
      cwd,
      configPath,
      lineNumber,
      sourceType: 'npm',
      runner,
    });
  }

  return { runner, scripts };
}

/**
 * Detects the appropriate Python runner based on lockfiles, pyproject.toml sections, and fallback setting.
 */
export function detectPythonRunner(
  content: string,
  existingFiles: Set<string>,
  fallbackRunner: PythonRunner = 'python'
): PythonRunner {
  if (existingFiles.has('poetry.lock') || /\[tool\.poetry(\.|\])/.test(content)) {
    return 'poetry';
  }
  if (existingFiles.has('pdm.lock') || /\[tool\.pdm(\.|\])/.test(content)) {
    return 'pdm';
  }
  if (existingFiles.has('uv.lock') || /\[tool\.uv(\.|\])/.test(content)) {
    return 'uv';
  }
  if (existingFiles.has('Pipfile.lock') || existingFiles.has('Pipfile')) {
    return 'pipenv';
  }
  if (/\[tool\.hatch(\.|\])/.test(content)) {
    return 'hatch';
  }
  return fallbackRunner;
}

/**
 * Extracts key-value pairs under specific TOML table headers, along with their 1-based line numbers.
 */
function extractTomlTableEntries(
  content: string,
  targetHeaders: Set<string>
): Array<{ header: string; key: string; value: string; lineNumber: number }> {
  const lines = content.split(/\r?\n/);
  let currentHeader = '';
  const entries: Array<{ header: string; key: string; value: string; lineNumber: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const headerMatch = trimmed.match(/^\[([^\]]+)\]/);
    if (headerMatch) {
      currentHeader = headerMatch[1].trim();
      continue;
    }

    if (!targetHeaders.has(currentHeader)) {
      continue;
    }

    const kvMatch = trimmed.match(/^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.+)$/);
    if (kvMatch) {
      const rawKey = kvMatch[1].replace(/^['"]|['"]$/g, '');
      let rawValue = kvMatch[2].trim();
      // Remove inline comment if not inside quotes
      if (rawValue.startsWith('"') || rawValue.startsWith("'")) {
        const quote = rawValue[0];
        const endQuoteIdx = rawValue.indexOf(quote, 1);
        if (endQuoteIdx > 0) {
          rawValue = rawValue.slice(1, endQuoteIdx);
        }
      } else if (rawValue.startsWith('{')) {
        // Inline table e.g. { cmd = "pytest", help = "Run tests" }
        const cmdMatch = rawValue.match(/(?:cmd|shell|call)\s*=\s*["']([^"']+)["']/);
        if (cmdMatch) {
          rawValue = cmdMatch[1];
        }
      }
      entries.push({
        header: currentHeader,
        key: rawKey,
        value: rawValue,
        lineNumber: i + 1,
      });
    }
  }

  return entries;
}

/**
 * Parses scripts and tasks from a pyproject.toml file.
 */
export function parsePyprojectToml(
  content: string,
  configPath: string,
  cwd: string,
  existingFiles: Set<string>,
  fallbackRunner: PythonRunner = 'python'
): { runner: string; scripts: ScriptItemData[] } {
  const detectedRunner = detectPythonRunner(content, existingFiles, fallbackRunner);
  const targetHeaders = new Set([
    'project.scripts',
    'tool.poetry.scripts',
    'tool.pdm.scripts',
    'tool.taskipy.tasks',
    'tool.poe.tasks',
    'tool.hatch.envs.default.scripts',
  ]);

  const entries = extractTomlTableEntries(content, targetHeaders);
  const scripts: ScriptItemData[] = [];

  for (const entry of entries) {
    let executionCommand: string;
    let runnerLabel: string = detectedRunner;

    if (entry.header === 'tool.pdm.scripts') {
      runnerLabel = 'pdm';
      executionCommand = `pdm run ${entry.key}`;
    } else if (entry.header === 'tool.poetry.scripts') {
      runnerLabel = 'poetry';
      executionCommand = `poetry run ${entry.key}`;
    } else if (entry.header === 'tool.taskipy.tasks') {
      const prefix =
        detectedRunner === 'poetry'
          ? 'poetry run task'
          : detectedRunner === 'pdm'
            ? 'pdm run task'
            : detectedRunner === 'uv'
              ? 'uv run task'
              : 'task';
      executionCommand = `${prefix} ${entry.key}`;
    } else if (entry.header === 'tool.poe.tasks') {
      const prefix =
        detectedRunner === 'poetry'
          ? 'poetry run poe'
          : detectedRunner === 'pdm'
            ? 'pdm run poe'
            : detectedRunner === 'uv'
              ? 'uv run poe'
              : 'poe';
      executionCommand = `${prefix} ${entry.key}`;
    } else if (entry.header === 'tool.hatch.envs.default.scripts') {
      runnerLabel = 'hatch';
      executionCommand = `hatch run ${entry.key}`;
    } else {
      // [project.scripts]
      if (detectedRunner === 'uv') {
        executionCommand = `uv run ${entry.key}`;
      } else if (detectedRunner === 'poetry') {
        executionCommand = `poetry run ${entry.key}`;
      } else if (detectedRunner === 'pdm') {
        executionCommand = `pdm run ${entry.key}`;
      } else if (detectedRunner === 'pipenv') {
        executionCommand = `pipenv run ${entry.key}`;
      } else if (detectedRunner === 'hatch') {
        executionCommand = `hatch run ${entry.key}`;
      } else {
        executionCommand = entry.key;
      }
    }

    scripts.push({
      id: `${configPath}::${entry.header}::${entry.key}`,
      name: entry.key,
      detail: entry.value,
      executionCommand,
      cwd,
      configPath,
      lineNumber: entry.lineNumber,
      sourceType: 'python',
      runner: runnerLabel,
    });
  }

  return { runner: detectedRunner, scripts };
}

/**
 * Parses scripts from a Pipfile ([scripts] section).
 */
export function parsePipfile(
  content: string,
  configPath: string,
  cwd: string
): ScriptItemData[] {
  const entries = extractTomlTableEntries(content, new Set(['scripts']));
  return entries.map((entry) => ({
    id: `${configPath}::${entry.key}`,
    name: entry.key,
    detail: entry.value,
    executionCommand: `pipenv run ${entry.key}`,
    cwd,
    configPath,
    lineNumber: entry.lineNumber,
    sourceType: 'python',
    runner: 'pipenv',
  }));
}

/**
 * Parses targets from a Makefile.
 */
export function parseMakefile(
  content: string,
  configPath: string,
  cwd: string
): ScriptItemData[] {
  const lines = content.split(/\r?\n/);
  const scripts: ScriptItemData[] = [];
  const labelCounts = new Map<string, number>();
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith('\t') || line.trim().startsWith('#')) {
      continue;
    }

    // Match target definitions: target1 target2: prerequisites (excluding :=, ::=, +=, ?=)
    const match = line.match(/^([A-Za-z0-9_./-]+(?:\s+[A-Za-z0-9_./-]+)*)\s*:([^=]|$)/);
    if (!match) {
      continue;
    }

    const targetNames = match[1].trim().split(/\s+/);
    const restOfLine = line.slice(line.indexOf(':') + 1).trim();

    for (const target of targetNames) {
      if (target.startsWith('.') || target.includes('%') || seen.has(target)) {
        continue;
      }
      seen.add(target);

      // Look ahead for the first recipe line or comment
      let detail = restOfLine ? `Abhängigkeiten: ${restOfLine}` : 'Make-Target';
      if (i + 1 < lines.length && lines[i + 1].startsWith('\t')) {
        detail = lines[i + 1].trim().replace(/^@/, '');
      }

      scripts.push({
        id: `${configPath}::${target}`,
        name: target,
        detail,
        executionCommand: `make ${target}`,
        cwd,
        configPath,
        lineNumber: i + 1,
        sourceType: 'makefile',
        runner: 'make',
      });
    }
  }

  return scripts;
}

/**
 * Parses recipes from a Justfile.
 */
export function parseJustfile(
  content: string,
  configPath: string,
  cwd: string
): ScriptItemData[] {
  const lines = content.split(/\r?\n/);
  const scripts: ScriptItemData[] = [];
  const labelCounts = new Map<string, number>();
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || /^\s/.test(line) || line.trim().startsWith('#') || line.trim().startsWith('[')) {
      continue;
    }

    // Ignore variable assignments (name := value) and settings/aliases (set ..., alias ..., import ..., mod ...)
    if (/^[A-Za-z0-9_-]+\s*:=/.test(line) || /^(set|alias|import|mod|export)\s+/.test(line)) {
      continue;
    }

    const match = line.match(/^@?([A-Za-z_][A-Za-z0-9_-]*)(?:\s+[^:]*)?\s*:([^=]|$)/);
    if (!match) {
      continue;
    }

    const recipeName = match[1];
    if (seen.has(recipeName)) {
      continue;
    }
    seen.add(recipeName);

    let detail = 'Just-Rezept';
    if (i > 0 && lines[i - 1].trim().startsWith('#')) {
      detail = lines[i - 1].trim().replace(/^#+\s*/, '');
    } else if (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
      detail = lines[i + 1].trim().replace(/^@/, '');
    }

    scripts.push({
      id: `${configPath}::${recipeName}`,
      name: recipeName,
      detail,
      executionCommand: `just ${recipeName}`,
      cwd,
      configPath,
      lineNumber: i + 1,
      sourceType: 'justfile',
      runner: 'just',
    });
  }

  return scripts;
}

/**
 * Parses Cargo.toml for standard Rust lifecycle commands and custom metadata scripts.
 */
export function parseCargoToml(
  content: string,
  configPath: string,
  cwd: string
): ScriptItemData[] {
  const lines = content.split(/\r?\n/);
  const hasPackageOrWorkspace = lines.some((line) =>
    /^\s*\[(package|workspace)\]/.test(line)
  );
  if (!hasPackageOrWorkspace) {
    return [];
  }

  const packageLine = findLineNumber(lines, (line) => /^\s*\[(package|workspace)\]/.test(line));
  const standardCommands: Array<{ name: string; args: string; detail: string }> = [
    { name: 'build', args: 'build', detail: 'Projekt kompilieren (cargo build)' },
    { name: 'run', args: 'run', detail: 'Projekt kompilieren und ausführen (cargo run)' },
    { name: 'test', args: 'test', detail: 'Tests ausführen (cargo test)' },
    { name: 'check', args: 'check', detail: 'Auf Kompilierfehler prüfen (cargo check)' },
    { name: 'clippy', args: 'clippy', detail: 'Linter-Analyse ausführen (cargo clippy)' },
    { name: 'clean', args: 'clean', detail: 'Build-Artefakte bereinigen (cargo clean)' },
  ];

  const scripts: ScriptItemData[] = standardCommands.map((cmd) => ({
    id: `${configPath}::std::${cmd.name}`,
    name: cmd.name,
    detail: cmd.detail,
    executionCommand: `cargo ${cmd.args}`,
    cwd,
    configPath,
    lineNumber: packageLine,
    sourceType: 'cargo',
    runner: 'cargo',
  }));

  // Also parse [package.metadata.scripts] or [workspace.metadata.scripts] if defined
  const customEntries = extractTomlTableEntries(
    content,
    new Set(['package.metadata.scripts', 'workspace.metadata.scripts'])
  );

  for (const entry of customEntries) {
    scripts.push({
      id: `${configPath}::custom::${entry.key}`,
      name: entry.key,
      detail: entry.value,
      executionCommand: entry.value,
      cwd,
      configPath,
      lineNumber: entry.lineNumber,
      sourceType: 'cargo',
      runner: 'cargo',
    });
  }

  return scripts;
}

/**
 * Parses build.gradle / build.gradle.kts for standard Gradle lifecycle tasks and explicit task declarations.
 */
export function parseGradleFile(
  content: string,
  configPath: string,
  cwd: string,
  existingFiles: Set<string>,
  isWindows = process.platform === 'win32'
): ScriptItemData[] {
  const hasWrapper =
    existingFiles.has('gradlew') || existingFiles.has('gradlew.bat');
  const runnerCmd = hasWrapper ? (isWindows ? '.\\gradlew.bat' : './gradlew') : 'gradle';
  const runnerLabel = hasWrapper ? 'gradlew' : 'gradle';

  const standardTasks: Array<{ name: string; detail: string }> = [
    { name: 'build', detail: 'Projekt bauen und testen' },
    { name: 'run', detail: 'Anwendung starten' },
    { name: 'test', detail: 'Unit-Tests ausführen' },
    { name: 'check', detail: 'Alle Prüfungen ausführen' },
    { name: 'clean', detail: 'Build-Verzeichnis bereinigen' },
  ];

  const scripts: ScriptItemData[] = standardTasks.map((task) => ({
    id: `${configPath}::std::${task.name}`,
    name: task.name,
    detail: task.detail,
    executionCommand: `${runnerCmd} ${task.name}`,
    cwd,
    configPath,
    lineNumber: 1,
    sourceType: 'gradle',
    runner: runnerLabel,
  }));

  const seen = new Set(standardTasks.map((t) => t.name));
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('//') || line.startsWith('/*')) {
      continue;
    }

    // Match Groovy/Kotlin task definitions:
    // task myTask / task('myTask') / tasks.register('myTask') / tasks.register<Type>("myTask") / tasks.create("myTask")
    const match =
      line.match(/^task\s+([A-Za-z0-9_-]+)\s*(\(|\{|$)/) ||
      line.match(/^task\s*\(\s*['"]([A-Za-z0-9_-]+)['"]/) ||
      line.match(/tasks\.(?:register|create)(?:<[^>]+>)?\s*\(\s*['"]([A-Za-z0-9_-]+)['"]/);

    if (match) {
      const taskName = match[1];
      if (!seen.has(taskName)) {
        seen.add(taskName);
        scripts.push({
          id: `${configPath}::custom::${taskName}`,
          name: taskName,
          detail: 'Benutzerdefinierter Gradle-Task',
          executionCommand: `${runnerCmd} ${taskName}`,
          cwd,
          configPath,
          lineNumber: i + 1,
          sourceType: 'gradle',
          runner: runnerLabel,
        });
      }
    }
  }

  return scripts;
}

/**
 * Parses pom.xml for standard Maven lifecycle phases.
 */
export function parsePomXml(
  content: string,
  configPath: string,
  cwd: string,
  existingFiles: Set<string>,
  isWindows = process.platform === 'win32'
): ScriptItemData[] {
  if (!content.includes('<project')) {
    return [];
  }

  const hasWrapper = existingFiles.has('mvnw') || existingFiles.has('mvnw.bat');
  const runnerCmd = hasWrapper ? (isWindows ? '.\\mvnw.bat' : './mvnw') : 'mvn';
  const runnerLabel = hasWrapper ? 'mvnw' : 'mvn';

  const lines = content.split(/\r?\n/);
  const projectLine = findLineNumber(lines, (line) => line.includes('<project'));

  const phases: Array<{ name: string; detail: string }> = [
    { name: 'compile', detail: 'Quellcode kompilieren (mvn compile)' },
    { name: 'test', detail: 'Unit-Tests ausführen (mvn test)' },
    { name: 'package', detail: 'Paket erstellen (mvn package)' },
    { name: 'install', detail: 'Artefakt lokal installieren (mvn install)' },
    { name: 'clean', detail: 'Build-Artefakte löschen (mvn clean)' },
  ];

  return phases.map((phase) => ({
    id: `${configPath}::std::${phase.name}`,
    name: phase.name,
    detail: phase.detail,
    executionCommand: `${runnerCmd} ${phase.name}`,
    cwd,
    configPath,
    lineNumber: projectLine,
    sourceType: 'maven',
    runner: runnerLabel,
  }));
}

/**
 * Parses .vscode/tasks.json for defined workspace tasks.
 */
export function parseVsCodeTasksJson(
  content: string,
  configPath: string,
  cwd: string
): ScriptItemData[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripJsonComments(content)) as Record<string, unknown>;
  } catch {
    return [];
  }

  if (!Array.isArray(parsed.tasks)) {
    return [];
  }

  const lines = content.split(/\r?\n/);
  const scripts: ScriptItemData[] = [];
  const labelCounts = new Map<string, number>();

  for (const rawTask of parsed.tasks) {
    if (!rawTask || typeof rawTask !== 'object') {
      continue;
    }
    const task = rawTask as Record<string, unknown>;
    const type = typeof task.type === 'string' ? task.type : 'shell';
    const command = typeof task.command === 'string' ? task.command : undefined;
    const script = typeof task.script === 'string' ? task.script : undefined;
    const label =
      typeof task.label === 'string'
        ? task.label
        : script
          ? `${type}: ${script}`
          : command ?? '';

    if (!label) {
      continue;
    }

    let executionCommand = '';
    if (type === 'npm' && script) {
      executionCommand = `npm run ${script}`;
    } else if (command) {
      const resolvedCommand = resolveTaskPlaceholders(command, cwd);
      const args = Array.isArray(task.args)
        ? task.args
            .map((arg): string | undefined => {
              if (typeof arg === 'string') {
                return arg;
              }
              if (
                arg &&
                typeof arg === 'object' &&
                typeof (arg as { value?: unknown }).value === 'string'
              ) {
                return (arg as { value: string }).value;
              }
              return undefined;
            })
            .filter((a): a is string => a !== undefined)
            .map((a) => quoteShellArg(resolveTaskPlaceholders(a, cwd)))
            .join(' ')
        : '';
      executionCommand = args ? `${resolvedCommand} ${args}` : resolvedCommand;
    } else if (script) {
      executionCommand = resolveTaskPlaceholders(script, cwd);
    } else {
      continue;
    }

    const searchTarget =
      typeof task.label === 'string'
        ? `"${escapeRegExp(task.label)}"`
        : script
          ? `"${escapeRegExp(script)}"`
          : `"${escapeRegExp(executionCommand)}"`;
    const targetRegex = new RegExp(searchTarget);
    const lineNumber = findLineNumber(lines, (line) => targetRegex.test(line));

    const count = (labelCounts.get(label) ?? 0) + 1;
    labelCounts.set(label, count);
    const id = count === 1 ? `${configPath}::${label}` : `${configPath}::${label}::${count}`;

    scripts.push({
      id,
      name: label,
      detail: executionCommand,
      executionCommand,
      cwd,
      configPath,
      lineNumber,
      sourceType: 'vscode-tasks',
      runner: 'task',
    });
  }

  return scripts;
}

/**
 * Parses a custom JSON configuration file based on a user-defined rule in VS Code settings.
 */
export function parseCustomJsonConfigFile(
  content: string,
  configPath: string,
  cwd: string,
  rule: CustomConfigFileRule
): ScriptItemData[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripJsonComments(content)) as Record<string, unknown>;
  } catch {
    return [];
  }

  const keyPath = (rule.jsonScriptsKey ?? 'scripts').split('.');
  let current: unknown = parsed;
  for (const segment of keyPath) {
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      current = undefined;
      break;
    }
  }

  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    return [];
  }

  const lines = content.split(/\r?\n/);
  const scripts: ScriptItemData[] = [];
  const labelCounts = new Map<string, number>();
  const runnerPrefix = rule.runnerCommand.trim();

  for (const [name, value] of Object.entries(current as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      continue;
    }
    const keyRegex = new RegExp(`"${escapeRegExp(name)}"\\s*:`);
    const lineNumber = findLineNumber(lines, (line) => keyRegex.test(line));

    scripts.push({
      id: `${configPath}::${name}`,
      name,
      detail: value,
      executionCommand: runnerPrefix ? `${runnerPrefix} ${name}` : value,
      cwd,
      configPath,
      lineNumber,
      sourceType: 'custom',
      runner: runnerPrefix || 'custom',
    });
  }

  return scripts;
}

/**
 * Parses a .NET solution file (.sln or .slnx) for standard dotnet CLI commands.
 */
export function parseDotnetSolution(
  content: string,
  configPath: string,
  cwd: string
): ScriptItemData[] {
  const normalized = content.replace(/^\uFEFF/, '');
  const isSlnx = configPath.toLowerCase().endsWith('.slnx');
  const isValid = isSlnx
    ? /<Solution\b/i.test(normalized)
    : normalized.includes('Microsoft Visual Studio Solution File') ||
      /^\s*Project\s*\(/m.test(normalized);

  if (!isValid) {
    return [];
  }

  const lines = normalized.split(/\r?\n/);
  const headerLine = isSlnx
    ? findLineNumber(lines, (line) => /<Solution\b/i.test(line))
    : findLineNumber(
        lines,
        (line) =>
          line.includes('Microsoft Visual Studio Solution File') ||
          /^\s*Project\s*\(/.test(line)
      );

  const safeFile = quoteShellArg(path.basename(configPath));
  const commands: Array<{ name: string; subcommand: string; detail: string }> = [
    { name: 'build', subcommand: 'build', detail: 'Solution kompilieren (dotnet build)' },
    { name: 'test', subcommand: 'test', detail: 'Tests ausführen (dotnet test)' },
    {
      name: 'restore',
      subcommand: 'restore',
      detail: 'NuGet-Pakete wiederherstellen (dotnet restore)',
    },
    { name: 'clean', subcommand: 'clean', detail: 'Build-Artefakte bereinigen (dotnet clean)' },
    {
      name: 'publish',
      subcommand: 'publish',
      detail: 'Solution veröffentlichen (dotnet publish)',
    },
  ];

  return commands.map((cmd) => ({
    id: `${configPath}::std::${cmd.name}`,
    name: cmd.name,
    detail: cmd.detail,
    executionCommand: `dotnet ${cmd.subcommand} ${safeFile}`,
    cwd,
    configPath,
    lineNumber: headerLine,
    sourceType: 'dotnet',
    runner: 'dotnet',
  }));
}

/**
 * Parses a .NET project file (.csproj, .fsproj, .vbproj) for standard dotnet CLI commands and custom MSBuild targets.
 */
export function parseDotnetProject(
  content: string,
  configPath: string,
  cwd: string
): ScriptItemData[] {
  const normalized = content.replace(/^\uFEFF/, '');
  if (!/<Project\b/i.test(normalized)) {
    return [];
  }

  const lines = normalized.split(/\r?\n/);
  const projectLine = findLineNumber(lines, (line) => /<Project\b/i.test(line));
  const safeFile = quoteShellArg(path.basename(configPath));
  const withoutComments = normalized.replace(/<!--[\s\S]*?-->/g, '');

  const isTestProject =
    /<IsTestProject(?:\s+[^>]*)?>\s*true\s*<\/IsTestProject>/i.test(withoutComments) ||
    /<Project\b[^>]*\bSdk\s*=\s*["'][^"']*MSTest\.Sdk[^"']*["']/i.test(withoutComments) ||
    /<PackageReference\b[^>]*\bInclude\s*=\s*["'](?:Microsoft\.NET\.Test\.Sdk|xunit(?:\.v3)?|NUnit|MSTest(?:\.TestFramework)?|TUnit)["']/i.test(
      withoutComments
    );

  const isExecutable =
    /<OutputType(?:\s+[^>]*)?>\s*(?:Exe|WinExe)\s*<\/OutputType>/i.test(withoutComments) ||
    /<Project\b[^>]*\bSdk\s*=\s*["'][^"']*Microsoft\.NET\.Sdk\.(?:Web|Worker|BlazorWebAssembly)[^"']*["']/i.test(
      withoutComments
    );

  const standardCommands: Array<{ name: string; command: string; detail: string }> = [];

  if (isTestProject) {
    standardCommands.push({
      name: 'test',
      command: `dotnet test ${safeFile}`,
      detail: 'Tests ausführen (dotnet test)',
    });
    if (isExecutable) {
      standardCommands.push({
        name: 'run',
        command: `dotnet run --project ${safeFile}`,
        detail: 'Anwendung starten (dotnet run)',
      });
    }
    standardCommands.push(
      {
        name: 'watch',
        command: `dotnet watch test --project ${safeFile}`,
        detail: 'Tests im Watch-Modus ausführen (dotnet watch test)',
      },
      {
        name: 'build',
        command: `dotnet build ${safeFile}`,
        detail: 'Projekt kompilieren (dotnet build)',
      },
      {
        name: 'restore',
        command: `dotnet restore ${safeFile}`,
        detail: 'NuGet-Pakete wiederherstellen (dotnet restore)',
      },
      {
        name: 'clean',
        command: `dotnet clean ${safeFile}`,
        detail: 'Build-Artefakte bereinigen (dotnet clean)',
      }
    );
  } else if (isExecutable) {
    standardCommands.push(
      {
        name: 'run',
        command: `dotnet run --project ${safeFile}`,
        detail: 'Anwendung starten (dotnet run)',
      },
      {
        name: 'watch',
        command: `dotnet watch run --project ${safeFile}`,
        detail: 'Anwendung im Watch-Modus starten (dotnet watch run)',
      },
      {
        name: 'build',
        command: `dotnet build ${safeFile}`,
        detail: 'Projekt kompilieren (dotnet build)',
      },
      {
        name: 'publish',
        command: `dotnet publish ${safeFile}`,
        detail: 'Anwendung veröffentlichen (dotnet publish)',
      },
      {
        name: 'restore',
        command: `dotnet restore ${safeFile}`,
        detail: 'NuGet-Pakete wiederherstellen (dotnet restore)',
      },
      {
        name: 'clean',
        command: `dotnet clean ${safeFile}`,
        detail: 'Build-Artefakte bereinigen (dotnet clean)',
      }
    );
  } else {
    standardCommands.push(
      {
        name: 'build',
        command: `dotnet build ${safeFile}`,
        detail: 'Projekt kompilieren (dotnet build)',
      },
      {
        name: 'pack',
        command: `dotnet pack ${safeFile}`,
        detail: 'NuGet-Paket erstellen (dotnet pack)',
      },
      {
        name: 'restore',
        command: `dotnet restore ${safeFile}`,
        detail: 'NuGet-Pakete wiederherstellen (dotnet restore)',
      },
      {
        name: 'clean',
        command: `dotnet clean ${safeFile}`,
        detail: 'Build-Artefakte bereinigen (dotnet clean)',
      }
    );
  }

  const scripts: ScriptItemData[] = standardCommands.map((cmd) => ({
    id: `${configPath}::std::${cmd.name}`,
    name: cmd.name,
    detail: cmd.detail,
    executionCommand: cmd.command,
    cwd,
    configPath,
    lineNumber: projectLine,
    sourceType: 'dotnet',
    runner: 'dotnet',
  }));

  const seenLower = new Set(standardCommands.map((cmd) => cmd.name.toLowerCase()));
  let inComment = false;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    if (inComment) {
      const endIdx = line.indexOf('-->');
      if (endIdx === -1) {
        continue;
      }
      line = line.slice(endIdx + 3);
      inComment = false;
    }

    line = line.replace(/<!--[\s\S]*?-->/g, '');
    const openIdx = line.indexOf('<!--');
    if (openIdx !== -1) {
      line = line.slice(0, openIdx);
      inComment = true;
    }

    const targetMatch = line.match(/<Target\b[^>]*\bName\s*=\s*["']([^"']+)["']/i);
    if (!targetMatch) {
      continue;
    }

    const targetName = targetMatch[1].trim();
    if (!targetName || targetName.startsWith('_') || seenLower.has(targetName.toLowerCase())) {
      continue;
    }
    seenLower.add(targetName.toLowerCase());

    scripts.push({
      id: `${configPath}::target::${targetName}`,
      name: targetName,
      detail: `MSBuild-Target (dotnet build -t:${targetName})`,
      executionCommand: `dotnet build ${safeFile} -t:${quoteShellArg(targetName)}`,
      cwd,
      configPath,
      lineNumber: i + 1,
      sourceType: 'dotnet',
      runner: 'dotnet',
    });
  }

  return scripts;
}

/**
 * Parses a .config/dotnet-tools.json manifest for local .NET tool commands.
 */
export function parseDotnetToolsJson(
  content: string,
  configPath: string,
  cwd: string
): ScriptItemData[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripJsonComments(content)) as Record<string, unknown>;
  } catch {
    return [];
  }

  const rawTools = parsed.tools;
  if (!rawTools || typeof rawTools !== 'object' || Array.isArray(rawTools)) {
    return [];
  }

  const lines = content.split(/\r?\n/);
  const scripts: ScriptItemData[] = [];
  const labelCounts = new Map<string, number>();
  const seenCommands = new Set<string>();

  for (const [packageId, toolData] of Object.entries(rawTools as Record<string, unknown>)) {
    if (!toolData || typeof toolData !== 'object' || Array.isArray(toolData)) {
      continue;
    }

    const toolObj = toolData as Record<string, unknown>;
    if (!Array.isArray(toolObj.commands)) {
      continue;
    }

    const version = typeof toolObj.version === 'string' ? toolObj.version : undefined;
    const pkgRegex = new RegExp(`"${escapeRegExp(packageId)}"\\s*:`);
    const pkgLineIdx = lines.findIndex((line) => pkgRegex.test(line));
    const commandsKeyIdx =
      pkgLineIdx >= 0
        ? lines.findIndex(
            (line, idx) => idx >= pkgLineIdx && /"commands"\s*:/.test(line)
          )
        : -1;
    const searchStart = commandsKeyIdx >= 0 ? commandsKeyIdx : Math.max(0, pkgLineIdx);

    for (const rawCommand of toolObj.commands) {
      if (typeof rawCommand !== 'string') {
        continue;
      }

      const cmd = rawCommand.trim();
      if (!cmd || seenCommands.has(cmd)) {
        continue;
      }
      seenCommands.add(cmd);

      const cmdRegex = new RegExp(`"${escapeRegExp(cmd)}"`);
      const cmdLineIdx = lines.findIndex(
        (line, idx) => idx >= searchStart && cmdRegex.test(line)
      );
      const lineNumber =
        cmdLineIdx >= 0
          ? cmdLineIdx + 1
          : pkgLineIdx >= 0
            ? pkgLineIdx + 1
            : 1;

      scripts.push({
        id: `${configPath}::${cmd}`,
        name: cmd,
        detail: version
          ? `Lokales .NET-Tool (${packageId} ${version})`
          : `Lokales .NET-Tool (${packageId})`,
        executionCommand: `dotnet tool run ${quoteShellArg(cmd)}`,
        cwd,
        configPath,
        lineNumber,
        sourceType: 'dotnet',
        runner: 'dotnet tool',
      });
    }
  }

  return scripts;
}


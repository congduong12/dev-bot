import { realpathSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

import { SOURCE_EXTENSIONS } from './git.js';
import {
  classifyUsage,
  exportedAlias,
  findModuleSpecifiers,
  findNameMatches,
  findNameNode,
  groupIdentifiers,
  isAssetSpecifier,
  isReexport,
  lineAt,
  listUncoveredChanges,
  mentionsName,
  outlineModule,
  type ExportedFunction,
  type ExportTarget,
  type FunctionName,
  type ModuleOutline,
  type TextSource,
} from './symbols.js';
import type {
  Analysis,
  AnalysisInput,
  Change,
  Reference,
  Snapshot,
  Status,
  Unverified,
} from './types.js';

/** Read-only view of a snapshot that cannot reach files outside it, except TypeScript's libs. */
interface SnapshotFiles {
  root: string;
  sha: string;
  paths: ReadonlySet<string>;
  fileExists(file: string): boolean;
  readFile(file: string): string | undefined;
  directoryExists(directory: string): boolean;
  getDirectories(directory: string): string[];
  readDirectory(
    directory: string,
    extensions?: readonly string[],
    excludes?: readonly string[],
    includes?: readonly string[],
    depth?: number,
  ): string[];
}

interface Project {
  files: SnapshotFiles;
  service: ts.LanguageService;
  program: ts.Program;
  /** Filled on the first search, because each changed function searches the same files. */
  identifiers: Map<ts.SourceFile, Map<string, ts.Identifier[]>>;
  warnings: string[];
}

type ProjectLoad = { usable: true; project: Project } | { usable: false; reason: string };

interface FunctionChange {
  file: string;
  sha: string;
  change: Change['change'];
  target: ExportTarget;
  /** Other public names of a modified function, which is reported only once. */
  aliases: string[];
  /** Offsets of export list entries whose uses do not belong to this change. */
  excludedPositions: number[];
  /** The file that `target.position` refers to, when `export *` provides the function. */
  declarationFile?: string;
}

interface FileComparison {
  compared: boolean;
  changes: FunctionChange[];
  warnings: string[];
}

interface StarExport {
  specifier: ts.Expression;
  symbols: ts.Symbol[];
  /** Whether the entry is `export * as name from`, which puts the exports behind that name. */
  isNamespace: boolean;
}

interface Usages {
  references: Reference[];
  /** Names under which other modules re-export the function. */
  exportedAliases: string[];
}

interface AnalysisContext {
  tsconfig: string;
  changedFiles: ReadonlySet<string>;
  beforeProject: Project | undefined;
  afterProject: Project;
  outsideSources: TextSource[];
  /** Files on ignored paths outside the project. Their names are checked, but not located. */
  ignoredSources: TextSource[];
  ignoredMentions: Set<string>;
  warnings: Set<string>;
}

const TYPESCRIPT_FILE = /\.[cm]?tsx?$/;
/** Usually generated or vendored code, which is skipped unless the project includes it. */
const IGNORED_PATH =
  /(^|\/)(node_modules|vendor|dist|coverage|generated|__generated__|\.next|\.nuxt|\.output)\/|^(build|out)\/|\.(generated|gen|min)\.[^/]+$/;
const MAX_UNVERIFIED_PER_CHANGE = 50;
const MAX_LISTED_ITEMS = 10;

const COMPILER_OVERRIDES: ts.CompilerOptions = { noEmit: true, ignoreDeprecations: '6.0' };
const MISSING_GLOBAL_TYPE = 2318;
const MISSING_TYPE_DEFINITION = 2688;

/** Finds exported functions that changed between two snapshots and where they are used. */
export function analyze(input: AnalysisInput): Analysis {
  const typescriptFiles = input.changedFiles.filter((file) => TYPESCRIPT_FILE.test(file));
  if (typescriptFiles.length === 0) return emptyAnalysis('not_applicable');

  const before = openSnapshot(input.before);
  const after = openSnapshot(input.after);
  const afterLoad = loadProject(after, input.tsconfig, typescriptFiles);
  if (!afterLoad.usable && !isProjectDeleted(before, after, input.tsconfig)) {
    return emptyAnalysis('failed', [afterLoad.reason]);
  }

  const afterProject = afterLoad.usable
    ? afterLoad.project
    : { ...createProject(after, [], COMPILER_OVERRIDES), warnings: [afterLoad.reason] };
  const ignoredFiles = findIgnoredFiles(typescriptFiles, before, afterProject, input.tsconfig);
  const sourceFiles = typescriptFiles.filter((file) => !ignoredFiles.includes(file));
  const comparisons = sourceFiles.map((file) => compareFile(file, before, after));
  const functionChanges = comparisons
    .flatMap((comparison) => comparison.changes)
    .map((change) => followStarExport(change, afterProject));
  const warnings = new Set([
    ...afterProject.warnings,
    ...comparisons.flatMap((comparison) => comparison.warnings),
  ]);
  if (ignoredFiles.length > 0) {
    warnings.add(
      `Changed files on generated or vendored paths outside ${input.tsconfig} were not compared: ${summarizeList(ignoredFiles)}.`,
    );
  }

  const outsideSources = functionChanges.length > 0 ? readSourcesOutsideProject(afterProject) : [];
  const hasDeletions = functionChanges.some(({ change }) => change === 'deleted');
  const context: AnalysisContext = {
    tsconfig: input.tsconfig,
    changedFiles: new Set(input.changedFiles),
    beforeProject: hasDeletions
      ? loadBaseProject(before, input.tsconfig, sourceFiles, warnings)
      : undefined,
    afterProject,
    outsideSources: outsideSources.filter(({ file }) => !IGNORED_PATH.test(file)),
    ignoredSources: outsideSources.filter(({ file }) => IGNORED_PATH.test(file)),
    ignoredMentions: new Set(),
    warnings,
  };
  const changes = functionChanges.map((change) => describeChange(change, context));
  if (context.ignoredMentions.size > 0) {
    warnings.add(
      `Files on generated or vendored paths outside ${input.tsconfig} mention changed exports but were not searched: ${summarizeList([...context.ignoredMentions].sort())}.`,
    );
  }

  const isPartial = warnings.size > 0 || changes.some((change) => change.unverified.length > 0);
  return {
    status: isPartial ? 'partial' : 'complete',
    filesAnalyzed: repositorySourceFiles(afterProject).length,
    changedFilesCompared: comparisons.filter((comparison) => comparison.compared).length,
    changes,
    warnings: [...warnings],
  };
}

/** A change can delete a whole project, and its old version still shows which exports are gone. */
function isProjectDeleted(before: SnapshotFiles, after: SnapshotFiles, tsconfig: string): boolean {
  const previousFiles = (parseConfig(before, toAbsolute(before, tsconfig))?.fileNames ?? []).filter(
    (file) => before.fileExists(file),
  );
  return (
    previousFiles.length > 0 &&
    previousFiles.every((file) => !after.fileExists(toAbsolute(after, toRelative(before, file))))
  );
}

function emptyAnalysis(status: Status, warnings: string[] = []): Analysis {
  return { status, filesAnalyzed: 0, changedFilesCompared: 0, changes: [], warnings };
}

/** Lists changed files on ignored paths that neither version of the project includes. */
function findIgnoredFiles(
  changedFiles: string[],
  before: SnapshotFiles,
  { files: after, program }: Project,
  tsconfig: string,
): string[] {
  const candidates = changedFiles.filter(
    (file) => IGNORED_PATH.test(file) && !program.getSourceFile(toAbsolute(after, file)),
  );
  if (candidates.length === 0) return [];

  // A deleted file can only belong to the old version of the project.
  const previousFiles = new Set(parseConfig(before, toAbsolute(before, tsconfig))?.fileNames);
  return candidates.filter((file) => !previousFiles.has(toAbsolute(before, file)));
}

// ---------------------------------------------------------------------------
// Comparing changed files
// ---------------------------------------------------------------------------

function compareFile(file: string, before: SnapshotFiles, after: SnapshotFiles): FileComparison {
  const beforeText = readTrackedFile(before, file);
  const afterText = readTrackedFile(after, file);
  if (beforeText === undefined && afterText === undefined) {
    return skippedComparison(`${file} could not be read from either snapshot.`);
  }

  const beforeOutline = outlineModule(file, beforeText ?? '');
  const afterOutline = outlineModule(file, afterText ?? '');
  if (beforeOutline.hasSyntaxErrors || afterOutline.hasSyntaxErrors) {
    return skippedComparison(`${file} has syntax errors and was not compared.`);
  }

  const changes: FunctionChange[] = [];
  const modified = new Map<number, FunctionChange>();
  const addModified = (target: ExportTarget): void => {
    const sameFunction = modified.get(target.position);
    if (sameFunction) {
      sameFunction.aliases.push(target.name);
      return;
    }
    const change: FunctionChange = {
      file,
      sha: after.sha,
      change: 'modified',
      target,
      aliases: [],
      excludedPositions: [],
    };
    modified.set(target.position, change);
    changes.push(change);
  };

  for (const [name, target] of afterOutline.functions) {
    const previous = beforeOutline.functions.get(name);
    if (!previous && !beforeOutline.otherExports.has(name)) {
      changes.push({
        file,
        sha: after.sha,
        change: 'added',
        ...selectName(target, afterOutline, beforeOutline),
      });
    } else if (previous?.fingerprint !== target.fingerprint) {
      addModified(target);
    }
  }
  for (const [name, target] of beforeOutline.functions) {
    if (afterOutline.functions.has(name)) continue;
    // The name can still be exported in another form, such as `memoize(...)`.
    const replacement = afterOutline.otherExports.get(name);
    if (replacement) {
      addModified(replacement);
    } else {
      changes.push({
        file,
        sha: before.sha,
        change: 'deleted',
        ...selectName(target, beforeOutline, afterOutline),
      });
    }
  }

  const warnings = listUncoveredChanges(beforeOutline, afterOutline).map(
    (description) => `${file}: changes to ${description} are not traced.`,
  );
  return { compared: true, changes, warnings };
}

function readTrackedFile(files: SnapshotFiles, file: string): string | undefined {
  return files.paths.has(file) ? files.readFile(toAbsolute(files, file)) : undefined;
}

/** Reports a function that moved behind `export * from` as modified, because it still exists. */
function followStarExport(change: FunctionChange, project: Project): FunctionChange {
  const { files, program } = project;
  const sourceFile = program.getSourceFile(toAbsolute(files, change.file));
  if (change.change !== 'deleted' || !sourceFile) return change;

  const checker = program.getTypeChecker();
  const names = new Set([change.target.name]);
  for (const { specifier, symbols, isNamespace } of findStarExports(checker, sourceFile, names)) {
    if (isNamespace) continue;
    const declaration = symbols.at(0)?.valueDeclaration;
    const name = declaration && ts.getNameOfDeclaration(declaration);
    const declarationSource = name?.getSourceFile();
    if (!name || !declarationSource || !isInside(files.root, declarationSource.fileName)) continue;
    return {
      ...change,
      sha: files.sha,
      change: 'modified',
      target: {
        name: change.target.name,
        position: name.getStart(declarationSource),
        line: lineAt(sourceFile, specifier.getStart(sourceFile)),
      },
      excludedPositions: [],
      declarationFile: toRelative(files, declarationSource.fileName),
    };
  }
  return change;
}

/** Lists `export * from` and `export * as name from` entries that provide one of the names. */
function findStarExports(
  checker: ts.TypeChecker,
  sourceFile: ts.SourceFile,
  names: ReadonlySet<string>,
): StarExport[] {
  return sourceFile.statements.flatMap((statement) => {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) return [];
    const { exportClause, moduleSpecifier } = statement;
    if (!moduleSpecifier || (exportClause && !ts.isNamespaceExport(exportClause))) return [];

    const isNamespace = exportClause !== undefined;
    const provided = findExports(checker, moduleSpecifier, names);
    if (provided.length === 0) return [];
    // Another export of the same name takes precedence over a plain `export *`.
    const visible = isNamespace ? provided : findExports(checker, sourceFile, names);
    const symbols = provided.filter((symbol) => visible.includes(symbol));
    return symbols.length > 0 ? [{ specifier: moduleSpecifier, symbols, isNamespace }] : [];
  });
}

function findExports(
  checker: ts.TypeChecker,
  moduleNode: ts.Node,
  names: ReadonlySet<string>,
): ts.Symbol[] {
  const module = checker.getSymbolAtLocation(moduleNode);
  return (module ? checker.getExportsOfModule(module) : [])
    .filter((symbol) => names.has(symbol.name))
    .map((symbol) => resolveAlias(checker, symbol));
}

/** Limits a function to the uses of the name that changed when it keeps another public name. */
function selectName(
  target: ExportedFunction,
  outline: ModuleOutline,
  otherOutline: ModuleOutline,
): Pick<FunctionChange, 'target' | 'aliases' | 'excludedPositions'> {
  const otherNames = listFunctionNames(outline).filter(
    ({ name, position }) => name !== target.name && position === target.position,
  );
  const remainingNames = new Set([
    ...listFunctionNames(otherOutline).map(({ name }) => name),
    ...otherOutline.otherExports.keys(),
  ]);
  if (!otherNames.some(({ name }) => remainingNames.has(name))) {
    return { target, aliases: [], excludedPositions: [] };
  }
  return {
    target: { ...target, position: target.aliasPosition ?? target.position },
    aliases: [],
    excludedPositions: otherNames.flatMap(({ aliasPosition }) => aliasPosition ?? []),
  };
}

function listFunctionNames({ functions, defaultFunction }: ModuleOutline): FunctionName[] {
  return [...functions.values(), ...(defaultFunction ? [defaultFunction] : [])];
}

function skippedComparison(warning: string): FileComparison {
  return { compared: false, changes: [], warnings: [warning] };
}

// ---------------------------------------------------------------------------
// Finding references
// ---------------------------------------------------------------------------

function describeChange(functionChange: FunctionChange, context: AnalysisContext): Change {
  const { file, sha, change, target, aliases } = functionChange;
  const isDeleted = change === 'deleted';
  const project = isDeleted ? context.beforeProject : context.afterProject;
  const usages = project && findUsages(project, functionChange, context.changedFiles);
  if (project && !usages) {
    context.warnings.add(
      `${file} is not part of ${context.tsconfig}; references to its exports were not verified.`,
    );
  }

  const names = new Set([target.name, ...aliases, ...(usages?.exportedAliases ?? [])]);
  for (const source of context.ignoredSources) {
    if (mentionsName(source.text, names)) context.ignoredMentions.add(source.file);
  }
  const unverified = [
    ...findUnresolvedNames(context.afterProject, names),
    ...findOutsideCandidates(context, names, isDeleted ? undefined : file),
  ];
  if (unverified.length > MAX_UNVERIFIED_PER_CHANGE) {
    context.warnings.add(
      `${file}: only the first ${MAX_UNVERIFIED_PER_CHANGE} of ${unverified.length} possible references to '${target.name}' are listed.`,
    );
  }

  return {
    file,
    name: target.name,
    ...(aliases.length > 0 && { aliases }),
    line: target.line,
    sha,
    change,
    references: usages?.references ?? [],
    unverifiedCount: unverified.length,
    unverified: unverified.slice(0, MAX_UNVERIFIED_PER_CHANGE),
  };
}

/** Returns undefined when the file does not belong to the project. */
function findUsages(
  project: Project,
  functionChange: FunctionChange,
  changedFiles: ReadonlySet<string>,
): Usages | undefined {
  const { file, target, aliases, excludedPositions } = functionChange;
  const { files, program, service } = project;
  const declarationFile = toAbsolute(files, functionChange.declarationFile ?? file);
  const declarationSource = program.getSourceFile(declarationFile);
  if (!declarationSource) return undefined;

  const references = new Map<string, Reference>();
  const exportedAliases = new Set<string>();
  const findEntries = (position: number): ts.ReferencedSymbolEntry[] =>
    (service.findReferences(declarationFile, position) ?? []).flatMap(
      (symbol) => symbol.references,
    );
  const excludedKeys = new Set(
    excludedPositions
      .flatMap(findEntries)
      .map(({ fileName, textSpan }) => `${fileName}:${textSpan.start}`),
  );
  const addReference = (
    sourceFile: ts.SourceFile,
    start: number,
    kind: Reference['kind'] | undefined,
  ): void => {
    const isOwnDeclaration = sourceFile === declarationSource && start === target.position;
    if (isOwnDeclaration || excludedKeys.has(`${sourceFile.fileName}:${start}`)) return;
    if (!kind) return;
    const relativeFile = toRelative(files, sourceFile.fileName);
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(start);
    references.set(`${relativeFile}:${start}`, {
      file: relativeFile,
      line: line + 1,
      column: character + 1,
      sha: files.sha,
      kind,
      outsideDiff: !changedFiles.has(relativeFile),
    });
  };

  // Another file that re-exports the function can be an entry point without callers.
  const isOtherFile = (sourceFile: ts.SourceFile): boolean =>
    toRelative(files, sourceFile.fileName) !== file;
  const classify = (sourceFile: ts.SourceFile, node: ts.Node): Reference['kind'] | undefined =>
    isOtherFile(sourceFile) && isReexport(node) ? 'reference' : classifyUsage(node);

  for (const { fileName, textSpan } of findEntries(target.position)) {
    const sourceFile = program.getSourceFile(fileName);
    if (!sourceFile || !isInside(files.root, fileName)) continue;
    const node = findNameNode(sourceFile, textSpan.start);
    if (!node) continue;

    const alias = exportedAlias(node);
    if (alias && !excludedKeys.has(`${fileName}:${alias.getStart(sourceFile)}`)) {
      exportedAliases.add(alias.text);
    }
    addReference(sourceFile, textSpan.start, classify(sourceFile, node));
  }

  const names = new Set([target.name, ...aliases, ...exportedAliases]);
  const checker = program.getTypeChecker();
  const declarations = findTargetDeclarations(checker, declarationSource, target.position);
  const isTarget = (declaration: ts.Declaration): boolean => declarations.has(declaration);
  for (const identifier of findNamesInProject(project, names)) {
    if (!findDeclarations(checker, identifier).some(isTarget)) continue;
    const sourceFile = identifier.getSourceFile();
    addReference(sourceFile, identifier.getStart(sourceFile), classify(sourceFile, identifier));
  }
  for (const sourceFile of repositorySourceFiles(project).filter(isOtherFile)) {
    for (const { specifier, symbols } of findStarExports(checker, sourceFile, names)) {
      if (!symbols.some((symbol) => symbol.declarations?.some(isTarget))) continue;
      addReference(sourceFile, specifier.getStart(sourceFile), 'reference');
    }
  }

  return {
    references: [...references.values()].sort(compareLocations),
    exportedAliases: [...exportedAliases],
  };
}

/**
 * Identifies the function for the type checker, which also follows uses that `findReferences`
 * misses, such as `services.ledger.insert()` or `require()` in JavaScript files.
 */
function findTargetDeclarations(
  checker: ts.TypeChecker,
  sourceFile: ts.SourceFile,
  position: number,
): Set<ts.Declaration> {
  const node = findNameNode(sourceFile, position);
  const symbol = node && checker.getSymbolAtLocation(node);
  return new Set(symbol && resolveAlias(checker, symbol).declarations);
}

/** A deleted export or a property on an 'any' receiver can leave a name with no binding. */
function findUnresolvedNames(project: Project, names: ReadonlySet<string>): Unverified[] {
  const checker = project.program.getTypeChecker();
  const matches = findNamesInProject(project, names)
    .filter((identifier) => findDeclarations(checker, identifier).length === 0)
    .map((identifier) => {
      const sourceFile = identifier.getSourceFile();
      return {
        file: toRelative(project.files, sourceFile.fileName),
        line: lineAt(sourceFile, identifier.getStart(sourceFile)),
        sha: project.files.sha,
        reason: `'${identifier.text}' has no resolved declaration. This is a name match only.`,
      };
    });
  return uniqueLines(matches);
}

function findNamesInProject(project: Project, names: ReadonlySet<string>): ts.Identifier[] {
  return repositorySourceFiles(project).flatMap((sourceFile) => {
    const identifiers = project.identifiers.get(sourceFile) ?? groupIdentifiers(sourceFile);
    project.identifiers.set(sourceFile, identifiers);
    return [...names]
      .flatMap((name) => identifiers.get(name) ?? [])
      .sort((left, right) => left.pos - right.pos);
  });
}

function findDeclarations(checker: ts.TypeChecker, identifier: ts.Identifier): ts.Declaration[] {
  const symbol = checker.getSymbolAtLocation(identifier);
  if (!symbol) return [];
  const target = resolveAlias(checker, symbol);
  const declaration = target.declarations?.[0];
  if (target !== symbol || !declaration || !isShorthandBinding(declaration)) {
    return target.declarations ?? [];
  }
  // `const { add } = api` declares a variable, but the property of `api` shows what it holds.
  const property = checker.getTypeAtLocation(declaration.parent).getProperty(symbol.name);
  const propertyDeclarations = property && resolveAlias(checker, property).declarations;
  if (propertyDeclarations) return propertyDeclarations;
  return canHoldFunction(checker, symbol) ? [] : [declaration];
}

function canHoldFunction(checker: ts.TypeChecker, symbol: ts.Symbol): boolean {
  const type = checker.getTypeOfSymbol(symbol);
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
  return checker.getNonNullableType(type).getCallSignatures().length > 0;
}

function resolveAlias(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function isShorthandBinding(declaration: ts.Declaration): boolean {
  return (
    ts.isBindingElement(declaration) &&
    ts.isObjectBindingPattern(declaration.parent) &&
    !declaration.propertyName &&
    !declaration.dotDotDotToken
  );
}

/** Finds matching names in files the project does not type-check, such as tests or Vue files. */
function findOutsideCandidates(
  context: AnalysisContext,
  names: ReadonlySet<string>,
  declarationFile: string | undefined,
): Unverified[] {
  const candidates = context.outsideSources
    .filter((source) => source.file !== declarationFile)
    .flatMap((source) =>
      findNameMatches(source, names).map((match) => ({
        file: source.file,
        line: match.line,
        sha: context.afterProject.files.sha,
        reason: `'${match.name}' appears in a file outside ${context.tsconfig}; the match is by name only.`,
      })),
    );
  return uniqueLines(candidates);
}

function readSourcesOutsideProject({ files, program }: Project): TextSource[] {
  const projectFiles = new Set(program.getSourceFiles().map((sourceFile) => sourceFile.fileName));
  return files
    .readDirectory(files.root, SOURCE_EXTENSIONS)
    .filter((file) => !projectFiles.has(file))
    .map((file) => ({ file: toRelative(files, file), text: files.readFile(file) ?? '' }));
}

function uniqueLines(items: Unverified[]): Unverified[] {
  return [...new Map(items.map((item) => [`${item.file}:${item.line}`, item])).values()];
}

/** Compares paths by code unit, so that the order does not depend on the machine's locale. */
function compareLocations(left: Reference, right: Reference): number {
  if (left.file !== right.file) return left.file < right.file ? -1 : 1;
  return left.line - right.line || left.column - right.column;
}

// ---------------------------------------------------------------------------
// Loading a TypeScript project
// ---------------------------------------------------------------------------

function loadBaseProject(
  files: SnapshotFiles,
  tsconfig: string,
  sourceFiles: string[],
  warnings: Set<string>,
): Project | undefined {
  const load = loadProject(files, tsconfig, sourceFiles);
  if (!load.usable) {
    warnings.add(`Base snapshot: ${load.reason} References to deleted exports are unknown.`);
    return undefined;
  }
  for (const warning of load.project.warnings) {
    if (!warnings.has(warning)) warnings.add(`Base snapshot: ${warning}`);
  }
  return load.project;
}

function loadProject(files: SnapshotFiles, tsconfig: string, sourceFiles: string[]): ProjectLoad {
  const configFile = toAbsolute(files, tsconfig);
  const config = files.fileExists(configFile) ? parseConfig(files, configFile) : undefined;
  if (!config) return { usable: false, reason: `${tsconfig} was not found or could not be read.` };

  const fileNames = config.fileNames.filter((file) => files.fileExists(file));
  if (fileNames.length === 0) {
    return { usable: false, reason: explainEmptyProject(files, tsconfig, config, sourceFiles) };
  }

  const project = createProject(files, fileNames, config.options);
  const missingFileCount = config.fileNames.length - fileNames.length;
  if (missingFileCount > 0) {
    project.warnings.push(
      `${tsconfig} lists ${missingFileCount} file(s) that are missing or outside the repository.`,
    );
  }
  project.warnings.push(...collectProjectWarnings(project, config));
  return { usable: true, project };
}

function createProject(
  files: SnapshotFiles,
  fileNames: string[],
  options: ts.CompilerOptions,
): Project {
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getScriptFileNames: () => fileNames,
    getScriptVersion: () => '0',
    getScriptSnapshot: (file) => {
      const text = files.readFile(file);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => files.root,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    fileExists: files.fileExists,
    readFile: files.readFile,
    readDirectory: files.readDirectory,
    directoryExists: files.directoryExists,
    getDirectories: files.getDirectories,
  });
  const program = service.getProgram();
  if (!program) throw new Error('The TypeScript project could not be loaded.');
  return { files, service, program, identifiers: new Map(), warnings: [] };
}

function parseConfig(files: SnapshotFiles, configFile: string): ts.ParsedCommandLine | undefined {
  return ts.getParsedCommandLineOfConfigFile(configFile, COMPILER_OVERRIDES, {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    getCurrentDirectory: () => files.root,
    fileExists: files.fileExists,
    readFile: files.readFile,
    readDirectory: files.readDirectory,
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  });
}

/** Vite-style root configs have no files of their own, so point to the referenced configs. */
function explainEmptyProject(
  files: SnapshotFiles,
  tsconfig: string,
  config: ts.ParsedCommandLine,
  sourceFiles: string[],
): string {
  const nestedConfigs = (config.projectReferences ?? [])
    .map((reference) => toPosix(ts.resolveProjectReferencePath(reference)))
    .filter((nestedConfig) => files.fileExists(nestedConfig));
  if (nestedConfigs.length === 0) return `${tsconfig} does not include any source files.`;

  const changedPaths = new Set(sourceFiles.map((file) => toAbsolute(files, file)));
  const matchingConfigs = nestedConfigs.filter((nestedConfig) =>
    parseConfig(files, nestedConfig)?.fileNames.some((file) => changedPaths.has(file)),
  );
  const suggestions = (matchingConfigs.length > 0 ? matchingConfigs : nestedConfigs)
    .map((nestedConfig) => toRelative(files, nestedConfig))
    .join(', ');
  return `${tsconfig} only references other projects and includes no source files. Use one of these configurations instead: ${suggestions}.`;
}

/** Lists problems that can hide references from the language service. */
function collectProjectWarnings(project: Project, config: ts.ParsedCommandLine): string[] {
  const { files, program, service } = project;
  const missingTypeDiagnostics = service
    .getCompilerOptionsDiagnostics()
    .filter(({ code }) => code === MISSING_TYPE_DEFINITION || code === MISSING_GLOBAL_TYPE);
  const warnings = [...ts.getConfigFileParsingDiagnostics(config), ...missingTypeDiagnostics].map(
    (diagnostic) => formatDiagnostic(files, diagnostic),
  );

  const invalidFiles = repositorySourceFiles(project)
    .filter((sourceFile) => program.getSyntacticDiagnostics(sourceFile).length > 0)
    .map((sourceFile) => toRelative(files, sourceFile.fileName));
  if (invalidFiles.length > 0) {
    warnings.push(`Project files with syntax errors: ${summarizeList(invalidFiles)}.`);
  }

  const unresolvedImports = findUnresolvedImports(project);
  if (unresolvedImports.length > 0) {
    warnings.push(
      `Unresolved imports or missing dependencies: ${summarizeList(unresolvedImports)}.`,
    );
  }
  return warnings;
}

function findUnresolvedImports(project: Project): string[] {
  const checker = project.program.getTypeChecker();
  const unresolved = new Set<string>();
  for (const sourceFile of repositorySourceFiles(project)) {
    for (const specifier of findModuleSpecifiers(sourceFile)) {
      const isResolved = checker.getSymbolAtLocation(specifier) !== undefined;
      if (
        isResolved ||
        isAssetSpecifier(specifier.text) ||
        isExistingData(project.files, sourceFile.fileName, specifier.text)
      ) {
        continue;
      }
      const isRelative = specifier.text.startsWith('.');
      const importer = toRelative(project.files, sourceFile.fileName);
      unresolved.add(isRelative ? `${specifier.text} (from ${importer})` : specifier.text);
    }
  }
  return [...unresolved].sort();
}

/** Imported JSON cannot contain references, so it needs no type information. */
function isExistingData(files: SnapshotFiles, importer: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false;
  const withoutQuery = specifier.replace(/[?#].*$/, '');
  const target = toPosix(path.resolve(path.dirname(importer), withoutQuery));
  return !SOURCE_EXTENSIONS.includes(path.extname(target)) && files.fileExists(target);
}

/** Lists the configuration and every file it extends, relative to the repository root. */
export function listConfigurationFiles(snapshot: Snapshot, tsconfig: string): string[] {
  const files = openSnapshot(snapshot);
  const configFile = toAbsolute(files, tsconfig);
  if (!files.fileExists(configFile)) return [tsconfig];
  const source = ts.readJsonConfigFile(configFile, files.readFile);
  // Parsing collects the extended files. It does not need to look for source files.
  const host: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists: files.fileExists,
    readFile: files.readFile,
    readDirectory: () => [],
  };
  ts.parseJsonSourceFileConfigFileContent(source, host, path.posix.dirname(configFile));
  return [tsconfig, ...(source.extendedSourceFiles ?? []).map((file) => toRelative(files, file))];
}

/** Keeps only the headline, because nested messages describe local file system details. */
function formatDiagnostic(files: SnapshotFiles, { messageText }: ts.Diagnostic): string {
  const message = typeof messageText === 'string' ? messageText : messageText.messageText;
  return message
    .replaceAll(`${files.root}/`, '')
    .replace(/'(?:[A-Za-z]:)?\/[^']*'/g, "'<path outside the repository>'");
}

export function summarizeList(items: string[]): string {
  const listed = items.slice(0, MAX_LISTED_ITEMS).join(', ');
  const hiddenCount = items.length - MAX_LISTED_ITEMS;
  return hiddenCount > 0 ? `${listed} and ${hiddenCount} more` : listed;
}

// ---------------------------------------------------------------------------
// Snapshot file access
// ---------------------------------------------------------------------------

function openSnapshot(snapshot: Snapshot): SnapshotFiles {
  // Temporary directories can be symlinks (macOS), which would produce mismatching paths.
  const root = toPosix(realpathSync(snapshot.root));
  const libraryDirectory = path.dirname(ts.getDefaultLibFilePath({}));
  const isReadable = (target: string): boolean =>
    isInside(root, target) || isInside(libraryDirectory, target);

  return {
    root,
    sha: snapshot.sha,
    paths: snapshot.paths,
    fileExists: (file) => isReadable(file) && ts.sys.fileExists(file),
    readFile: (file) => (isReadable(file) ? ts.sys.readFile(file) : undefined),
    directoryExists: (directory) => isReadable(directory) && ts.sys.directoryExists(directory),
    getDirectories: (directory) => (isReadable(directory) ? ts.sys.getDirectories(directory) : []),
    readDirectory: (directory, extensions, excludes, includes, depth) => {
      if (!isInside(root, directory)) return [];
      // Include patterns such as `../../**/*` would otherwise scan directories outside the root.
      const safeIncludes = includes?.filter((pattern) =>
        isInside(root, path.resolve(directory, pattern)),
      );
      // An empty include list means "everything", so stop when every pattern was rejected.
      if (includes && includes.length > 0 && safeIncludes?.length === 0) return [];
      return ts.sys
        .readDirectory(directory, extensions, excludes, safeIncludes, depth)
        .filter((file) => isInside(root, file));
    },
  };
}

function repositorySourceFiles({ files, program }: Project): ts.SourceFile[] {
  return program.getSourceFiles().filter((sourceFile) => isInside(files.root, sourceFile.fileName));
}

function isInside(directory: string, target: string): boolean {
  const relative = toPosix(path.relative(directory, target));
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
}

function toAbsolute(files: SnapshotFiles, file: string): string {
  return toPosix(path.resolve(files.root, file));
}

function toRelative(files: SnapshotFiles, file: string): string {
  return toPosix(path.relative(files.root, file));
}

function toPosix(file: string): string {
  return file.split(path.sep).join('/');
}

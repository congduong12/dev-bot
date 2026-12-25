import ts from 'typescript';

import type { Reference } from './types.js';

export interface ExportTarget {
  /** Public export name, which can differ from the local declaration name. */
  name: string;
  /** Offset of the declared or listed name, used to query the language service. */
  position: number;
  line: number;
}

/** One public name of a function. All names of the function share its `position`. */
export interface FunctionName {
  name: string;
  position: number;
  /** Offset of `name` in an entry such as `export { local as name }` or `export default local`. */
  aliasPosition: number | undefined;
}

export interface ExportedFunction extends ExportTarget, FunctionName {
  fingerprint: string;
  usedNames: Set<string>;
}

/** Top-level code whose changes cannot be reported as an exported function change. */
interface UncoveredCode {
  /** Set when gaining or losing an exported function of this name is reported as a change. */
  functionName: string | undefined;
  description: string;
  fingerprint: string;
  usedNames: Set<string>;
}

export interface ModuleOutline {
  functions: Map<string, ExportedFunction>;
  /** The local function that is the default export, whose changes are not traced. */
  defaultFunction: FunctionName | undefined;
  /** Exported values that are not declared as functions here, such as `memoize(...)` results. */
  otherExports: Map<string, ExportTarget>;
  uncovered: UncoveredCode[];
  /** Maps each imported local name to the module and export it comes from. */
  importSources: Map<string, string>;
  hasSyntaxErrors: boolean;
}

export interface NameMatch {
  name: string;
  line: number;
}

export interface TextSource {
  file: string;
  text: string;
  /** Filled on the first search, because each changed function searches the same files. */
  identifiers?: NameMatch[];
}

interface LocalFunction {
  name: ts.Identifier;
  declaration: ts.Node;
  statement: ts.Statement;
  exportedInline: boolean;
}

type TransparentWrapper =
  | ts.ParenthesizedExpression
  | ts.NonNullExpression
  | ts.AsExpression
  | ts.SatisfiesExpression
  | ts.TypeAssertion;

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
/** Files that bundlers let code import, although they cannot contain references to code. */
const ASSET_FILE =
  /\.(?:css|less|pcss|sass|scss|styl|avif|bmp|gif|ico|jpe?g|png|svg|webp|eot|otf|ttf|woff2?|mp3|mp4|ogg|wav|webm|gql|graphql|md|pdf|txt|wasm|ya?ml)$/i;

const TOP_LEVEL_CODE = 'top-level code';
const SIDE_EFFECT_IMPORTS = 'side-effect imports';

// ---------------------------------------------------------------------------
// Module outline: which exported functions does a file declare?
// ---------------------------------------------------------------------------

export function outlineModule(file: string, text: string): ModuleOutline {
  const sourceFile = parseSource(file, text);
  const outline: ModuleOutline = {
    functions: new Map(),
    defaultFunction: undefined,
    otherExports: new Map(),
    uncovered: [],
    importSources: collectImportSources(sourceFile),
    hasSyntaxErrors: hasSyntaxErrors(sourceFile),
  };
  if (outline.hasSyntaxErrors) return outline;

  const localFunctions: LocalFunction[] = [];
  const exportSpecifiers: ts.ExportSpecifier[] = [];

  for (const statement of sourceFile.statements) {
    if (ts.isEmptyStatement(statement)) continue;

    if (ts.isImportDeclaration(statement)) {
      if (isSideEffectImport(statement)) {
        outline.uncovered.push(describeUncovered(statement, statement, undefined, sourceFile));
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      localFunctions.push({
        name: statement.name,
        declaration: statement,
        statement,
        exportedInline: isNamedExport(statement),
      });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (isConstFunction(statement, declaration)) {
          localFunctions.push({
            name: declaration.name,
            declaration,
            statement,
            exportedInline: isNamedExport(statement),
          });
        } else {
          const name = ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
          const code = describeUncovered(statement, declaration, name, sourceFile);
          if (isNamedExport(statement)) {
            code.functionName = name;
            addOtherExports(outline, listBoundNames(declaration.name), sourceFile);
          }
          outline.uncovered.push(code);
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      exportSpecifiers.push(...statement.exportClause.elements);
    } else {
      addOtherExports(outline, listExportedValues(statement), sourceFile);
      outline.uncovered.push(
        describeUncovered(statement, statement, declaredName(statement), sourceFile),
      );
    }
  }

  outline.defaultFunction = findDefaultFunction(sourceFile, localFunctions);
  const listedNames = assignExportList(exportSpecifiers, localFunctions, outline, sourceFile);
  for (const localFunction of localFunctions) {
    const localName = localFunction.name.text;
    const publicNames = [...(listedNames.get(localName) ?? [])];
    if (localFunction.exportedInline) publicNames.unshift(localFunction.name);

    if (publicNames.length === 0) {
      const { statement, declaration } = localFunction;
      const code = describeUncovered(statement, declaration, localName, sourceFile);
      const isDefaultExport = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
      if (!isDefaultExport) code.functionName = localName;
      outline.uncovered.push(code);
    }
    for (const publicName of publicNames) {
      addExportedFunction(outline.functions, publicName, localFunction, sourceFile);
    }
  }
  return outline;
}

/** Describes changed top-level code that the exported function comparison does not cover. */
export function listUncoveredChanges(before: ModuleOutline, after: ModuleOutline): string[] {
  const descriptions = new Set([
    ...describeMissingCode(after, before),
    ...describeMissingCode(before, after),
  ]);
  // This code runs in order, so a swap or a dropped duplicate can change its effect.
  for (const description of [TOP_LEVEL_CODE, SIDE_EFFECT_IMPORTS]) {
    if (serializeInOrder(before, description) !== serializeInOrder(after, description)) {
      descriptions.add(description);
    }
  }

  const unchangedNames = listNamesInUnchangedCode(before, after);
  for (const name of new Set([...before.importSources.keys(), ...after.importSources.keys()])) {
    const previousSource = before.importSources.get(name);
    const source = after.importSources.get(name);
    if (previousSource === source) continue;
    // An import that exists on one side only matters when unchanged code now binds differently.
    const isReplaced = previousSource !== undefined && source !== undefined;
    if (isReplaced || unchangedNames.has(name)) {
      descriptions.add(`the source of import '${name}'`);
    }
  }
  return [...descriptions];
}

function serializeInOrder(outline: ModuleOutline, description: string): string {
  return outline.uncovered
    .filter((code) => code.description === description)
    .map((code) => code.fingerprint)
    .join('\n');
}

function listNamesInUnchangedCode(before: ModuleOutline, after: ModuleOutline): Set<string> {
  const previousFingerprints = new Set(
    [...before.functions.values(), ...before.uncovered].map((code) => code.fingerprint),
  );
  return new Set(
    [...after.functions.values(), ...after.uncovered]
      .filter((code) => previousFingerprints.has(code.fingerprint))
      .flatMap((code) => [...code.usedNames]),
  );
}

function describeMissingCode(outline: ModuleOutline, other: ModuleOutline): string[] {
  const otherFingerprints = new Set(other.uncovered.map((code) => code.fingerprint));
  return (
    outline.uncovered
      .filter((code) => !otherFingerprints.has(code.fingerprint))
      // A function that gained, lost or replaced its export is already reported as a change.
      .filter(
        ({ functionName }) =>
          functionName === undefined ||
          outline.functions.has(functionName) ||
          !other.functions.has(functionName),
      )
      .map((code) => code.description)
  );
}

function findDefaultFunction(
  sourceFile: ts.SourceFile,
  localFunctions: LocalFunction[],
): FunctionName | undefined {
  for (const statement of sourceFile.statements) {
    const entry = findDefaultEntry(statement, sourceFile);
    const localFunction = localFunctions.find(({ name }) => name.text === entry?.localName);
    if (!entry || !localFunction) continue;
    return {
      name: 'default',
      position: localFunction.name.getStart(sourceFile),
      aliasPosition: entry.name.getStart(sourceFile),
    };
  }
  return undefined;
}

/** Returns the word `default` and the local name that a statement exports as default. */
function findDefaultEntry(
  statement: ts.Statement,
  sourceFile: ts.SourceFile,
): { name: ts.Node; localName: string } | undefined {
  if (ts.isExportDeclaration(statement)) {
    const { exportClause, moduleSpecifier } = statement;
    if (moduleSpecifier || !exportClause || !ts.isNamedExports(exportClause)) return undefined;
    const specifier = exportClause.elements.find(({ name }) => name.text === 'default');
    return (
      specifier?.propertyName && { name: specifier.name, localName: specifier.propertyName.text }
    );
  }

  let localName: ts.Node | undefined;
  let tokens: readonly ts.Node[] = [];
  if (ts.isExportAssignment(statement)) {
    localName = statement.expression;
    tokens = statement.getChildren(sourceFile);
  } else if (ts.isFunctionDeclaration(statement)) {
    localName = statement.name;
    tokens = ts.getModifiers(statement) ?? [];
  }
  const name = tokens.find(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword);
  if (!name || !localName || !ts.isIdentifier(localName)) return undefined;
  return { name, localName: localName.text };
}

/** Resolves `export { local as name }` entries and returns their public names by local name. */
function assignExportList(
  specifiers: ts.ExportSpecifier[],
  localFunctions: LocalFunction[],
  outline: ModuleOutline,
  sourceFile: ts.SourceFile,
): Map<string, ts.ModuleExportName[]> {
  const functionNames = new Set(localFunctions.map((localFunction) => localFunction.name.text));
  const publicNames = new Map<string, ts.ModuleExportName[]>();

  for (const specifier of specifiers) {
    const localName = (specifier.propertyName ?? specifier.name).text;
    const publicName = specifier.name.text;
    const isTypeOnly = ts.isTypeOnlyExportDeclaration(specifier);
    if (functionNames.has(localName) && publicName !== 'default' && !isTypeOnly) {
      publicNames.set(localName, [...(publicNames.get(localName) ?? []), specifier.name]);
    } else {
      if (!isTypeOnly) addOtherExports(outline, [specifier.name], sourceFile);
      outline.uncovered.push({
        functionName: undefined,
        description: `export list entry '${publicName}'`,
        fingerprint: `export ${isTypeOnly ? 'type ' : ''}${localName} as ${publicName}`,
        usedNames: new Set([localName]),
      });
    }
  }
  return publicNames;
}

function addOtherExports(
  outline: ModuleOutline,
  names: ts.ModuleExportName[],
  sourceFile: ts.SourceFile,
): void {
  for (const name of names) {
    const position = name.getStart(sourceFile);
    outline.otherExports.set(name.text, {
      name: name.text,
      position,
      line: lineAt(sourceFile, position),
    });
  }
}

/** Lists names that a class, an enum or `export { name } from` makes available as values. */
function listExportedValues(statement: ts.Statement): ts.ModuleExportName[] {
  if (ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
    return isNamedExport(statement) && statement.name ? [statement.name] : [];
  }
  if (!ts.isExportDeclaration(statement) || !statement.exportClause) return [];
  if (!ts.isNamedExports(statement.exportClause)) return [];
  return statement.exportClause.elements
    .filter((specifier) => !ts.isTypeOnlyExportDeclaration(specifier))
    .map((specifier) => specifier.name);
}

function listBoundNames(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) =>
    ts.isBindingElement(element) ? listBoundNames(element.name) : [],
  );
}

function addExportedFunction(
  functions: Map<string, ExportedFunction>,
  publicName: ts.ModuleExportName,
  { name, declaration }: LocalFunction,
  sourceFile: ts.SourceFile,
): void {
  const declarationFingerprint = fingerprint(declaration, sourceFile);
  const usedNames = collectUsedNames(declaration);
  const overload = functions.get(publicName.text);
  if (overload) {
    overload.fingerprint += `;${declarationFingerprint}`;
    for (const usedName of usedNames) overload.usedNames.add(usedName);
    return;
  }
  const position = name.getStart(sourceFile);
  functions.set(publicName.text, {
    name: publicName.text,
    position,
    aliasPosition: publicName.text === name.text ? undefined : publicName.getStart(sourceFile),
    line: lineAt(sourceFile, position),
    fingerprint: declarationFingerprint,
    usedNames,
  });
}

/** Collects names that depend on module scope, without property names such as `b` in `a.b`. */
function collectUsedNames(root: ts.Node): Set<string> {
  const names = new Set<string>();
  // The names in `export { name } from` belong to the other module.
  if (ts.isExportDeclaration(root)) return names;
  for (const node of walk(root)) {
    if (ts.isIdentifier(node) && !isMemberName(node)) names.add(node.text);
  }
  return names;
}

function isMemberName(node: ts.Node): boolean {
  const { parent } = node;
  return (
    isPropertyName(node) ||
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isQualifiedName(parent) && parent.right === node) ||
    (ts.isJsxAttribute(parent) && parent.name === node)
  );
}

function isConstFunction(
  statement: ts.VariableStatement,
  declaration: ts.VariableDeclaration,
): declaration is ts.VariableDeclaration & { name: ts.Identifier } {
  const isConst =
    (statement.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
  if (!isConst || !ts.isIdentifier(declaration.name) || !declaration.initializer) return false;

  let initializer = declaration.initializer;
  while (isTransparentWrapper(initializer)) initializer = initializer.expression;
  return ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer);
}

function describeUncovered(
  statement: ts.Statement,
  node: ts.Node,
  name: string | undefined,
  sourceFile: ts.SourceFile,
): UncoveredCode {
  const description = describeStatement(statement, name, sourceFile);
  return {
    functionName: undefined,
    description,
    // The description records modifiers that a single variable declaration does not contain.
    fingerprint: `${description}|${fingerprint(node, sourceFile)}`,
    usedNames: collectUsedNames(node),
  };
}

function describeStatement(
  statement: ts.Statement,
  name: string | undefined,
  sourceFile: ts.SourceFile,
): string {
  if (ts.isImportDeclaration(statement)) return SIDE_EFFECT_IMPORTS;
  if (ts.isExportAssignment(statement)) return 'the default export';
  if (ts.isExportDeclaration(statement)) {
    return `the re-export from ${statement.moduleSpecifier?.getText(sourceFile) ?? 'this module'}`;
  }
  const label = declarationLabel(statement);
  if (!label) return TOP_LEVEL_CODE;

  const quotedName = name ? ` '${name}'` : '';
  return `${describeVisibility(statement)} ${label}${quotedName}`;
}

function describeVisibility(statement: ts.Statement): string {
  if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) return 'default-exported';
  return hasModifier(statement, ts.SyntaxKind.ExportKeyword) ? 'exported' : 'non-exported';
}

function declarationLabel(statement: ts.Statement): string | undefined {
  if (ts.isFunctionDeclaration(statement)) return 'function';
  if (ts.isClassDeclaration(statement)) return 'class';
  if (ts.isInterfaceDeclaration(statement)) return 'interface';
  if (ts.isTypeAliasDeclaration(statement)) return 'type';
  if (ts.isEnumDeclaration(statement)) return 'enum';
  if (ts.isModuleDeclaration(statement)) return 'namespace';
  if (ts.isVariableStatement(statement)) return variableLabel(statement);
  return undefined;
}

/** Tells apart keywords that change when a value exists, such as `const` and `await using`. */
function variableLabel(statement: ts.VariableStatement): string {
  const keywords = new Map([
    [ts.NodeFlags.Let, 'let'],
    [ts.NodeFlags.Const, 'const'],
    [ts.NodeFlags.Using, 'using'],
    [ts.NodeFlags.AwaitUsing, 'await using'],
  ]);
  const keyword = keywords.get(statement.declarationList.flags & ts.NodeFlags.BlockScoped) ?? 'var';
  return hasModifier(statement, ts.SyntaxKind.DeclareKeyword) ? `declare ${keyword}` : keyword;
}

function declaredName(statement: ts.Statement): string | undefined {
  if (
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement) ||
    ts.isModuleDeclaration(statement)
  ) {
    return statement.name?.text;
  }
  return undefined;
}

function isNamedExport(statement: ts.Statement): boolean {
  return (
    hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
    !hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
  );
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false;
}

/** Recognizes `import './setup'`. Styles cannot change how the module's functions behave. */
function isSideEffectImport({ importClause, moduleSpecifier }: ts.ImportDeclaration): boolean {
  if (importClause || !ts.isStringLiteral(moduleSpecifier)) return false;
  return !isAssetSpecifier(moduleSpecifier.text);
}

/** Recognizes imports such as `./logo.svg?url`. */
export function isAssetSpecifier(specifier: string): boolean {
  return ASSET_FILE.test(specifier.replace(/[?#].*$/, ''));
}

function collectImportSources(sourceFile: ts.SourceFile): Map<string, string> {
  const sources = new Map<string, string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;

    const moduleName = statement.moduleSpecifier.text;
    const { name, namedBindings } = statement.importClause;
    if (name) sources.set(name.text, `${moduleName}#default`);
    if (!namedBindings) continue;

    if (ts.isNamespaceImport(namedBindings)) {
      sources.set(namedBindings.name.text, `${moduleName}#*`);
    } else {
      for (const element of namedBindings.elements) {
        const importedName = (element.propertyName ?? element.name).text;
        sources.set(element.name.text, `${moduleName}#${importedName}`);
      }
    }
  }
  return sources;
}

// ---------------------------------------------------------------------------
// Fingerprints: compare code while ignoring formatting and comments.
// ---------------------------------------------------------------------------

/**
 * Serializes the syntax tree and its meaningful text. Line breaks that alter parsing, such as
 * one after `return`, produce a different tree and therefore a different fingerprint.
 */
function fingerprint(wrappedNode: ts.Node, sourceFile: ts.SourceFile): string {
  const node = removeParentheses(wrappedNode);
  if (ts.isBinaryExpression(node)) return fingerprintBinary(node, sourceFile);
  // Formatters add and remove the quotes in `{ 'name': value }`.
  if (ts.isStringLiteral(node) && isPropertyName(node)) {
    return serializeLeaf(ts.SyntaxKind.Identifier, node.text);
  }

  const children = node.getChildren(sourceFile).filter((child) => !isFormattingOnly(child, node));
  const parts = isJsxContent(node)
    ? fingerprintJsxContent(children, sourceFile)
    : children.map((child) => fingerprint(child, sourceFile));
  if (parts.length === 0) return serializeLeaf(node.kind, leafText(node, sourceFile));
  return `${node.kind}[${parts.join(',')}]`;
}

/** Follows the left operands in a loop, because `a + b + …` can nest thousands of levels deep. */
function fingerprintBinary(root: ts.BinaryExpression, sourceFile: ts.SourceFile): string {
  const parts: string[] = [];
  let left: ts.Node = root;
  while (ts.isBinaryExpression(left)) {
    parts.push(fingerprint(left.right, sourceFile), fingerprint(left.operatorToken, sourceFile));
    left = removeParentheses(left.left);
  }
  parts.push(fingerprint(left, sourceFile));
  return `${root.kind}[${parts.reverse().join(',')}]`;
}

/** Removes parentheses that affect neither the syntax tree nor an optional chain. */
function removeParentheses(node: ts.Node): ts.Node {
  let inner = node;
  for (;;) {
    if (ts.isParenthesizedTypeNode(inner)) inner = inner.type;
    else if (ts.isParenthesizedExpression(inner) && !endsOptionalChain(inner))
      inner = inner.expression;
    else return inner;
  }
}

function serializeLeaf(kind: ts.SyntaxKind, text: string): string {
  return `${kind}${JSON.stringify(text)}`;
}

/** The parentheses in `(a?.b).c` stop the optional chain that `a?.b.c` continues. */
function endsOptionalChain({ expression }: ts.ParenthesizedExpression): boolean {
  let inner = expression;
  while (ts.isNonNullExpression(inner)) inner = inner.expression;
  return ts.isOptionalChain(inner);
}

function isPropertyName(node: ts.Node): boolean {
  const { parent } = node;
  if (ts.isBindingElement(parent)) return parent.propertyName === node;
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isClassElement(parent) ||
      ts.isTypeElement(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  );
}

function isFormattingOnly(node: ts.Node, parent: ts.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.JSDoc:
    case ts.SyntaxKind.CommaToken:
    case ts.SyntaxKind.OpenParenToken:
    case ts.SyntaxKind.CloseParenToken:
      return true;
    case ts.SyntaxKind.SemicolonToken:
      // In `for (;;)` the semicolons determine the role of each expression.
      return !ts.isForStatement(parent);
    default:
      return false;
  }
}

function leafText(node: ts.Node, sourceFile: ts.SourceFile): string {
  if (ts.isStringLiteral(node)) return node.text;
  return ts.isToken(node) ? node.getText(sourceFile) : '';
}

function isJsxContent(node: ts.Node): boolean {
  return (
    node.kind === ts.SyntaxKind.SyntaxList &&
    (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
  );
}

/** Joins neighboring text, because formatters split it with line breaks and `{' '}`. */
function fingerprintJsxContent(children: ts.Node[], sourceFile: ts.SourceFile): string[] {
  const parts: string[] = [];
  let text = '';
  const flushText = (): void => {
    if (text !== '') parts.push(serializeLeaf(ts.SyntaxKind.JsxText, text));
    text = '';
  };
  for (const child of children) {
    const childText = jsxTextOf(child);
    if (childText === undefined) {
      flushText();
      parts.push(fingerprint(child, sourceFile));
    } else {
      text += childText;
    }
  }
  flushText();
  return parts;
}

/** Returns undefined for elements and expressions. A comment in braces counts as empty text. */
function jsxTextOf(node: ts.Node): string | undefined {
  if (ts.isJsxText(node)) return normalizeJsxText(node.text);
  if (!ts.isJsxExpression(node)) return undefined;
  if (!node.expression) return '';
  const isSpace = ts.isStringLiteral(node.expression) && /^ +$/.test(node.expression.text);
  return isSpace ? node.expression.text : undefined;
}

/** Applies the JSX rules: line breaks and indentation around them collapse into one space. */
function normalizeJsxText(text: string): string {
  const lines = text.split(/\r?\n/);
  return lines
    .map((line, index) => (index === 0 ? line : line.replace(/^[ \t]+/, '')))
    .map((line, index) => (index === lines.length - 1 ? line : line.replace(/[ \t]+$/, '')))
    .filter((line) => line !== '')
    .join(' ');
}

// ---------------------------------------------------------------------------
// Usage classification and syntax tree searches.
// ---------------------------------------------------------------------------

/** Returns the identifier or string literal that a language-service text span points to. */
export function findNameNode(sourceFile: ts.SourceFile, position: number): ts.Node | undefined {
  let current: ts.Node = sourceFile;
  for (;;) {
    const child: ts.Node | undefined = ts.forEachChild(current, (candidate) =>
      candidate.getStart(sourceFile) <= position && position < candidate.getEnd()
        ? candidate
        : undefined,
    );
    if (!child) break;
    current = child;
  }

  const start = current.getStart(sourceFile);
  const isName = ts.isIdentifier(current) && start === position;
  // Text spans of string literals start after the opening quote.
  const isQuotedName = ts.isStringLiteralLike(current) && start + 1 === position;
  return isName || isQuotedName ? current : undefined;
}

/** Returns undefined for declarations and for sites that only import or export the name. */
export function classifyUsage(node: ts.Node): Reference['kind'] | undefined {
  const { parent } = node;
  const isDeclaration =
    (ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      // Merged declarations share the name of the function.
      ts.isModuleDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent)) &&
    parent.name === node;

  if (isDeclaration || isModuleSyntax(parent) || isInClosingTag(node)) return undefined;
  return isInvoked(node) ? 'call' : 'reference';
}

/** Recognizes `</Add>` and `</UI.Add>`, which repeat the name of the opening tag. */
function isInClosingTag(node: ts.Node): boolean {
  let tagName = node;
  while (ts.isPropertyAccessExpression(tagName.parent)) tagName = tagName.parent;
  return ts.isJsxClosingElement(tagName.parent);
}

/** Recognizes the exported function in `export { name } from`, `export { name }` and `export default name`. */
export function isReexport(node: ts.Node): boolean {
  const { parent } = node;
  if (ts.isExportSpecifier(parent)) return (parent.propertyName ?? parent.name) === node;
  return ts.isExportAssignment(parent);
}

/** Returns the public name when the node belongs to an `export { name }` entry. */
export function exportedAlias(node: ts.Node): ts.ModuleExportName | undefined {
  if (!ts.isExportSpecifier(node.parent)) return undefined;
  const alias = node.parent.name;
  return alias.text === 'default' ? undefined : alias;
}

export function groupIdentifiers(sourceFile: ts.SourceFile): Map<string, ts.Identifier[]> {
  const identifiers = new Map<string, ts.Identifier[]>();
  for (const node of walk(sourceFile)) {
    if (!ts.isIdentifier(node)) continue;
    const sameName = identifiers.get(node.text);
    if (sameName) sameName.push(node);
    else identifiers.set(node.text, [node]);
  }
  return identifiers;
}

/** Visits nodes in source order without recursion, which long expressions would exhaust. */
function* walk(root: ts.Node): Generator<ts.Node> {
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    yield node;
    const children: ts.Node[] = [];
    ts.forEachChild(node, (child) => {
      children.push(child);
    });
    for (const child of children.reverse()) pending.push(child);
  }
}

/** Finds name matches without type information, so results are only possible references. */
export function findNameMatches(source: TextSource, names: ReadonlySet<string>): NameMatch[] {
  const { file, text } = source;
  if (!includesAny(text, names)) return [];

  if (SCRIPT_FILE.test(file)) {
    source.identifiers ??= listIdentifiers(file, text);
    return source.identifiers.filter(({ name }) => names.has(name));
  }

  const pattern = createNamePattern(names);
  return text.split('\n').flatMap((lineText, index) => {
    const match = pattern.exec(lineText);
    return match ? [{ name: match[0], line: index + 1 }] : [];
  });
}

function listIdentifiers(file: string, text: string): NameMatch[] {
  const sourceFile = parseSource(file, text);
  const identifiers: NameMatch[] = [];
  for (const node of walk(sourceFile)) {
    if (!ts.isIdentifier(node)) continue;
    identifiers.push({ name: node.text, line: lineAt(sourceFile, node.getStart(sourceFile)) });
  }
  return identifiers;
}

/** Checks for whole names without parsing, which would be slow for large bundles. */
export function mentionsName(text: string, names: ReadonlySet<string>): boolean {
  return includesAny(text, names) && createNamePattern(names).test(text);
}

function includesAny(text: string, names: ReadonlySet<string>): boolean {
  return [...names].some((name) => text.includes(name));
}

function createNamePattern(names: ReadonlySet<string>): RegExp {
  // A quoted export name such as `export { add as 'a(b' }` can contain any character.
  const alternatives = [...names]
    .map((name) => name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))
    .join('|');
  return new RegExp(`(?<![\\p{ID_Continue}$])(?:${alternatives})(?![\\p{ID_Continue}$])`, 'u');
}

/** Lists module specifiers that provide bindings; `import './setup'` provides none. */
export function findModuleSpecifiers(sourceFile: ts.SourceFile): ts.StringLiteralLike[] {
  const specifiers: ts.StringLiteralLike[] = [];
  for (const node of walk(sourceFile)) {
    const specifier = moduleSpecifierOf(node);
    if (specifier && ts.isStringLiteralLike(specifier)) specifiers.push(specifier);
  }
  return specifiers;
}

export function lineAt(sourceFile: ts.SourceFile, position: number): number {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

function moduleSpecifierOf(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node)) return node.importClause ? node.moduleSpecifier : undefined;
  if (ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    return node.argument.literal;
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return node.arguments.at(0);
  }
  return undefined;
}

function isModuleSyntax(node: ts.Node): boolean {
  return (
    ts.isImportSpecifier(node) ||
    ts.isImportClause(node) ||
    ts.isNamespaceImport(node) ||
    ts.isImportEqualsDeclaration(node) ||
    ts.isExportSpecifier(node) ||
    ts.isNamespaceExport(node) ||
    ts.isExportAssignment(node)
  );
}

/** Recognizes `name()`, `namespace.name()`, `namespace['name']()` and tagged templates. */
function isInvoked(node: ts.Node): boolean {
  let callee: ts.Node = node;
  const access = node.parent;
  if (
    (ts.isPropertyAccessExpression(access) && access.name === node) ||
    (ts.isElementAccessExpression(access) && access.argumentExpression === node)
  ) {
    callee = access;
  }
  while (isTransparentWrapper(callee.parent)) callee = callee.parent;

  const invocation = callee.parent;
  return (
    (ts.isCallExpression(invocation) && invocation.expression === callee) ||
    (ts.isTaggedTemplateExpression(invocation) && invocation.tag === callee)
  );
}

/** Wrappers that change neither the value nor how it is called. */
function isTransparentWrapper(node: ts.Node): node is TransparentWrapper {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  );
}

function parseSource(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

function hasSyntaxErrors(sourceFile: ts.SourceFile): boolean {
  // The parser always sets this property, but the public typings omit it.
  const { parseDiagnostics } = sourceFile as ts.SourceFile & {
    parseDiagnostics?: readonly ts.Diagnostic[];
  };
  return parseDiagnostics !== undefined && parseDiagnostics.length > 0;
}

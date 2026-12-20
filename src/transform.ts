import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { MANUAL_HINTS, RULES, type Gen, type Kind } from './mappings.js';

export interface CallReport {
  file: string;
  line: number;
  column: number;
  fn: string;
  status: 'converted' | 'skipped';
  reason?: string;
  note?: string;
  before: string;
  after?: string;
}

export interface FileResult {
  file: string;
  before: string;
  after: string;
}

export interface RunResult {
  calls: CallReport[];
  files: FileResult[];
  /** Files that import date-fns. */
  filesWithDateFns: number;
}

export interface RunOptions {
  /** Project root (tsconfig lookup and relative paths). */
  cwd?: string;
  /** Explicit tsconfig path. */
  project?: string;
  /** Limit to these files/directories (default: every project file under cwd). */
  paths?: string[];
}

const KINDS: Kind[] = ['PlainDate', 'PlainDateTime', 'ZonedDateTime', 'Instant', 'PlainTime'];
const SOURCE_EXT = /\.(m|c)?(t|j)sx?$/;

function isDateFnsModule(spec: string): string | undefined | true {
  if (spec === 'date-fns') return true;
  const m = /^date-fns\/([A-Za-z]+)(?:\/index(?:\.js)?)?$/.exec(spec);
  if (m && m[1] !== 'fp' && m[1] !== 'locale') return m[1];
  return undefined;
}

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.') || name === 'dist' || name === 'build' || name === 'coverage') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (SOURCE_EXT.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
}

function projectConfig(opts: RunOptions): { options: ts.CompilerOptions; fileNames: string[]; root: string } {
  const root = resolve(opts.cwd ?? '.');
  const configPath = opts.project ? resolve(root, opts.project) : ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
  let options: ts.CompilerOptions;
  let fileNames: string[];
  // Only use a tsconfig that belongs to this directory (findConfigFile also searches parent folders).
  if (configPath && existsSync(configPath) && (opts.project || resolve(dirname(configPath)) === root)) {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath));
    options = parsed.options;
    fileNames = parsed.fileNames;
  } else {
    options = { allowJs: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve };
    fileNames = [];
    walk(root, fileNames);
  }
  // Make sure Temporal types resolve whatever the project's lib setting is.
  const lib = options.lib ?? ['lib.esnext.full.d.ts'];
  if (!lib.some((l) => /esnext(\.temporal|\.full)?\.d\.ts$/i.test(l))) lib.push('lib.esnext.temporal.d.ts');
  options = { ...options, lib, noEmit: true, skipLibCheck: true };
  return { options, fileNames, root };
}

/** A compiler host that serves rewritten file contents from memory. */
function hostWith(options: ts.CompilerOptions, overrides: Map<string, string>): ts.CompilerHost {
  const host = ts.createCompilerHost(options, true);
  const readFile = host.readFile.bind(host);
  host.readFile = (f) => overrides.get(resolve(f)) ?? readFile(f);
  return host;
}

function isPure(node: ts.Expression): boolean {
  if (ts.isIdentifier(node) || node.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isPropertyAccessExpression(node)) return isPure(node.expression);
  if (ts.isParenthesizedExpression(node)) return isPure(node.expression);
  return false;
}

function isPrimary(node: ts.Expression): boolean {
  return (
    ts.isIdentifier(node) ||
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isCallExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isArrayLiteralExpression(node) ||
    node.kind === ts.SyntaxKind.ThisKeyword ||
    ts.isNonNullExpression(node)
  );
}

class FileTransformer {
  private cache = new Map<ts.Node, Gen | null>();
  readonly calls: CallReport[] = [];
  /** localName → date-fns function, for named/default imports. */
  private fnBySymbol = new Map<ts.Symbol, string>();
  private namespaces = new Set<ts.Symbol>();
  readonly importSpecifiers: Array<{ decl: ts.ImportDeclaration; symbol: ts.Symbol; node: ts.Node }> = [];
  readonly converted = new Set<ts.CallExpression>();

  constructor(
    private sf: ts.SourceFile,
    private checker: ts.TypeChecker,
    private rel: string,
  ) {
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.importClause) continue;
      const mod = isDateFnsModule(st.moduleSpecifier.text);
      if (!mod) continue;
      const clause = st.importClause;
      if (clause.name && typeof mod === 'string') this.register(st, clause.name, mod);
      const nb = clause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) {
        const s = checker.getSymbolAtLocation(nb.name);
        if (s) {
          this.namespaces.add(s);
          this.importSpecifiers.push({ decl: st, symbol: s, node: nb });
        }
      } else if (nb) {
        for (const el of nb.elements) this.register(st, el.name, (el.propertyName ?? el.name).text, el);
      }
    }
  }

  get importsDateFns() {
    return this.fnBySymbol.size > 0 || this.namespaces.size > 0;
  }

  private register(decl: ts.ImportDeclaration, name: ts.Identifier, fn: string, node: ts.Node = name) {
    const s = this.checker.getSymbolAtLocation(name);
    if (!s) return;
    this.fnBySymbol.set(s, fn);
    this.importSpecifiers.push({ decl, symbol: s, node });
  }

  /** Which date-fns function this call invokes, if any. */
  fnOf(call: ts.CallExpression): string | undefined {
    const callee = call.expression;
    if (ts.isIdentifier(callee)) {
      const s = this.checker.getSymbolAtLocation(callee);
      return s ? this.fnBySymbol.get(s) : undefined;
    }
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
      const s = this.checker.getSymbolAtLocation(callee.expression);
      if (s && this.namespaces.has(s)) return callee.name.text;
    }
    return undefined;
  }

  private kindOfType(type: ts.Type): Kind | undefined {
    const sym = type.getSymbol() ?? type.aliasSymbol;
    if (!sym) return undefined;
    const fq = this.checker.getFullyQualifiedName(sym);
    const m = /(?:^|\.)Temporal\.(\w+)$/.exec(fq);
    return m && KINDS.includes(m[1] as Kind) ? (m[1] as Kind) : undefined;
  }

  private gen(node: ts.Expression): Gen {
    let inner = node;
    while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
    if (ts.isCallExpression(inner) && this.fnOf(inner)) {
      const g = this.convert(inner);
      if (g) return g;
    }
    return {
      text: this.render(node),
      kind: this.kindOfType(this.checker.getTypeAtLocation(node)),
      primary: isPrimary(node),
      pure: isPure(node),
    };
  }

  /** Source text of a node with every convertible date-fns call inside it replaced. */
  render(node: ts.Node): string {
    const start = node.getStart(this.sf);
    const text = this.sf.text.slice(start, node.end);
    const edits: Array<[number, number, string]> = [];
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && this.fnOf(n)) {
        const g = this.convert(n);
        if (g) {
          edits.push([n.getStart(this.sf) - start, n.end - start, g.text]);
          return;
        }
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(node, visit);
    let out = text;
    for (const [s, e, t] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + t + out.slice(e);
    return out;
  }

  convert(call: ts.CallExpression): Gen | null {
    if (this.cache.has(call)) return this.cache.get(call)!;
    this.cache.set(call, null); // guard against cycles
    const fn = this.fnOf(call)!;
    const result = this.tryConvert(call, fn);
    const pos = this.sf.getLineAndCharacterOfPosition(call.getStart(this.sf));
    const report: CallReport = { file: this.rel, line: pos.line + 1, column: pos.character + 1, fn, status: result.gen ? 'converted' : 'skipped', before: call.getText(this.sf) };
    if (result.gen) {
      report.after = result.gen.text;
      if (result.note) report.note = result.note;
      this.converted.add(call);
    } else report.reason = result.reason;
    this.calls.push(report);
    this.cache.set(call, result.gen ?? null);
    return result.gen ?? null;
  }

  private tryConvert(call: ts.CallExpression, fn: string): { gen?: Gen; reason?: string; note?: string } {
    const rule = RULES[fn];
    if (!rule) return { reason: MANUAL_HINTS[fn] ? `manual: ${MANUAL_HINTS[fn]}` : 'no Temporal mapping for this function' };
    if (call.arguments.some((a) => ts.isSpreadElement(a))) return { reason: 'spread arguments' };
    if (call.arguments.length > rule.arity) return { reason: 'has an options argument; migrate by hand' };
    if (call.arguments.length < rule.arity) return { reason: 'missing arguments' };
    const args = call.arguments.map((a) => this.gen(a));
    const kinds = rule.dates.map((i) => args[i].kind);
    const kind = kinds[0];
    if (!kind) {
      const t = this.checker.typeToString(this.checker.getTypeAtLocation(call.arguments[rule.dates[0]]));
      return { reason: `argument is ${t}, not a Temporal type (convert the value to Temporal first)` };
    }
    if (kinds.some((k) => k !== kind)) return { reason: `arguments mix ${[...new Set(kinds.map((k) => k ?? 'non-Temporal'))].join(' and ')}` };
    if (!rule.kinds.includes(kind)) return { reason: `${fn} has no ${kind} equivalent (supported: ${rule.kinds.join(', ')})` };
    const built = rule.build(args, kind);
    if (typeof built === 'string') return { reason: built };
    return { gen: built, note: typeof rule.note === 'function' ? rule.note(kind) : rule.note };
  }
}

function lineRange(text: string, start: number, end: number): [number, number] {
  let s = start;
  while (s > 0 && (text[s - 1] === ' ' || text[s - 1] === '\t')) s--;
  let e = end;
  while (e < text.length && (text[e] === ' ' || text[e] === '\t')) e++;
  if (text[e] === '\r') e++;
  if (text[e] === '\n') e++;
  return [s, e];
}

/** Remove date-fns import specifiers that have no references left. Runs on the final text. */
function pruneImports(sf: ts.SourceFile, checker: ts.TypeChecker, t: FileTransformer): string {
  const used = new Set<ts.Symbol>();
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && !ts.isImportSpecifier(n.parent) && !ts.isImportClause(n.parent) && !ts.isNamespaceImport(n.parent)) {
      const s = checker.getSymbolAtLocation(n);
      if (s) used.add(s);
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(sf, visit);

  const removeByDecl = new Map<ts.ImportDeclaration, Set<ts.Node>>();
  for (const spec of t.importSpecifiers) {
    if (used.has(spec.symbol)) continue;
    if (!removeByDecl.has(spec.decl)) removeByDecl.set(spec.decl, new Set());
    removeByDecl.get(spec.decl)!.add(spec.node);
  }
  const text = sf.text;
  const edits: Array<[number, number, string]> = [];
  for (const [decl, removed] of removeByDecl) {
    const clause = decl.importClause!;
    const keepDefault = clause.name && !removed.has(clause.name) ? clause.name.text : undefined;
    const nb = clause.namedBindings;
    const keepNamed = nb && ts.isNamedImports(nb) ? nb.elements.filter((el) => !removed.has(el)).map((el) => el.getText(sf)) : [];
    const keepNs = nb && ts.isNamespaceImport(nb) && !removed.has(nb) ? nb.getText(sf) : undefined;
    if (!keepDefault && keepNamed.length === 0 && !keepNs) {
      let [s, e] = lineRange(text, decl.getStart(sf), decl.end);
      // Don't leave a blank line at the top of the file, or a double blank line.
      const prevBlank = s === 0 || /\n\s*\n$/.test(text.slice(Math.max(0, s - 4), s)) || /^\s*$/.test(text.slice(0, s));
      const next = /^\r?\n/.exec(text.slice(e));
      if (prevBlank && next) e += next[0].length;
      edits.push([s, e, '']);
    } else {
      const named = keepNs ?? (keepNamed.length ? `{ ${keepNamed.join(', ')} }` : undefined);
      const parts = [keepDefault, named].filter(Boolean).join(', ');
      const semi = decl.getText(sf).trimEnd().endsWith(';') ? ';' : '';
      edits.push([decl.getStart(sf), decl.end, `import ${clause.isTypeOnly ? 'type ' : ''}${parts} from ${decl.moduleSpecifier.getText(sf)}${semi}`]);
    }
  }
  let out = text;
  for (const [s, e, rep] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + rep + out.slice(e);
  return out;
}

const MAX_PASSES = 8;

/**
 * Analyse and rewrite every project file that imports date-fns.
 * Runs repeatedly over the rewritten text so values produced by converted calls
 * (`const a = addDays(d, 1)` → `d.add(...)`) are re-typed as Temporal and their
 * own uses convert in the next pass. Nothing is written to disk.
 */
export function run(opts: RunOptions = {}): RunResult {
  const { options, fileNames, root } = projectConfig(opts);
  const filters = (opts.paths ?? []).map((p) => resolve(root, p));
  const overrides = new Map<string, string>();
  const original = new Map<string, string>();
  const converted: CallReport[] = [];
  let skipped: CallReport[] = [];
  let filesWithDateFns = 0;
  let program: ts.Program | undefined;

  const inScope = (sf: ts.SourceFile) => {
    if (sf.isDeclarationFile || sf.fileName.includes('/node_modules/')) return false;
    const abs = resolve(sf.fileName);
    if (!abs.startsWith(root)) return false;
    return !filters.length || filters.some((f) => abs === f || abs.startsWith(f + '/') || abs.startsWith(f + '\\'));
  };

  for (let pass = 0; pass <= MAX_PASSES; pass++) {
    program = ts.createProgram(fileNames, options, hostWith(options, overrides), program);
    const checker = program.getTypeChecker();
    let changed = false;
    skipped = [];
    filesWithDateFns = 0;
    for (const sf of program.getSourceFiles()) {
      if (!inScope(sf)) continue;
      const abs = resolve(sf.fileName);
      const rel = relative(root, abs).split('\\').join('/');
      const t = new FileTransformer(sf, checker, rel);
      if (!t.importsDateFns) continue;
      filesWithDateFns++;
      if (!original.has(abs)) original.set(abs, sf.text);
      const body = t.render(sf);
      // Report calls not reached by render (none in practice, but keeps reports complete).
      const collect = (n: ts.Node) => {
        if (ts.isCallExpression(n) && t.fnOf(n)) t.convert(n);
        ts.forEachChild(n, collect);
      };
      collect(sf);
      const text = sf.text.slice(0, sf.getStart(sf)) + body + sf.text.slice(sf.end);
      for (const c of t.calls) (c.status === 'converted' ? converted : skipped).push(c);
      if (text !== sf.text) {
        overrides.set(abs, text);
        changed = true;
      } else if (t.importSpecifiers.length) {
        // Final pass for this file: drop imports that are no longer referenced.
        const pruned = pruneImports(sf, checker, t);
        if (pruned !== sf.text) overrides.set(abs, pruned);
      }
    }
    if (!changed) break;
  }

  const files: FileResult[] = [];
  for (const [abs, after] of overrides) {
    const before = original.get(abs)!;
    if (after !== before) files.push({ file: relative(root, abs).split('\\').join('/'), before, after });
  }
  const order = (a: CallReport, b: CallReport) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column;
  return { calls: [...converted.sort(order), ...skipped.sort(order)], files: files.sort((a, b) => a.file.localeCompare(b.file)), filesWithDateFns };
}

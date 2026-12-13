// Reads STRINGS = { en, es } out of the app's i18n module by parsing it with the
// TypeScript compiler. Nothing in the scanned repository is imported or run: the
// scanner may hold a service key in account mode, and repository code must never
// run with it.
import ts from "typescript";

export type Shape =
  | { kind: "string"; text: string }
  | { kind: "function" }
  | { kind: "computed"; text: string }
  | { kind: "array"; items: Shape[] }
  | { kind: "object"; props: Map<string, Shape> }
  | { kind: "other"; text: string };

const unwrap = (e: ts.Expression): ts.Expression => {
  while (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
  return e;
};

/** Finds STRINGS and gives the shape of its en and es values, or says why it couldn't. */
export function readStrings(source: string, fileName = "i18n.ts"): { en?: Shape; es?: Shape; error?: string } {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const consts = new Map<string, ts.Expression>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) consts.set(d.name.text, d.initializer);
  }
  const top = consts.get("STRINGS");
  if (!top) return { error: "no top-level STRINGS declaration" };
  const seen = new Set<string>();
  const resolve = (e: ts.Expression): ts.Expression => {
    e = unwrap(e);
    while (ts.isIdentifier(e) && consts.has(e.text) && !seen.has(e.text)) { seen.add(e.text); e = unwrap(consts.get(e.text)!); }
    return e;
  };
  const shape = (e: ts.Expression, depth = 0): Shape => {
    e = resolve(e);
    if (depth > 40) return { kind: "other", text: "too deep" };
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return { kind: "string", text: e.text };
    if (ts.isTemplateExpression(e)) return { kind: "string", text: e.getText(sf) };
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return { kind: "function" };
    if (ts.isCallExpression(e)) return { kind: "computed", text: e.expression.getText(sf) };
    if (ts.isArrayLiteralExpression(e)) return { kind: "array", items: e.elements.map(x => shape(x, depth + 1)) };
    if (ts.isObjectLiteralExpression(e)) {
      const props = new Map<string, Shape>();
      for (const p of e.properties) {
        const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name)) ? p.name.text : p.name?.getText(sf);
        if (ts.isPropertyAssignment(p) && name) props.set(name, shape(p.initializer, depth + 1));
        else if (ts.isShorthandPropertyAssignment(p)) props.set(p.name.text, shape(p.name, depth + 1));
        else if ((ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p)) && name) props.set(name, { kind: "function" });
      }
      return { kind: "object", props };
    }
    return { kind: "other", text: e.getText(sf).slice(0, 60) };
  };
  const s = shape(top);
  if (s.kind !== "object") return { error: "STRINGS is not an object literal" };
  const en = s.props.get("en"), es = s.props.get("es");
  if (!en || !es) return { error: "STRINGS has no en and es" };
  return { en, es };
}

/** Paths where Spanish is missing or differs in kind, and strings left in English. */
export function compareStrings(en: Shape, es: Shape): { missing: string[]; same: string[] } {
  const missing: string[] = [], same: string[] = [];
  const walk = (a: Shape, b: Shape | undefined, p: string) => {
    if (!b) { missing.push(p); return; }
    if (a.kind === "string") {
      if (b.kind !== "string" || !b.text.trim()) missing.push(p);
      else if (a.text === b.text && /[a-z]{4,}/i.test(a.text)) same.push(p);
      return;
    }
    if (a.kind === "object") {
      if (b.kind !== "object") { missing.push(p); return; }
      for (const [k, v] of a.props) walk(v, b.props.get(k), p ? `${p}.${k}` : k);
      return;
    }
    if (a.kind === "array") {
      if (b.kind !== "array" || b.items.length !== a.items.length) { missing.push(p); return; }
      a.items.forEach((v, i) => walk(v, b.items[i], `${p}[${i}]`));
      return;
    }
    if (a.kind === "function" || a.kind === "computed") { if (b.kind !== "function" && b.kind !== "computed") missing.push(p); return; }
  };
  walk(en, es, "");
  return { missing, same };
}

import ts from "typescript";

/** The `modules` list of src/modules/index.ts: the classes in it. undefined: the file does not have it. */
export function modulesList(text: string): { names: string[]; start: number; end: number; last?: number } | undefined {
  const sf = ts.createSourceFile("index.ts", text, ts.ScriptTarget.ES2023, true);
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== "modules" || !d.initializer || !ts.isArrayLiteralExpression(d.initializer)) continue;
      const items = d.initializer.elements;
      return { names: items.map((e) => e.getText()), start: d.initializer.getStart() + 1, end: d.initializer.getEnd() - 1, ...(items.length ? { last: items[items.length - 1]!.getEnd() } : {}) };
    }
  }
  return undefined;
}

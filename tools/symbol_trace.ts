import ts from "typescript";

export interface ResolvedCallTarget {
  readonly symbol: ts.Symbol | undefined;
  readonly receiverType: ts.Type | undefined;
  readonly propertyName: string | undefined;
}

const CALL_PROXY_METHODS = new Set(["call", "apply", "bind"]);

export function getNodeLocation(
  sf: ts.SourceFile,
  node: ts.Node,
): { line: number; col: number } {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { line: pos.line + 1, col: pos.character + 1 };
}

export function unwrapAliasedSymbol(
  checker: ts.TypeChecker,
  symbol: ts.Symbol | undefined,
): ts.Symbol | undefined {
  let current = symbol;
  const seen = new Set<ts.Symbol>();
  while (
    current &&
    (current.flags & ts.SymbolFlags.Alias) !== 0 &&
    !seen.has(current)
  ) {
    seen.add(current);
    current = checker.getAliasedSymbol(current);
  }
  return current;
}

export function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur)
    ) {
      cur = cur.expression;
    } else if (
      ts.isBinaryExpression(cur) &&
      cur.operatorToken.kind === ts.SyntaxKind.CommaToken
    ) {
      cur = cur.right;
    } else {
      return cur;
    }
  }
}

export function isNodeProcessExpr(
  checker: ts.TypeChecker | null,
  expr: ts.Expression,
): boolean {
  const cur = unwrapExpr(expr);
  if (ts.isIdentifier(cur) && cur.text === "process") return true;
  if (!checker) return false;
  const type = checker.getTypeAtLocation(cur);
  const sym = unwrapAliasedSymbol(
    checker,
    type.getSymbol() ?? type.aliasSymbol,
  );
  if (!sym) return false;
  if (sym.getName() !== "Process") return false;
  return (sym.getDeclarations() ?? []).some((d) =>
    d.getSourceFile().fileName.replace(/\\/g, "/").includes("/@types/node/"),
  );
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  return undefined;
}

function getStringAccessName(expr: ts.Expression): string | undefined {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return undefined;
}

function followPropInitializer(
  checker: ts.TypeChecker,
  sym: ts.Symbol | undefined,
  seen: Set<ts.Symbol>,
): ResolvedCallTarget | null {
  if (!sym || seen.has(sym)) return null;
  const decl = sym.valueDeclaration;
  if (!decl) return null;
  if (ts.isPropertyAssignment(decl)) {
    seen.add(sym);
    return traceTarget(checker, decl.initializer, seen);
  }
  if (ts.isShorthandPropertyAssignment(decl)) {
    seen.add(sym);
    return traceTarget(checker, decl.name, seen);
  }
  return null;
}

function resolveBindingElement(
  checker: ts.TypeChecker,
  decl: ts.BindingElement,
  seen: Set<ts.Symbol>,
): ResolvedCallTarget {
  const propName = decl.propertyName
    ? propertyNameText(decl.propertyName)
    : ts.isIdentifier(decl.name)
      ? decl.name.text
      : undefined;
  const pattern = decl.parent;
  const varDecl =
    pattern && ts.isObjectBindingPattern(pattern) ? pattern.parent : undefined;
  if (
    !propName ||
    !varDecl ||
    !ts.isVariableDeclaration(varDecl) ||
    !varDecl.initializer
  ) {
    return {
      symbol: undefined,
      receiverType: undefined,
      propertyName: propName,
    };
  }
  const receiverType = checker.getTypeAtLocation(
    unwrapExpr(varDecl.initializer),
  );
  const sym = unwrapAliasedSymbol(checker, receiverType.getProperty(propName));
  const followed = followPropInitializer(checker, sym, seen);
  if (followed) return followed;
  return { symbol: sym, receiverType, propertyName: propName };
}

function resolveIdentifierTarget(
  checker: ts.TypeChecker,
  expr: ts.Identifier,
  seen: Set<ts.Symbol>,
): ResolvedCallTarget {
  const sym = unwrapAliasedSymbol(checker, checker.getSymbolAtLocation(expr));
  if (!sym || seen.has(sym)) {
    return {
      symbol: sym,
      receiverType: undefined,
      propertyName: sym?.getName() ?? expr.text,
    };
  }
  const decl = sym.valueDeclaration ?? sym.declarations?.[0];
  if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
    seen.add(sym);
    const traced = traceTarget(checker, decl.initializer, seen);
    if (traced.symbol || traced.receiverType) return traced;
  }
  if (decl && ts.isBindingElement(decl)) {
    seen.add(sym);
    return resolveBindingElement(checker, decl, seen);
  }
  return { symbol: sym, receiverType: undefined, propertyName: sym.getName() };
}

function traceMemberAccess(
  checker: ts.TypeChecker,
  receiver: ts.Expression,
  propName: string,
  symNode: ts.Node | undefined,
  seen: Set<ts.Symbol>,
): ResolvedCallTarget {
  if (CALL_PROXY_METHODS.has(propName)) {
    return traceTarget(checker, receiver, seen);
  }
  const receiverType = checker.getTypeAtLocation(receiver);
  const rawSym = symNode
    ? checker.getSymbolAtLocation(symNode)
    : receiverType.getProperty(propName);
  const sym = unwrapAliasedSymbol(
    checker,
    rawSym ?? receiverType.getProperty(propName),
  );
  const followed = followPropInitializer(checker, sym, seen);
  if (followed) return followed;
  return { symbol: sym, receiverType, propertyName: propName };
}

function traceBindCall(
  checker: ts.TypeChecker,
  call: ts.CallExpression,
  seen: Set<ts.Symbol>,
): ResolvedCallTarget | null {
  const callee = unwrapExpr(call.expression);
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "bind") {
    return traceTarget(checker, callee.expression, seen);
  }
  if (
    ts.isElementAccessExpression(callee) &&
    getStringAccessName(callee.argumentExpression) === "bind"
  ) {
    return traceTarget(checker, callee.expression, seen);
  }
  return null;
}

function traceTarget(
  checker: ts.TypeChecker,
  expr: ts.Expression,
  seen: Set<ts.Symbol>,
): ResolvedCallTarget {
  const cur = unwrapExpr(expr);
  if (ts.isIdentifier(cur)) return resolveIdentifierTarget(checker, cur, seen);
  if (ts.isCallExpression(cur)) {
    const bound = traceBindCall(checker, cur, seen);
    if (bound) return bound;
  }
  if (ts.isPropertyAccessExpression(cur)) {
    return traceMemberAccess(
      checker,
      cur.expression,
      cur.name.text,
      cur.name,
      seen,
    );
  }
  if (ts.isElementAccessExpression(cur)) {
    const propName = getStringAccessName(cur.argumentExpression);
    if (propName) {
      return traceMemberAccess(
        checker,
        cur.expression,
        propName,
        undefined,
        seen,
      );
    }
  }
  return {
    symbol: undefined,
    receiverType: undefined,
    propertyName: undefined,
  };
}

export function resolveCallTarget(
  checker: ts.TypeChecker,
  expr: ts.Expression,
): ResolvedCallTarget {
  return traceTarget(checker, expr, new Set<ts.Symbol>());
}

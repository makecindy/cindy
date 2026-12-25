import path from "node:path";

const READ_CALLS = new Set(
	["readFile", "readdir", "opendir", "copyFile", "cp", "glob"]
		.flatMap((name) => [name, `${name}Sync`])
		.concat("createReadStream", "openSync"),
);
const DIRECTORY_CALLS = /^(?:readdir|opendir|cp|glob)(?:Sync)?$/;
const PATH_CHECK_CALLS = /^(?:exists|l?stat|access)(?:Sync)?$|^createRequire$/;
const JOIN_CALLS = new Set(["join", "resolve"]);
const SAME_PATH_CALLS = new Set([
	"fileURLToPath",
	"pathToFileURL",
	"normalize",
	"realpath",
	"realpathSync",
	"toString",
	"String",
]);
const ITERATION_CALLS = new Set(["map", "flatMap", "forEach"]);
const OUTSIDE_CALLS = new Set(["tmpdir", "homedir", "mkdtemp", "mkdtempSync"]);
const ANCHOR_RE = /\b__(?:dirname|filename)\b|\bimport\.meta\b|\bprocess\.cwd\b/;
const READ_RE = new RegExp(`\\b(?:${[...READ_CALLS].join("|")})\\b`);
const REPO_LITERAL_RE = /['"`](?:\.\/)?(?:src|apps)\//;
const MAX_VALUES = 200;
const MAX_TEXT_LENGTH = 4_096;
const MAX_EVALUATIONS = 100_000;

const UNKNOWN = { kind: "unknown" };
const OUTSIDE = { kind: "outside" };
const UNRESOLVED = { kind: "unresolved" };

export function mayReadRepoFiles(source) {
	return READ_RE.test(source) || ANCHOR_RE.test(source) || REPO_LITERAL_RE.test(source);
}

function resolveFrom(base, segment) {
	const relative = segment.replaceAll("\\", "/");
	const joined = path.posix.isAbsolute(relative)
		? "../"
		: path.posix.normalize(path.posix.join(base, relative)).replace(/\/$/, "");
	if (joined.startsWith("..")) return OUTSIDE;
	return {
		kind: "path",
		value: joined === "." ? "" : joined,
		directory: /(?:^|\/)\.{0,2}$/.test(relative),
	};
}

function appendSegment(left, right) {
	if (left.kind === "outside" || right.kind === "outside") return OUTSIDE;
	if (left.kind === "dynamic") return left;
	if (right.kind === "path" || right.kind === "dynamic") return right;
	if (left.kind === "path") {
		if (right.kind === "text") return resolveFrom(left.value, right.value);
		const base = right.kind === "prefix" ? resolveFrom(left.value, right.value) : left;
		return base.kind === "path" ? { kind: "dynamic", base: base.value } : base;
	}
	if (left.kind === "text") {
		if (right.kind === "text" || right.kind === "prefix") {
			return { kind: right.kind, value: path.posix.join(left.value, right.value) };
		}
		return { kind: "prefix", value: `${left.value}/` };
	}
	return left;
}

function joinSegment(left, right) {
	return appendSegment(left, right.kind === "text" && right.value ? { ...right, value: `./${right.value}` } : right);
}

function concatenate(left, right) {
	if (left.kind === "outside" || right.kind === "outside") return OUTSIDE;
	if (left.kind === "text" && left.value === "") return right;
	if (left.kind === "path") {
		if (right.kind === "text") return resolveFrom("", left.value + right.value);
		return { kind: "dynamic", base: left.value };
	}
	if (left.kind === "text") {
		if (right.kind === "text") return { kind: "text", value: left.value + right.value };
		return { kind: "prefix", value: left.value.slice(0, left.value.lastIndexOf("/") + 1) };
	}
	return left;
}

function unique(values) {
	return [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];
}

function combine(lists, merge) {
	let values = lists[0] ?? [UNKNOWN];
	for (const list of lists.slice(1)) {
		const merged = new Map();
		for (const left of values) {
			for (const right of list) {
				const value = merge(left, right);
				merged.set(JSON.stringify(value), value);
				if (merged.size > MAX_VALUES) return [UNRESOLVED];
			}
		}
		values = [...merged.values()];
	}
	return values;
}

export function analyzeStaticFileReads({ ts, file, source, cwd }) {
	const scriptKind = /x$/.test(file)
		? ts.ScriptKind.TSX
		: /\.[cm]?js$/.test(file)
			? ts.ScriptKind.JS
			: ts.ScriptKind.TS;
	const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind);
	const scopes = new Map();
	const declaredNames = new Set();
	const assignments = new Map();
	const references = new Map();
	const identifiers = new Map();
	const declarations = [];
	const expressions = [];

	const push = (map, key, value) => {
		if (!map.has(key)) map.set(key, []);
		map.get(key).push(value);
	};
	const isFunction = (node) => ts.isFunctionLike(node) && Boolean(node.body);
	const isBlockScope = (node) =>
		ts.isBlock(node) || ts.isCaseBlock(node) || ts.isIterationStatement(node, false) || ts.isCatchClause(node);
	const isScope = (node) => ts.isSourceFile(node) || isFunction(node) || isBlockScope(node);
	const scopeOf = (node, functionOnly = false) => {
		let current = node;
		while (current && !(functionOnly ? ts.isSourceFile(current) || isFunction(current) : isScope(current))) {
			current = current.parent;
		}
		return current;
	};
	const declare = (scope, name, declaration) => {
		if (!ts.isIdentifier(name)) {
			for (const element of name.elements) {
				if (ts.isBindingElement(element)) declare(scope, element.name, element);
			}
			return;
		}
		declaredNames.add(name.text);
		if (!scopes.has(scope)) scopes.set(scope, new Map());
		scopes.get(scope).set(name.text, declaration);
	};
	const lookup = (identifier) => {
		if (!declaredNames.has(identifier.text)) return null;
		for (let scope = scopeOf(identifier); scope; scope = scopeOf(scope.parent)) {
			const declaration = scopes.get(scope)?.get(identifier.text);
			if (declaration) return declaration;
		}
		return null;
	};
	const unwrap = (node) => {
		let current = node;
		while (
			ts.isParenthesizedExpression(current) ||
			ts.isAsExpression(current) ||
			ts.isNonNullExpression(current) ||
			ts.isSatisfiesExpression(current) ||
			ts.isAwaitExpression(current)
		) {
			current = current.expression;
		}
		return current;
	};

	const collect = (node) => {
		if (ts.isIdentifier(node)) {
			if (!(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) push(identifiers, node.text, node);
		} else if (
			ts.isVariableDeclaration(node) ||
			ts.isParameter(node) ||
			ts.isFunctionDeclaration(node) ||
			ts.isImportClause(node) ||
			ts.isNamespaceImport(node) ||
			ts.isImportSpecifier(node)
		) {
			declarations.push(node);
		} else if (
			ts.isCallExpression(node) ||
			ts.isNewExpression(node) ||
			ts.isBinaryExpression(node) ||
			ts.isPropertyAccessExpression(node) ||
			ts.isStringLiteral(node) ||
			ts.isNoSubstitutionTemplateLiteral(node)
		) {
			expressions.push(node);
		}
		ts.forEachChild(node, collect);
	};
	collect(sourceFile);

	for (const node of declarations) {
		if (ts.isVariableDeclaration(node)) {
			const blockScoped = ts.isCatchClause(node.parent) || (node.parent.flags & ts.NodeFlags.BlockScoped) !== 0;
			declare(scopeOf(node, !blockScoped), node.name, node);
		} else if (ts.isParameter(node) && isFunction(node.parent)) {
			declare(node.parent, node.name, node);
		} else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
			declare(scopeOf(node.parent), node.name, node);
		} else if ((ts.isImportClause(node) && node.name) || ts.isNamespaceImport(node) || ts.isImportSpecifier(node)) {
			declare(sourceFile, node.name, node);
		}
	}
	const referencesOf = (declaration) => {
		if (!references.has(declaration)) {
			const named = identifiers.get(declaration.name.text) ?? [];
			references.set(
				declaration,
				named.filter((node) => node !== declaration.name && lookup(node) === declaration),
			);
		}
		return references.get(declaration);
	};
	for (const node of expressions) {
		if (
			ts.isBinaryExpression(node) &&
			ts.isAssignmentOperator(node.operatorToken.kind) &&
			ts.isIdentifier(node.left)
		) {
			push(assignments, lookup(node.left), node);
		}
	}

	const calleeName = (callee, depth = 0) => {
		const node = unwrap(callee);
		if (ts.isPropertyAccessExpression(node)) return ts.isMetaProperty(node.expression) ? null : node.name.text;
		if (!ts.isIdentifier(node) || depth > 5) return null;
		const declaration = lookup(node);
		if (!declaration) return node.text;
		if (ts.isImportSpecifier(declaration) || ts.isBindingElement(declaration)) {
			return (declaration.propertyName ?? declaration.name).text ?? null;
		}
		return ts.isVariableDeclaration(declaration) && declaration.initializer
			? calleeName(declaration.initializer, depth + 1)
			: null;
	};
	const functionOf = (callee) => {
		const node = unwrap(callee);
		const declaration = ts.isIdentifier(node) ? lookup(node) : null;
		if (!declaration) return null;
		if (ts.isFunctionDeclaration(declaration)) return declaration;
		const initializer =
			ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrap(declaration.initializer) : null;
		return initializer && isFunction(initializer) ? initializer : null;
	};
	const returnsOf = (fn) => {
		if (!ts.isBlock(fn.body)) return [fn.body];
		const result = [];
		const visit = (node) => {
			if (ts.isFunctionLike(node)) return;
			if (ts.isReturnStatement(node) && node.expression) result.push(node.expression);
			ts.forEachChild(node, visit);
		};
		ts.forEachChild(fn.body, visit);
		return result;
	};
	const isRelativeImport = (declaration) => {
		let current = declaration;
		while (!ts.isImportDeclaration(current)) current = current.parent;
		return /^(?:\.|@\/)/.test(current.moduleSpecifier.text);
	};

	const active = new Set();
	const evaluated = new Map();
	let cycles = 0;
	let evaluations = 0;
	const evaluate = (input) => {
		const node = unwrap(input);
		if (evaluated.has(node)) return evaluated.get(node);
		evaluations += 1;
		if (active.has(node) || evaluations > MAX_EVALUATIONS) {
			cycles += 1;
			return [UNKNOWN];
		}
		const cyclesBefore = cycles;
		active.add(node);
		let values = unique(evaluateNode(node));
		if (values.length > MAX_VALUES || values.some(({ value }) => value?.length > MAX_TEXT_LENGTH)) values = [UNRESOLVED];
		active.delete(node);
		if (cycles === cyclesBefore) evaluated.set(node, values);
		return values;
	};
	const isExported = (statement) => statement.modifiers?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword);
	const ignoresArray = (callback) =>
		ts.isArrowFunction(callback) &&
		callback.parameters.length < 3 &&
		callback.parameters.every((parameter) => !parameter.dotDotDotToken);
	const onlyReadsArray = (reference) => {
		const { parent } = reference;
		if (!ts.isPropertyAccessExpression(parent)) {
			return ts.isSpreadElement(parent) || (ts.isForOfStatement(parent) && parent.expression === reference);
		}
		if (!ts.isCallExpression(parent.parent) || parent.parent.expression !== parent) return false;
		if (parent.name.text === "join") return true;
		return ITERATION_CALLS.has(parent.name.text) && parent.parent.arguments.every(ignoresArray);
	};
	const arrayElementsOf = (list) => {
		const node = unwrap(list);
		if (ts.isArrayLiteralExpression(node)) return [...node.elements];
		const declaration = ts.isIdentifier(node) ? lookup(node) : null;
		if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return null;
		const array = unwrap(declaration.initializer);
		if (!ts.isArrayLiteralExpression(array)) return null;
		if (isExported(declaration.parent.parent) || !referencesOf(declaration).every(onlyReadsArray)) return null;
		return [...array.elements];
	};
	const evaluateItem = (item) => evaluate(ts.isSpreadElement(item) ? item.expression : item);
	const evaluateElements = (list) => arrayElementsOf(list)?.flatMap(evaluateItem) ?? evaluate(list);
	const evaluateParameter = (parameter) => {
		const fn = parameter.parent;
		const iteration = ts.isCallExpression(fn.parent) ? unwrap(fn.parent.expression) : null;
		if (
			iteration &&
			ts.isPropertyAccessExpression(iteration) &&
			ITERATION_CALLS.has(iteration.name.text) &&
			fn.parent.arguments[0] === fn &&
			fn.parameters[0] === parameter
		) {
			return evaluateElements(iteration.expression);
		}
		const holder = ts.isFunctionDeclaration(fn) ? fn : fn.parent;
		const named = ts.isFunctionDeclaration(holder) || (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name));
		const statement = ts.isVariableDeclaration(holder) ? holder.parent.parent : holder;
		if (!named || isExported(statement) || parameter.dotDotDotToken) return [UNKNOWN];
		const index = fn.parameters.indexOf(parameter);
		return [
			...(parameter.initializer ? evaluate(parameter.initializer) : []),
			...referencesOf(holder).flatMap((reference) => {
				const call = reference.parent;
				if (!ts.isCallExpression(call) || call.expression !== reference) return [UNKNOWN];
				if (call.arguments.slice(0, index + 1).some((argument) => ts.isSpreadElement(argument))) return [UNKNOWN];
				return call.arguments[index] ? evaluate(call.arguments[index]) : [];
			}),
		];
	};
	const evaluateIdentifier = (node) => {
		const declaration = lookup(node);
		if (!declaration) {
			if (node.text === "__dirname") return [resolveFrom(path.posix.dirname(file), ".")];
			return [node.text === "__filename" ? resolveFrom("", file) : UNKNOWN];
		}
		if (ts.isImportClause(declaration) || ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration)) {
			return [isRelativeImport(declaration) ? UNRESOLVED : UNKNOWN];
		}
		const written = (assignments.get(declaration) ?? []).flatMap((assignment) =>
			assignment.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ? [UNRESOLVED] : evaluate(assignment.right),
		);
		if (ts.isParameter(declaration)) return [...evaluateParameter(declaration), ...written];
		if (ts.isVariableDeclaration(declaration) && ts.isForOfStatement(declaration.parent.parent)) {
			return [...evaluateElements(declaration.parent.parent.expression), ...written];
		}
		if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) {
			return written.length > 0 && ts.isVariableDeclaration(declaration) ? written : [UNKNOWN];
		}
		const initial = evaluate(declaration.initializer);
		return [...(written.length > 0 ? initial.filter((value) => value.value !== "") : initial), ...written];
	};
	const joinArguments = (args, merge = appendSegment) =>
		combine(
			args
				.flatMap((argument) => (ts.isSpreadElement(argument) && arrayElementsOf(argument.expression)) || [argument])
				.map(evaluateItem),
			merge,
		);
	const joinArray = (elements, separator) =>
		combine(
			elements.flatMap((element, index) => (index === 0 ? [evaluateItem(element)] : [separator, evaluateItem(element)])),
			concatenate,
		);
	const dirnameOf = (value) => {
		if (value.kind === "text") return { ...value, value: path.posix.dirname(value.value) };
		return value.kind === "path" ? resolveFrom(path.posix.dirname(value.value), ".") : value;
	};
	const evaluateNode = (node) => {
		if (ts.isIdentifier(node)) return evaluateIdentifier(node);
		if (ts.isArrayLiteralExpression(node)) return [...node.elements.flatMap(evaluateItem), UNRESOLVED];
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			return [{ kind: "text", value: node.text }];
		}
		if (ts.isTemplateExpression(node)) {
			const parts = [[{ kind: "text", value: node.head.text }]];
			for (const span of node.templateSpans) {
				parts.push(evaluate(span.expression), [{ kind: "text", value: span.literal.text }]);
			}
			return combine(parts, concatenate);
		}
		if (ts.isConditionalExpression(node)) return [...evaluate(node.whenTrue), ...evaluate(node.whenFalse)];
		if (ts.isBinaryExpression(node)) {
			const operator = node.operatorToken.kind;
			if (operator === ts.SyntaxKind.PlusToken) {
				return combine([evaluate(node.left), evaluate(node.right)], concatenate);
			}
			if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
				return [...evaluate(node.left), ...evaluate(node.right)];
			}
		}
		if (ts.isPropertyAccessExpression(node)) {
			if (ts.isMetaProperty(node.expression)) {
				if (node.name.text === "dirname") return [resolveFrom(path.posix.dirname(file), ".")];
				if (node.name.text === "url" || node.name.text === "filename") return [resolveFrom("", file)];
			}
			return node.name.text === "href" || node.name.text === "pathname" ? evaluate(node.expression) : [UNKNOWN];
		}
		if (ts.isNewExpression(node) && calleeName(node.expression) === "URL" && node.arguments?.length === 2) {
			const bases = evaluate(node.arguments[1]).map((base) => (base.directory ? base : dirnameOf(base)));
			return combine([bases, evaluate(node.arguments[0])], appendSegment);
		}
		if (ts.isCallExpression(node)) {
			const fn = functionOf(node.expression);
			if (fn) return returnsOf(fn).flatMap(evaluate);
			const name = calleeName(node.expression);
			if (name === "join" && ts.isPropertyAccessExpression(node.expression) && node.arguments.length === 1) {
				const elements = arrayElementsOf(node.expression.expression);
				if (elements) return joinArray(elements, evaluate(node.arguments[0]));
				return [...joinArguments(node.arguments, joinSegment), ...evaluate(node.expression.expression)];
			}
			if (name === "cwd") return [resolveFrom(cwd, ".")];
			if (OUTSIDE_CALLS.has(name)) return [OUTSIDE];
			if (JOIN_CALLS.has(name)) return joinArguments(node.arguments, name === "join" ? joinSegment : appendSegment);
			if (name === "dirname" && node.arguments[0]) return evaluate(node.arguments[0]).map(dirnameOf);
			if (SAME_PATH_CALLS.has(name)) {
				if (node.arguments[0]) return evaluate(node.arguments[0]);
				if (ts.isPropertyAccessExpression(node.expression)) return evaluate(node.expression.expression);
			}
		}
		return [UNKNOWN];
	};

	const isAnchor = (node) =>
		(ts.isIdentifier(node) && /^__(?:dirname|filename)$/.test(node.text) && !lookup(node)) ||
		(ts.isPropertyAccessExpression(node) &&
			ts.isMetaProperty(node.expression) &&
			/^(?:url|dirname|filename)$/.test(node.name.text)) ||
		(ts.isCallExpression(node) && calleeName(node.expression) === "cwd");
	const buildsPath = (node) => {
		if (ts.isNewExpression(node)) return calleeName(node.expression) === "URL";
		const name = ts.isCallExpression(node) ? calleeName(node.expression) : null;
		return JOIN_CALLS.has(name) || SAME_PATH_CALLS.has(name) || /^(?:dirname|basename|relative)$/.test(name);
	};
	const staysPath = (node, parent) =>
		unwrap(parent) !== parent ||
		ts.isTemplateSpan(parent) ||
		ts.isTemplateExpression(parent) ||
		(ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
		(ts.isPropertyAccessExpression(parent) && /^(?:href|pathname)$/.test(parent.name.text)) ||
		(parent.expression !== node && buildsPath(parent));
	const escapes = new Set();
	const followed = new Set();
	const follow = (start) => {
		if (followed.has(start)) return;
		followed.add(start);
		let node = start;
		while (staysPath(node, node.parent)) node = node.parent;
		const parent = node.parent;
		if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
			for (const reference of referencesOf(parent)) follow(reference);
			return;
		}
		if (ts.isCallExpression(parent) && parent.expression !== node) {
			const name = calleeName(parent.expression);
			if (READ_CALLS.has(name) || PATH_CHECK_CALLS.test(name)) return;
			const parameter = functionOf(parent.expression)?.parameters[parent.arguments.indexOf(node)];
			if (parameter && ts.isIdentifier(parameter.name)) {
				for (const reference of referencesOf(parameter)) follow(reference);
				return;
			}
		}
		escapes.add(node);
	};

	const isReadFunction = (node) => READ_CALLS.has(calleeName(node));
	const isAliasOrCall = (start) => {
		let node = start;
		while (unwrap(node.parent) !== node.parent) node = node.parent;
		const { parent } = node;
		if (ts.isCallExpression(parent)) return parent.expression === node;
		if (ts.isShorthandPropertyAssignment(parent)) return false;
		return parent.name === node || parent.propertyName === node || (ts.isVariableDeclaration(parent) && isReadFunction(parent.name));
	};
	const readNames = new Set(READ_CALLS);
	for (const scope of scopes.values()) {
		for (const [name, declaration] of scope) if (isReadFunction(declaration.name)) readNames.add(name);
	}

	const files = new Set();
	const listedDirectories = new Set();
	const dynamicDirectories = new Set();
	const literalPaths = new Set();
	let unresolvedRead = false;
	let unknownRead = [...readNames]
		.flatMap((name) => identifiers.get(name) ?? [])
		.some((node) => isReadFunction(node) && !isAliasOrCall(node));
	for (const name of ["__dirname", "__filename"]) {
		for (const node of identifiers.get(name) ?? []) {
			if (isAnchor(node)) follow(node);
		}
	}
	for (const node of expressions) {
		if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.includes("/")) {
			for (const base of ["", cwd]) {
				const value = resolveFrom(base, node.text);
				if (value.kind === "path") literalPaths.add(value.value);
			}
		}
		if (isAnchor(node)) follow(node);
		if (buildsPath(node)) {
			for (const value of evaluate(node)) {
				if (value.kind === "path") files.add(value.value);
				if (value.kind === "dynamic") dynamicDirectories.add(value.base);
			}
		}
		if (ts.isPropertyAccessExpression(node) ? isReadFunction(node) && !isAliasOrCall(node) : READ_CALLS.has(node.text)) {
			unknownRead = true;
		}
		const name = ts.isCallExpression(node) ? calleeName(node.expression) : null;
		if (!READ_CALLS.has(name) || node.arguments.length === 0) continue;
		const values = joinArguments([node.arguments[0]]);
		const partlyKnown = values.some(({ kind }) => kind !== "unknown" && kind !== "outside");
		for (const raw of values) {
			if (raw.kind === "text" && raw.value === "") continue;
			const value = raw.kind === "text" || raw.kind === "prefix" ? resolveFrom(cwd, raw.value) : raw;
			if (value.kind === "dynamic") dynamicDirectories.add(value.base);
			if (value.kind === "path") {
				files.add(value.value);
				if (/^glob/.test(name)) dynamicDirectories.add(value.value.replace(/\/?[^/]*[*?{[].*$/, ""));
				else if (raw.kind === "prefix") dynamicDirectories.add(value.value);
				else if (DIRECTORY_CALLS.test(name)) listedDirectories.add(value.value);
			}
			if (value.kind === "unknown") unknownRead = true;
			if (value.kind === "unresolved" || (value.kind === "unknown" && partlyKnown)) unresolvedRead = true;
		}
	}
	if (unknownRead) {
		for (const literalPath of literalPaths) listedDirectories.add(literalPath);
		for (const value of [...escapes].flatMap(evaluate)) {
			if (value.kind === "path") {
				if (/\.[cm]?[jt]sx?$/.test(value.value)) dynamicDirectories.add(path.posix.dirname(value.value));
				else listedDirectories.add(value.value);
			}
			if (value.kind === "dynamic") dynamicDirectories.add(value.base);
		}
	}
	const hasClue = [files, literalPaths, listedDirectories, dynamicDirectories].some((clues) => clues.size > 0);
	return {
		files: [...files, ...literalPaths],
		listedDirectories: [...listedDirectories],
		dynamicDirectories: [...dynamicDirectories],
		unresolved: unresolvedRead || evaluations > MAX_EVALUATIONS || (unknownRead && !hasClue),
	};
}

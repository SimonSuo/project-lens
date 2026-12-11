"""Index Python syntax without importing or running any project modules."""
import ast
import collections
import importlib.util
import json
from pathlib import Path, PurePosixPath
import sys
import tokenize

FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
SCOPES = FUNCTIONS + (ast.ClassDef,)


def module_name(path):
    parts = list(PurePosixPath(path).with_suffix("").parts)
    if parts[0] == "src" and len(parts) > 1:
        parts.pop(0)
    if parts[-1] == "__init__" and len(parts) > 1:
        parts.pop()
    return ".".join(parts)


def paragraph(doc, count=1):
    if not doc:
        return ""
    text = "\n\n".join(doc.split("\n\n")[:count])
    return text if len(text) <= 650 else text[:649].rsplit(" ", 1)[0] + "…"


class Module(ast.NodeVisitor):
    def __init__(self, path, tree):
        self.path = path
        self.name = module_name(path)
        self.package = self.name if path.endswith("/__init__.py") else self.name.rpartition(".")[0]
        self.doc = paragraph(ast.get_docstring(tree), 3)
        self.doc_line = tree.body[0].lineno if self.doc else 0
        self.scope = []
        self.bindings = collections.defaultdict(dict)
        self.assignments = []
        self.symbols = {}
        self.imports = []
        self.calls = []
        self.attributes = {}
        self.visit(tree)

    def qualified(self, name):
        return ".".join([self.name, *self.scope, name])

    def visit_scope(self, node):
        name = self.qualified(node.name)
        self.symbols[name] = {
            "name": ".".join([*self.scope, node.name]),
            "line": node.lineno,
            "end": node.end_lineno or node.lineno,
            "kind": "class" if isinstance(node, ast.ClassDef) else "function",
            "doc": paragraph(ast.get_docstring(node)),
        }
        if isinstance(node, FUNCTIONS):
            for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs):
                if arg.annotation:
                    self.assignments.append((tuple([*self.scope, node.name]), ast.Name(id=arg.arg), arg.annotation))
        self.scope.append(node.name)
        self.generic_visit(node)
        self.scope.pop()

    visit_ClassDef = visit_FunctionDef = visit_AsyncFunctionDef = visit_scope

    def visit_Import(self, node):
        for alias in node.names:
            alias_name = alias.asname or alias.name.split(".")[0]
            self.bindings[tuple(self.scope)][alias_name] = alias.name if alias.asname else alias_name
            self.imports.append((alias.name, node.lineno))

    def visit_ImportFrom(self, node):
        name = node.module or ""
        if node.level:
            try:
                name = importlib.util.resolve_name("." * node.level + name, self.package)
            except (ImportError, ValueError):
                return
        for alias in node.names:
            if alias.name != "*":
                self.bindings[tuple(self.scope)][alias.asname or alias.name] = name + "." + alias.name
            self.imports.append((name + "." + alias.name, node.lineno))

    def visit_Call(self, node):
        self.calls.append((tuple(self.scope), node.func, node.lineno))
        self.generic_visit(node)

    def visit_Assign(self, node):
        if isinstance(node.value, ast.Call):
            self.assignments.extend((tuple(self.scope), target, node.value.func) for target in node.targets)
        self.generic_visit(node)

    def visit_AnnAssign(self, node):
        self.assignments.append((tuple(self.scope), node.target, node.annotation))
        if isinstance(node.value, ast.Call):
            self.assignments.append((tuple(self.scope), node.target, node.value.func))
        self.generic_visit(node)

    def enclosing_class(self, scope):
        for depth in range(len(scope), 0, -1):
            candidate = ".".join((self.name, *scope[:depth]))
            info = self.symbols.get(candidate)
            if info and info["kind"] == "class":
                return candidate
        return ""

    def resolve(self, expr, scope):
        if isinstance(expr, ast.Name):
            if expr.id in ("self", "cls"):
                return self.enclosing_class(scope)
            for i in range(len(scope), -1, -1):
                binding = self.bindings[scope[:i]].get(expr.id)
                if binding:
                    return binding
                name = ".".join((self.name, *scope[:i], expr.id))
                if name in self.symbols:
                    return name
            return ""
        if isinstance(expr, ast.Attribute):
            base = self.resolve(expr.value, scope)
            if base:
                name = base + "." + expr.attr
                return self.attributes.get(name, name)
        return ""


def read_modules(root, files):
    modules, skipped = {}, []
    for file in files:
        try:
            source = (root / file).resolve()
            source.relative_to(root)
            if source.suffix != ".py" or source.stat().st_size > 2_000_000:
                skipped.append(file)
                continue
            with tokenize.open(source) as stream:
                tree = ast.parse(stream.read(), filename=file)
            module = Module(file, tree)
            modules[module.name] = module
        except (OSError, SyntaxError, UnicodeError, ValueError, RecursionError):
            skipped.append(file)
    return modules, skipped


def build_index(root, files):
    modules, skipped = read_modules(root, files)
    definitions = {name: (module.path, info) for module in modules.values() for name, info in module.symbols.items()}

    def target(name, visited=()):
        if name in definitions:
            return name
        if not name or name in visited or len(visited) >= 6:
            return ""
        base, _, suffix = name.rpartition(".")
        if base in modules:
            alias = modules[base].bindings[()].get(suffix)
            if alias:
                return target(alias, (*visited, name))
        leading, _, ending = base.rpartition(".")
        if leading in modules:
            alias = modules[leading].bindings[()].get(ending)
            if alias:
                return target(alias + "." + suffix, (*visited, name))
        return ""

    for module in modules.values():
        for scope, place, expr in module.assignments:
            qualified = target(module.resolve(expr, scope))
            if not qualified or definitions[qualified][1]["kind"] != "class":
                continue
            if isinstance(place, ast.Attribute) and isinstance(place.value, ast.Name) and place.value.id in ("self", "cls"):
                owner = module.enclosing_class(scope)
                if owner:
                    module.attributes[owner + "." + place.attr] = qualified
            elif isinstance(place, ast.Name) and place.id not in module.bindings[scope]:
                module.bindings[scope][place.id] = qualified

    result = {}
    for module in modules.values():
        edges, links = [], []
        seen = set()
        for scope, expr, line in module.calls:
            qualified = target(module.resolve(expr, scope))
            if not qualified:
                continue
            path, info = definitions[qualified]
            if path == module.path:
                continue
            label = ".".join(scope) or "<module>"
            key = (label, qualified, line)
            if key in seen:
                continue
            seen.add(key)
            edges.append({
                "caller": label, "line": line, "path": path,
                "target": info["name"], "targetLine": info["line"],
            })
        for name, line in module.imports:
            candidate = name
            while candidate and candidate not in modules:
                candidate = candidate.rpartition(".")[0]
            if candidate and modules[candidate].path != module.path:
                links.append({"path": modules[candidate].path, "line": line})
        result[module.path] = {
            "module": module.name, "doc": module.doc, "docLine": module.doc_line,
            "symbols": list(module.symbols.values()), "calls": edges, "imports": links,
        }
    return {"files": result, "skipped": skipped}


if __name__ == "__main__":
    request = json.load(sys.stdin)
    json.dump(build_index(Path(request["root"]).resolve(), request["files"]), sys.stdout, ensure_ascii=True)

"""Collect function-local code evidence without loading project modules."""
import ast
import json
import sys

FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
NAMED_SCOPES = FUNCTIONS + (ast.ClassDef,)


class Function(ast.NodeVisitor):
    def __init__(self, node, name):
        self.variables = {}
        self.calls = []
        self.returns = []
        self.shadowed = set()
        self.external = set()
        self.explicit_writes = set()
        self.read_kind = 'read'
        self.write_end = None
        self.node = node
        self.name = name
        args = node.args
        for arg in (*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg):
            if arg and arg.arg not in ('self', 'cls'):
                self.record(arg.arg, 'parameter', arg, binding=True)
        for statement in node.body:
            self.visit(statement)

    def record(self, name, use, node, binding=False):
        simple = name.rsplit('.', 1)[-1]
        if name in self.shadowed or name in ('self', 'cls', '_'):
            return
        if binding:
            self.explicit_writes.add(name)
        width = len(simple.encode('utf8'))
        start = node.end_col_offset - width if isinstance(node, ast.Attribute) else node.col_offset
        line = node.end_lineno if isinstance(node, ast.Attribute) else node.lineno
        occurrence = [line, start, start + width, use, self.write_end]
        self.variables.setdefault(name, []).append(occurrence)

    def visit_Name(self, node):
        if isinstance(node.ctx, (ast.Load, ast.Store, ast.Del)):
            use = self.read_kind if isinstance(node.ctx, ast.Load) else 'delete' if isinstance(node.ctx, ast.Del) else 'write'
            self.record(node.id, use, node, isinstance(node.ctx, ast.Store))

    def visit_Attribute(self, node):
        if isinstance(node.value, ast.Name):
            if node.value.id in ('self', 'cls'):
                use = self.read_kind if isinstance(node.ctx, ast.Load) else 'delete' if isinstance(node.ctx, ast.Del) else 'write'
                self.record(node.value.id + '.' + node.attr, use, node)
            elif isinstance(node.ctx, (ast.Store, ast.Del)):
                self.record(node.value.id, 'mutation', node.value)
                return
        self.generic_visit(node)

    def visit_AugAssign(self, node):
        target = node.target
        if isinstance(target, ast.Name):
            self.record(target.id, 'read', target)
        elif isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id in ('self', 'cls'):
            self.record(target.value.id + '.' + target.attr, 'read', target)
        self.visit_target(target, node.end_lineno)
        self.visit(node.value)

    def visit_target(self, target, end):
        previous = self.write_end
        self.write_end = end
        self.visit(target)
        self.write_end = previous

    def visit_Assign(self, node):
        for target in node.targets:
            self.visit_target(target, node.end_lineno)
        self.visit(node.value)

    def visit_AnnAssign(self, node):
        if node.value is not None:
            self.visit_target(node.target, node.end_lineno)
            self.visit(node.value)

    def visit_Return(self, node):
        self.returns.append(node.lineno)
        if node.value:
            self.visit_usage(node.value, 'return')

    def visit_usage(self, node, kind):
        previous = self.read_kind
        self.read_kind = kind
        self.visit(node)
        self.read_kind = previous

    def visit_If(self, node):
        self.visit_usage(node.test, 'condition')
        for item in (*node.body, *node.orelse):
            self.visit(item)

    visit_While = visit_If

    def visit_IfExp(self, node):
        self.visit_usage(node.test, 'condition')
        self.visit(node.body)
        self.visit(node.orelse)

    def visit_Global(self, node):
        self.external.update(node.names)

    visit_Nonlocal = visit_Global

    def visit_Call(self, node):
        expr = node.func
        if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name) and expr.value.id in ('self', 'cls'):
            self.calls.append([node.lineno, expr.value.id + '.' + expr.attr])
        self.generic_visit(node)

    def visit_comprehension_scope(self, node):
        self.visit(node.generators[0].iter)
        previous = self.shadowed
        self.shadowed = previous.copy()
        for i, generator in enumerate(node.generators):
            if i:
                self.visit(generator.iter)
            self.shadowed.update(child.id for child in ast.walk(generator.target) if isinstance(child, ast.Name))
            for condition in generator.ifs:
                self.visit(condition)
        if isinstance(node, ast.DictComp):
            self.visit(node.key)
            self.visit(node.value)
        else:
            self.visit(node.elt)
        self.shadowed = previous

    visit_ListComp = visit_SetComp = visit_DictComp = visit_GeneratorExp = visit_comprehension_scope

    def skip_scope(self, node):
        return

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = visit_Lambda = skip_scope

    def result(self):
        variables = []
        for name, items in self.variables.items():
            field = '.' in name
            if not field and name not in self.explicit_writes:
                continue
            entries = sorted(items, key=lambda item: item[:3])
            is_parameter = any(item[3] == 'parameter' for item in entries)
            kind = 'field' if field else 'external' if name in self.external else 'parameter' if is_parameter else 'local'
            variables.append({'name': name, 'kind': kind, 'uses': entries})
        return {
            'name': self.name, 'line': self.node.lineno,
            'start': min((d.lineno for d in self.node.decorator_list), default=self.node.lineno),
            'end': self.node.end_lineno,
            'doc': (ast.get_docstring(self.node) or '')[:680],
            'variables': variables,
            'returns': self.returns,
            'calls': sorted(self.calls),
        }


class Outline(ast.NodeVisitor):
    def __init__(self):
        self.prefix = []
        self.entries = []

    def visit_scope(self, node):
        self.prefix.append(node.name)
        if isinstance(node, FUNCTIONS):
            self.entries.append(Function(node, '.'.join(self.prefix)).result())
        for statement in node.body:
            self.visit(statement)
        self.prefix.pop()

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = visit_scope


def analyze(source):
    outline = Outline()
    try:
        outline.visit(ast.parse(source))
    except (SyntaxError, ValueError, RecursionError):
        return []
    return outline.entries


if __name__ == '__main__':
    json.dump(analyze(json.load(sys.stdin)), sys.stdout, ensure_ascii=True)

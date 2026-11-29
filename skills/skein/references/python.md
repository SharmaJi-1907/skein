# Python resolution: what Skein can and cannot see

Static, from source, no execution. Confidence follows these rules.

| Situation | Result |
|---|---|
| Call to a function or class defined in the same file | `certain` |
| Call through `import x` / `from x import y` to a definition in another project file | `certain` |
| Import inside `try/except ImportError` or `if` | import edge `probable` |
| `self.method()` where the method is on the class or a project base class | `certain` (`probable` with multiple bases) |
| `super().method()` | resolved through the first base that defines it |
| `param.method()` with `param: SomeClass` annotation resolving in the project | `probable`, reason names the annotation |
| `param.method()` with no annotation | `unknown` (EC-31). This is the correct answer, not a bug. |
| `getattr(obj, "x")()`, `handlers[k]()`, `make()()` | `unknown`, reason explains the dynamic form |
| Name from `from m import *` | `probable` if exactly one star module defines it, else `unknown` |
| Names re-exported through `__init__.py` | `probable`, "re-exported through ..." |
| Call into the standard library | `calls` edge to the "Python standard library" wall |
| Call into an installed package | `calls` edge to the environment wall (`.venv`) or the "external packages" wall, `probable` |
| Builtins (`len`, `print`, `max`) | not recorded as edges; counted in coverage facts |
| Module-level variable holding an object (`log = logging.getLogger()`), then `log.debug()` | `unknown`; its runtime type is not tracked |
| Python 2 file | parsed as far as possible, reported in `failures` |

Source roots considered: the workspace root, folders holding `pyproject.toml` or `setup.py`
(and their `src/`), `src/`, `lib/`, `python/`, `scripts/`, ROS package folders, and the
importing file's own folder.

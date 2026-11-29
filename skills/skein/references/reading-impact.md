# Reading an impact result

```
impact_of → {
  origin, direction: "backward",
  hops: [{ node, depth, via, pathConfidence }],
  byDepth: [{ depth, count }], byFile: [{ path, count, weakest }],
  frontier: [edge...], depthLimitReached, maxDepth,
  totals: { hops, frontier, files }, truncated,
  coverage: { status, limitations }
}
```

- `hops`, `frontier` and `byFile` hold at most `limit` entries (default 100; `hops` nearest
  first, `byFile` most dependents first). `totals` counts everything and `truncated` is true when
  something was left out; `coverage.limitations` then says "showing N of M". `byDepth` is never cut.

- `hops` are everything that transitively depends on the origin. `depth` 1 calls it directly.
- `via` is the edge that brought the walk to this node. `via.kind` tells you how: `calls`,
  `inherits`, `imports`, `reads_global`, `writes_global`, `bridges_to`.
- `pathConfidence` is the weakest edge between origin and this node. If any edge on the way is
  `probable`, the hop is `probable`.
- `frontier` lists `unknown` edges leaving visited nodes, plus unknown edges anywhere whose raw
  target matches the origin's name. Each may be a hidden dependent.
- `coverage.status` is `partial` whenever the frontier is non-empty or the depth limit was hit.

## Example wording

> `clamp` in robot/util.py has 7 dependents in 4 files. Certain: `MotorDriver.set_speed`,
> `detect`, `unused_helper`, `SafeDriver.set_speed`. Probable (through an annotated parameter):
> `run` and `main` in robot/main.py. Two unresolved calls (`handler()` at robot/main.py:19 and
> `arr.mean()` at robot/vision/detector.py:8) could not be traced and may hide more.

## Walls

`library_wall` nodes stand for `node_modules`, virtual environments, vendored code, the
standard library, and external packages. Skein never enters them. An impact request on a wall
is refused with an explanation. A `calls` edge to a wall means "this unit calls into that
library"; it is one edge per unit, not one per call site.

## Dispatch edges (overrides)

A `calls` edge with `meta.dispatch = "override"` goes from a base method (an interface or trait method, an abstract
or virtual method of a base class) to a method that overrides it in a project class that inherits from that base
(`extends`, `implements`, `impl Trait for T`, a C# base list, Kotlin and Scala supertypes, Python bases, Ruby
superclasses and mixins; Go only when the type defines every method of the interface). It means "a call through the
base may run this implementation", so it is always `probable`, never proof that this implementation runs. Its practical
effect: the impact of an implementation now includes the callers that reach it through its interface or base class
(`OrdersController.Get → IOrderService.Find → OrderService.Find`), reported as `probable` with the reason naming the
base. Say so when such a path is the only route to a dependent: "reached through the interface IOrderService; another
implementation may be the one that runs".

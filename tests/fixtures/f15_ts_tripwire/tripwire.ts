// Tripwire: nothing here can be resolved from syntax alone. Every call edge must stay unknown (never certain).
interface Shape {
  area(): number;
}
class Circle implements Shape {
  area() {
    return 1;
  }
}
function compute() {
  return 0;
}

export function run(s: any, shapes: Shape[], key: keyof Circle, cb: () => void, u: unknown, maybe: Circle | Shape) {
  s.area(); // declared `any`
  shapes[0].area(); // computed element
  (new Circle() as any)[key](); // computed member
  cb(); // parameter holding a function
  (u as Circle).area(); // a cast is not a declared receiver type
  maybe.area(); // union of two types: no single declared type
  let f = compute;
  f = () => 3;
  f(); // reassigned local
  const compute2 = s.pick;
  compute2(); // local holding a value from an untyped receiver
  const c = Math.random() > 0.5 ? new Circle() : null;
  c?.area(); // local whose initialiser is not a constructor call
  const compute = s.other;
  compute(); // local shadowing the module-level compute
  eval("x")(); // callee is a call result
}

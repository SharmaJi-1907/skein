// Tripwire: calls that cannot be resolved from syntax. Every call edge here must stay unknown (never certain).
import * as mod from "./other.js";

let handler = function () {};
handler = function () {};

function reassigned() {}
reassigned = () => {};

function helper() {}

export function dispatch(obj, table, name, factory, helper) {
  obj.method(); // receiver of unknown type
  table[name](); // computed member
  obj[name](); // computed member on a parameter
  factory()(); // callee is a call result
  helper(); // parameter shadows the module-level helper
  handler(); // variable that is reassigned
  reassigned(); // function declaration that is reassigned
  const m = require(name); // require with a variable
  m.run();
  import(name).then((x) => x.go()); // dynamic import with a variable
  mod[name](); // computed member of a namespace import
  (obj.fn || obj.other)(); // callee chosen at runtime
  const fn = obj.pick();
  fn(); // local holding a function value
  function nested() {
    this.notAClass(); // `this` inside a plain function is not a class
  }
  nested();
}

// Same names defined in different callbacks / blocks: never merged into one target.
function shared() {}
suite("a", () => {
  const shared = () => 1; // shadows the module-level shared inside this callback
  shared();
});
suite("b", () => {
  const local = () => 1;
  local();
});
suite("c", () => {
  const local = () => 2;
  local();
});
export function twice(flag) {
  if (flag) {
    const pick = () => 1;
    pick(); // the first definition: a nested unit, linked by syntax
  } else {
    const pick = () => 2;
    pick(); // a second definition with the same name: not linked
  }
}

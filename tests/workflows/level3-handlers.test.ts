import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { indexWorkspace } from "../../src/application/index.js";
import { level3Slice } from "../../src/application/query.js";
import { GraphStore } from "../../src/graph/store.js";

/** With several handlers in one try, "catch" does not say which is which: each arm carries its own header. */
const CASES: Record<string, [code: string, arms: string[]]> = {
  "a.py": ["def f(x):\n    try:\n        g(x)\n    except ValueError as e:\n        a(e)\n    except (KeyError, OSError):\n        b()\n    except:\n        c()\n",
    ["except ValueError as e", "except (KeyError, OSError)", "except"]],
  "A.java": ["class A { void f() { try { g(); } catch (IOException e) { a(); } catch (RuntimeException | Error e) { b(); } } }\n",
    ["catch (IOException e)", "catch (RuntimeException | Error e)"]],
  "S.scala": ["object S { def f(x: Int): Int = {\n try { g(x) } catch {\n case e: IOException => a(e)\n case _: Exception => 2\n }\n}\n}\n",
    ["case e: IOException", "case _: Exception"]],
  "r.rb": ["def f\n  begin\n    g\n  rescue ArgumentError => e\n    a\n  rescue IOError\n    b\n  end\nend\n",
    ["rescue ArgumentError => e", "rescue IOError"]],
  "k.kt": ["fun f() {\n try { g() } catch (e: IOException) { a() } catch (e: Exception) { b() }\n}\n",
    ["catch (e: IOException)", "catch (e: Exception)"]],
  "c.cpp": ["#include <x>\nvoid f() {\n try { g(); } catch (const A& e) { a(); } catch (...) { b(); }\n}\n",
    ["catch (const A& e)", "catch (...)"]],
  "c.cs": ["class C { void F() { try { G(); } catch (IOException e) { A(); } catch { B(); } } }\n",
    ["catch (IOException e)", "catch"]],
  "p.php": ["<?php function f() { try { g(); } catch (A $e) { a(); } catch (B|C $e) { b(); } }\n",
    ["catch (A $e)", "catch (B|C $e)"]],
  "one.py": ["def f():\n    try:\n        g()\n    except ValueError:\n        a()\n", ["catch"]]
};

it("each error handler of a try says what it handles", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "skein-test-")); const indexFile = path.join(mkdtempSync(path.join(tmpdir(), "skein-test-")), "index.db");
  for (const [f, [code]] of Object.entries(CASES)) writeFileSync(path.join(dir, f), code);
  await indexWorkspace(dir, { indexFile }); const store = await GraphStore.open(indexFile);
  try {
    const got: Record<string, string[]> = {};
    for (const f of Object.keys(CASES)) {
      const u = store.nodesInFile(f).find((n) => n.kind === "function" || n.kind === "method")!;
      got[f] = (await level3Slice(store, dir, u.id))!.edges.filter((e) => e.kind === "flows_to").map((e) => String(e.meta?.label)).filter((l) => /^(catch|except|rescue|case)/.test(l)).sort(); // edges come in id order
    }
    expect(got).toEqual(Object.fromEntries(Object.entries(CASES).map(([f, [, arms]]) => [f, [...arms].sort()])));
  } finally { store.close(); }
});

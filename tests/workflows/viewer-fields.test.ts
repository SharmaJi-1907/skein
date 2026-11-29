import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";
import { nodeDetail, typeName } from "../../src/application/query.js";

describe("class fields and constructions in the node panel", () => {
  it("reads the class a declared type names", () => {
    expect(typeName("Optional[MotorDriver]")).toBe("MotorDriver");
    expect(typeName("List<Order>")).toBe("Order");
    expect(typeName("*Store")).toBe("Store");
    expect(typeName("std::vector<Foo*>")).toBe("Foo");
    expect(typeName("Map<String, User>")).toBe("Map");
    expect(typeName("repo.UserRepository")).toBe("UserRepository");
    expect(typeName("int")).toBe("int");
    expect(typeName("() => void")).toBeNull();
  });

  for (const fx of ["f2_multi_python", "f22_java", "f13_typescript", "f30_go"]) {
    it(`fields and constructedIn on ${fx}`, async () => {
      const { store, root } = await indexFixture(fx);
      const classes = store.db.prepare("SELECT id FROM nodes WHERE kind = 'class'").all() as { id: string }[];
      let withFields = 0, linked = 0;
      for (const c of classes) {
        const d = await nodeDetail(store, root, c.id) as unknown as { node: { qualifiedName: string }; fields: { name: string; type: string; target: { qualifiedName: string } | null; candidates: number }[]; constructedIn: unknown[] };
        expect(Array.isArray(d.fields)).toBe(true);
        expect(Array.isArray(d.constructedIn)).toBe(true);
        if (d.fields.length) withFields++;
        for (const f of d.fields) { if (f.target) { linked++; expect(f.candidates).toBeGreaterThanOrEqual(1); } }
        if (process.env.SKEIN_SHOW_FIELDS) console.log(fx, d.node.qualifiedName, JSON.stringify(d.fields.map((f) => [f.name, f.type, f.target?.qualifiedName ?? null, f.candidates])), "constructedIn", d.constructedIn.length);
      }
      expect(classes.length).toBeGreaterThan(0);
      expect(withFields).toBeGreaterThan(0);
      const field = async (cls: string, name: string) => {
        const id = (store.db.prepare("SELECT id FROM nodes WHERE kind = 'class' AND qualified_name = ?").get(cls) as { id: string }).id;
        return ((await nodeDetail(store, root, id)) as unknown as { fields: { name: string; target: { qualifiedName: string } | null; candidates: number }[] }).fields.find((f) => f.name === name)!;
      };
      if (fx === "f22_java") { expect((await field("Cart", "audit")).target?.qualifiedName).toBe("Audit"); expect(linked).toBeGreaterThan(0); }
      if (fx === "f13_typescript") expect((await field("User", "role")).target?.qualifiedName).toBe("Role");
      if (fx === "f30_go") { expect((await field("Server", "db")).target?.qualifiedName).toBe("DB"); const r = await field("Server", "router"); expect(r.target).toBeNull(); expect(r.candidates).toBe(0); }
      if (fx === "f2_multi_python") expect((await field("MotorDriver", "port")).target).toBeNull(); // str is not a project class
    });
  }

  it("non-class nodes carry no fields", async () => {
    const { store, root } = await indexFixture("f2_multi_python");
    const fn = store.db.prepare("SELECT id FROM nodes WHERE kind = 'function' LIMIT 1").get() as { id: string };
    const d = await nodeDetail(store, root, fn.id) as unknown as Record<string, unknown>;
    expect(d.fields).toBeUndefined();
  });
});

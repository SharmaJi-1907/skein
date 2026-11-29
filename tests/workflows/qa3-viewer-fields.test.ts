import { describe, it, expect } from "vitest";
import { typeName } from "../../src/application/query.js";

/** QA3: a field typed `X | None` (requests PreparedRequest) links to class X; a union of several types links to none. */
describe("QA3 field types with unions", () => {
  it("drops the null type of a union", () => {
    expect(typeName("RequestsCookieJar | None")).toBe("RequestsCookieJar");
    expect(typeName("None | Session")).toBe("Session");
    expect(typeName("Order | null")).toBe("Order");
    expect(typeName("dict[str, str] | None")).toBe(typeName("dict[str, str]"));
  });
  it("a union of several types names no one class", () => {
    expect(typeName("RequestsCookieJar | CookieJar | dict[str, str] | None")).toBe(null);
    expect(typeName("Callable[[int], A | B]")).toBe(typeName("Callable[[int], A]")); // a union inside brackets is not top-level
  });
});

import { describe, it, expect } from "vitest";
import { GenericAdapter } from "../../src/adapters/generic/index.js";
import { genericSpecFor } from "../../src/adapters/generic/languages/index.js";
import type { AdapterResult, RawReference } from "../../src/adapters/contract.js";

/**
 * Bridge-detection data from the generic tier (spec.arguments): RawReference.args (position, keyword, literal, dyn,
 * list, entries, call, fn, name + constStr), RawReference.recvInit, value references of module variables
 * (valueOfVariable) and meta.literal on string constants. Expectations written from the snippets by hand.
 */
const adapters = new Map<string, GenericAdapter>();
async function parse(lang: string, file: string, src: string): Promise<AdapterResult> {
  let a = adapters.get(lang);
  if (!a) { a = new GenericAdapter(genericSpecFor(lang)!); await a.init(); adapters.set(lang, a); }
  return a.parse(file, src);
}
const ref = (r: AdapterResult, target: string, kind = "call"): RawReference => {
  const x = r.references.find((y) => y.target === target && y.kind === kind && !y.form);
  if (!x) throw new Error(`no ${kind} reference to ${target}: ${r.references.map((y) => y.target).join(", ")}`);
  return x;
};

describe("generic tier: call arguments, receiver constructors and constants for bridge detection", () => {
  it("JavaScript: object literals are entries (not keywords), templates with ${} are dyn, constants and receivers are traced", async () => {
    const r = await parse("javascript", "a.js", `const api = axios.create({ baseURL: "/v1" });
const TOPIC = "sensors/temp";
const usersRouter = express.Router();
app.use("/api", usersRouter);
function f(id) { api.get(\`/users/\${id}\`, { params: { a: 1 } }); client.publish(TOPIC, "x" + id, ["a", "b"], ...rest); fetch("/a" + "/b", () => 1); }`);
    expect(ref(r, "axios.create").args).toEqual([{ entries: [{ key: "baseURL", str: "/v1" }] }]);
    expect(ref(r, "api.get").recvInit).toBe("axios.create");
    expect(ref(r, "api.get").args).toEqual([{ dyn: "`/users/${id}`" }, { entries: [{ key: "params" }] }]);
    expect(ref(r, "client.publish").args).toEqual([{ name: "TOPIC", constStr: "sensors/temp", constLine: 2 }, { dyn: '"x" + id' }, { list: ["a", "b"] }, {}]);
    expect(ref(r, "client.publish").recvInit).toBeUndefined(); // not built in this file
    expect(ref(r, "fetch").args).toEqual([{ str: "/a/b" }, { fn: true }]);
    expect(ref(r, "app.use").args).toEqual([{ str: "/api" }, { name: "usersRouter" }]);
    // a module variable passed as an argument: a value reference marked as probably data
    const v = r.references.find((x) => x.target === "usersRouter" && x.form === "value");
    expect(v?.valueOfVariable).toBe(true);
    expect(r.nodes.find((n) => n.name === "TOPIC")?.meta?.literal).toBe("sensors/temp");
    expect(r.nodes.find((n) => n.name === "api")?.meta?.literal).toBeUndefined();
  });

  it("TypeScript: decorators get args; fields built in the class body or constructor give recvInit", async () => {
    const r = await parse("typescript", "a.ts", `class S { private http = new HttpClient(); constructor() { this.ws = io("/ns"); }
  @Get("/users/:id") find() { this.http.get("/x"); this.ws.emit("evt", util.format("%s", 1)); } }`);
    expect(ref(r, "Get", "decorate").args).toEqual([{ str: "/users/:id" }]);
    expect(ref(r, "this.http.get").recvInit).toBe("HttpClient");
    expect(ref(r, "this.ws.emit").recvInit).toBe("io");
    expect(ref(r, "this.ws.emit").args).toEqual([{ str: "evt" }, { dyn: 'util.format("%s", 1)' }]);
  });

  it("Java: annotation element-value pairs are keywords; class constants by bare name; String.format is dyn", async () => {
    const r = await parse("java", "A.java", `@RequestMapping(value = "/a", method = {"GET", "POST"})
class A { static final String T = "orders"; private final RestTemplate rt = new RestTemplate();
  void f(String id) { rt.getForObject("/u/" + id, String.class); kafka.send(T, String.format("%s", id)); } }`);
    expect(ref(r, "RequestMapping", "decorate").args).toEqual([{ key: "value", str: "/a" }, { key: "method", list: ["GET", "POST"] }]);
    expect(ref(r, "rt.getForObject").recvInit).toBe("RestTemplate");
    expect(ref(r, "rt.getForObject").args).toEqual([{ dyn: '"/u/" + id' }, {}]);
    expect(ref(r, "kafka.send").args).toEqual([{ name: "T", constStr: "orders", constLine: 2 }, { dyn: 'String.format("%s", id)' }]);
  });

  it("Go: composite literals construct receivers; keyed elements are keywords; fmt.Sprintf is dyn", async () => {
    const r = await parse("go", "m.go", `package m
const Topic = "jobs"
func f() { client := &http.Client{Timeout: 5}; client.Get("/a"); r := gin.Default(); r.GET("/x", h); nc.Publish(Topic, []string{"a","b"}); log(fmt.Sprintf("/%s", x)) }`);
    expect(ref(r, "client.Get").recvInit).toBe("http.Client");
    expect(ref(r, "r.GET").recvInit).toBe("gin.Default");
    expect(ref(r, "r.GET").args).toEqual([{ str: "/x" }, { name: "h" }]);
    expect(ref(r, "nc.Publish").args).toEqual([{ name: "Topic", constStr: "jobs", constLine: 2 }, { list: ["a", "b"] }]);
    expect(ref(r, "log").args).toEqual([{ dyn: 'fmt.Sprintf("/%s", x)' }]);
    expect(r.references.find((x) => x.target === "http.Client" && x.form === "construct")?.args).toEqual([{ key: "Timeout" }]);
    expect(r.nodes.find((n) => n.name === "Topic")?.meta?.literal).toBe("jobs");
  });

  it("Rust: Client::new() gives recvInit; handlers wrapped in get(...) are calls with args; format! is dyn", async () => {
    const r = await parse("rust", "m.rs", `fn f() { let client = reqwest::Client::new(); client.get("/a").send(); Router::new().route("/x", get(handler)); g(format!("/{}", x), ["a", "b"]); }`);
    expect(ref(r, "client.get").recvInit).toBe("reqwest.Client.new");
    expect(ref(r, "Router.new(...).route").args).toEqual([{ str: "/x" }, { call: { callee: "get", args: [{ name: "handler" }] } }]);
    expect(ref(r, "g").args).toEqual([{ dyn: 'format!("/{}", x)' }, { list: ["a", "b"] }]);
  });

  it("Ruby: `key:` pairs are keywords, interpolated strings are dyn, @fields built with Foo.new give recvInit", async () => {
    const r = await parse("ruby", "a.rb", `class C
  def initialize; @conn = Faraday.new(url: "http://h"); end
  def f; @conn.get("/a", "x#{y}", ["a"], { k: "v" }, *rest); get "/x", to: "c#a", :as => "n"; end
end`);
    expect(ref(r, "self.conn.get").recvInit).toBe("Faraday.new");
    expect(ref(r, "self.conn.get").args).toEqual([{ str: "/a" }, { dyn: '"x#{y}"' }, { list: ["a"] }, { entries: [{ key: "k", str: "v" }] }, {}]);
    expect(ref(r, "get").args).toEqual([{ str: "/x" }, { key: "to", str: "c#a" }, { key: "as", str: "n" }]);
  });

  it("PHP: named arguments are keywords, `.` concatenation with a variable is dyn, $this->client = new Client() gives recvInit", async () => {
    const r = await parse("php", "a.php", `<?php
class C { function __construct() { $this->client = new Client(); } function f($id) { $this->client->request("GET", "/u/" . $id, ["k" => "v"], uses: "C@x", ...$r); } }`);
    const req = ref(r, "$this.client.request");
    expect(req.recvInit).toBe("\\Client");
    expect(req.args).toEqual([{ str: "GET" }, { dyn: '"/u/" . $id' }, { entries: [{ key: "k", str: "v" }] }, { key: "uses", str: "C@x" }, {}]);
  });

  it("C++: adjacent literals join, initializer lists are lists, new T() gives recvInit", async () => {
    const r = await parse("cpp", "a.cpp", `void f() { auto client = new MqttClient("tcp://h"); client->publish(topic, "a" "b", {"a", "b"}); }`);
    expect(ref(r, "client.publish").recvInit).toBe("MqttClient");
    expect(ref(r, "client.publish").args).toEqual([{ name: "topic" }, { str: "ab" }, { list: ["a", "b"] }]);
  });

  it("Lua and Zig: tables are entries, `..` / `++` concatenation, hook-reported calls get args", async () => {
    const l = await parse("lua", "a.lua", `local TOPIC = "t/x"\nlocal c = mqtt.client({ uri = "h" })\nc:publish(TOPIC .. "/" .. id, {"a", "b"}, string.format("%s", x))\n`);
    expect(ref(l, "mqtt.client").args).toEqual([{ entries: [{ key: "uri", str: "h" }] }]);
    expect(ref(l, "c.publish").recvInit).toBe("mqtt.client");
    expect(ref(l, "c.publish").args).toEqual([{ dyn: 'TOPIC .. "/" .. id' }, { list: ["a", "b"] }, { dyn: 'string.format("%s", x)' }]);
    const z = await parse("zig", "a.zig", `const std = @import("std");\nfn f() void { const c = Client.init("tcp://h"); c.publish("t/" ++ "x", y); }\n`);
    expect(ref(z, "c.publish").recvInit).toBe("Client.init");
    expect(ref(z, "c.publish").args).toEqual([{ str: "t/x" }, { name: "y" }]);
  });

  it("no args on an empty argument list, and none for a language without spec.arguments", async () => {
    const r = await parse("typescript", "b.ts", `class C { @Post() create() { go(); } }`);
    expect(ref(r, "Post", "decorate").args).toBeUndefined(); // `@Post()` keeps the bridge engine's controller-path rule
    expect(ref(r, "go").args).toBeUndefined();
    expect(genericSpecFor("shell")!.arguments).toBeUndefined();
  });

  it("a variable assigned twice gives no recvInit and no constant", async () => {
    const r = await parse("javascript", "c.js", `let api = axios.create(); api = other(); let T = "a"; T = "b"; function f() { api.get(T); }`);
    expect(ref(r, "api.get").recvInit).toBeUndefined();
    expect(ref(r, "api.get").args).toEqual([{ name: "T" }]);
    expect(r.nodes.find((n) => n.name === "T")?.meta?.literal).toBeUndefined();
  });
});

describe("generic tier arguments: Kotlin, Scala, C#", () => {
  it("Kotlin: named value arguments are keywords, \"$x\" / \"${x}\" are dyn, annotations carry args, fields built with Foo() give recvInit", async () => {
    const r = await parse("kotlin", "A.kt", `class A {
    private val client = HttpClient()
    @GetMapping(value = "/users/{id}", produces = "json")
    fun f(id: String) {
        client.get(path = "/a/$id", tag = "\${id}z")
        client.post("/b" + "/c", id)
    }
}
`);
    expect(ref(r, "GetMapping", "decorate").args).toEqual([{ key: "value", str: "/users/{id}" }, { key: "produces", str: "json" }]);
    expect(ref(r, "client.get").args).toEqual([{ key: "path", dyn: '"/a/$id"' }, { key: "tag", dyn: '"${id}z"' }]);
    expect(ref(r, "client.post").args).toEqual([{ str: "/b/c" }, { name: "id" }]);
    expect(ref(r, "client.get").recvInit).toBe("HttpClient");
  });

  it("Scala: named arguments are keywords, s\"...\" is dyn, annotations carry args", async () => {
    const r = await parse("scala", "A.scala", `class A {
  @Path("/cart")
  def f(id: String): Unit = {
    ws.send(url = s"/a/$id", body = "x")
    ws.close("bye")
  }
}
`);
    expect(ref(r, "Path", "decorate").args).toEqual([{ str: "/cart" }]);
    expect(ref(r, "ws.send").args).toEqual([{ key: "url", dyn: 's"/a/$id"' }, { key: "body", str: "x" }]);
    expect(ref(r, "ws.close").args).toEqual([{ str: "bye" }]);
  });

  it("C#: `name:` arguments and `Name =` attribute arguments are keywords, $\"…{x}\" is dyn, fields built with new T() give recvInit", async () => {
    const r = await parse("c_sharp", "A.cs", `class A {
    private readonly HttpClient _http = new HttpClient();
    [HttpGet("{id}", Name = "GetOrder")]
    public void Get(int id) { _http.GetAsync(requestUri: $"/u/{id}", timeout: 3); _http.PostAsync("/a" + "/b"); }
}
`);
    expect(ref(r, "HttpGet", "decorate").args).toEqual([{ str: "{id}" }, { key: "Name", str: "GetOrder" }]);
    expect(ref(r, "_http.GetAsync").args).toEqual([{ key: "requestUri", dyn: '$"/u/{id}"' }, { key: "timeout" }]);
    expect(ref(r, "_http.PostAsync").args).toEqual([{ str: "/a/b" }]);
    expect(ref(r, "_http.GetAsync").recvInit).toBe("HttpClient");
  });
});

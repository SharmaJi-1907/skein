/**
 * Bridge catalogue (D7): which call shapes declare (provider) or use (consumer) a route or topic, per framework, as data.
 * The engine in index.ts reads these rows; it holds no framework knowledge of its own.
 *
 * A row matches a reference when `ref` (call or decorate) and `target` (tested on the target as written) match, the file's
 * language is in `languages`, and the library is proven (`proof`). Generic method names (`get`, `publish`, `subscribe`)
 * always need a proof: an import of the library bound to the call's head, a receiver made by one of the library's
 * constructors (RawReference.recvInit), or, where `fileImport` is allowed, an import of the library anywhere in the file.
 */

/** launch: a file that starts or loads another by its path or command name (ros.ts, names.ts; no catalogue rows). */
export type BridgeKind = "http" | "ros" | "queue" | "config" | "db" | "launch";
export type Role = "provider" | "consumer";

/** Where the identifier (path, topic) sits: a positional index, a keyword, or "first literal" for adapters without `args`. */
export interface ArgPos { index?: number; key?: string }

export interface Proof {
  /** Modules (as imported: "requests", "paho.mqtt.client", "axios", "@nestjs/common") that prove the library. */
  modules: RegExp;
  /** Callees that build a receiver of this library (recvInit, resolved through imports): "requests.Session", "mqtt.Client". */
  inits?: RegExp;
  /** An import of the library anywhere in the file is enough (decorator-style APIs, callbacks receiving the client). */
  fileImport?: boolean;
}

export interface CatalogRow {
  framework: string;
  kind: BridgeKind;
  role: Role;
  ref: "call" | "decorate";
  languages: string[];
  /** Tested against the reference target as written. */
  target: RegExp;
  /** Identifier position. Absent: first literal argument that fits the kind. */
  ident?: ArgPos[];
  /** HTTP method: "name" = from the last target segment (get/post/...), "key:methods" = a list keyword, or a fixed verb. */
  method?: "name" | "fetch" | "sibling" | "chain" | `key:${string}` | `arg:${number}` | `argcall:${number}`;
  /** ROS: service rather than topic. */
  service?: boolean;
  /** Handler: the decorated unit, or the value passed at this argument position (route attributed to the handler). */
  handler?: "decorated" | ArgPos;
  /** Receiver kind for prefix composition (HTTP providers): the variable the route is declared on. */
  onReceiver?: boolean;
  /** No proof needed: the name itself is specific to the library (create_publisher, esp_mqtt_client_publish, rospy.Publisher). */
  specific?: boolean;
  proof?: Proof;
  /** Topic-family generic names: also require the identifier to look like a topic (contains / . _ - or a wildcard) when the proof is file-level only. */
  topicShape?: boolean;
  /** Only in files whose path matches (Django urls.py). */
  pathFilter?: RegExp;
  /** Topic family: which bus the identifier lives on. Sides match only on the same bus. Default: "ros" for kind ros, "mqtt" for kind queue. */
  bus?: "mqtt" | "ros" | "kafka" | "amqp" | "redis" | "redis-stream" | "nats" | "socketio";
  /** Every positional string (and list item) is an identifier: `KafkaConsumer("a", "b")`, `subscribe(["a", "b"])`. */
  identAll?: boolean;
  /** The first positional string literal, wherever it sits (rclcpp_action overloads put node interfaces first). */
  identFirstStr?: boolean;
  /** Adapters without `args`: the first literal argument, wherever it sits (kafkajs `send({ topic: "x" })`). */
  identLiteral?: boolean;
  /** Identifiers that are protocol events, not names chosen by the code (Socket.IO "connect"). */
  exclude?: RegExp;
  /** AMQP: a publish names a queue only through the default exchange `exchange=""`. */
  defaultExchange?: ArgPos;
  /** HTTP providers: prefix from a class-level annotation (CLASS_PREFIXES); a decorator on the class itself is that prefix, not a route. */
  classPrefix?: boolean;
  /** HTTP providers: prefix from group objects (`api := r.Group("/api")`), followed through RawReference.recvInit. */
  groups?: boolean;
  /** HTTP providers: when the file matches, routes may sit inside nesting blocks Skein does not follow; they are kept partial. */
  partialIf?: { re: RegExp; reason: string };
  /** HTTP: the handler is named in a string: "users#show" (Rails), "Controller@method" (Laravel). */
  handlerString?: "rails" | "laravel";
  /** HTTP consumers: a path without a leading slash is relative to a base URL configured elsewhere (Retrofit, .NET BaseAddress). */
  relative?: boolean;
  /**
   * The fewest arguments a call of this shape has (calls written with `args` only). A route registration names a handler,
   * so `r.GET("/x", h)` has two; `req.Header.Get("Origin")`, `url.Query().Get("state")`, `c.Get(key)` have one.
   */
  minArgs?: number;
}

const PY = ["python"];
const JS = ["javascript", "typescript"];
const C = ["c", "cpp"];
const VERB = "get|post|put|delete|patch|head|options";
const JVM = ["java", "kotlin", "scala"];

const PY_WEB = /^(flask|fastapi|starlette|quart|sanic|aiohttp|aiohttp\.web)(\.|$)/;
const PY_HTTP_CLIENT = /^(requests|httpx|aiohttp|urllib3|urllib\.request|fastapi\.testclient|starlette\.testclient|django\.test|rest_framework\.test|flask)(\.|$)/;
const JS_WEB = /^(express|koa-router|@koa\/router|fastify|hono|restify|polka|express-promise-router)$/;
const MQTT_MODULES = /^(paho\.mqtt(\..*)?|paho|mqtt|async_mqtt|asyncio_mqtt|aiomqtt|gmqtt|hbmqtt|amqtt|mqtt\.js|async-mqtt|precompiled-mqtt|PubSubClient\.h|MQTTClient\.h|MQTTAsync\.h|mqtt_client\.h|mosquitto\.h|mosquittopp\.h|mqtt\/async_client\.h|mqtt\/client\.h)$/;
const ROS_MODULES = /^(rospy|rclpy|rclpy\..*|ros\/ros\.h|rclcpp\/rclcpp\.hpp|rclcpp\/.*|ros\/.*|rclc\/.*|rcl\/.*|rclnodejs|roslib)$/;

const SOCKETIO_RESERVED = /^(connect|connection|disconnect|disconnecting|connect_error|error|reconnect\w*|ping|pong|newListener|removeListener|message|close|open)$/;

export const CATALOG: CatalogRow[] = [
  // ---------------- HTTP providers ----------------
  { framework: "flask/fastapi/starlette/quart/sanic", kind: "http", role: "provider", ref: "decorate", languages: PY,
    target: new RegExp(`(^|\\.)(route|${VERB}|api_route|websocket)$`), ident: [{ index: 0 }, { key: "path" }, { key: "rule" }], method: "name",
    handler: "decorated", onReceiver: true, proof: { modules: PY_WEB, inits: /(^|\.)(Flask|FastAPI|APIRouter|Blueprint|Starlette|Quart|Sanic|RouteTableDef)$/, fileImport: true } },
  { framework: "flask", kind: "http", role: "provider", ref: "call", languages: PY, target: /(^|\.)add_url_rule$/, ident: [{ index: 0 }, { key: "rule" }],
    handler: { index: 2, key: "view_func" }, method: "key:methods", onReceiver: true, proof: { modules: PY_WEB, inits: /(^|\.)(Flask|Blueprint)$/, fileImport: true } },
  { framework: "fastapi/starlette", kind: "http", role: "provider", ref: "call", languages: PY, target: /(^|\.)(add_api_route|add_route|add_websocket_route)$/, ident: [{ index: 0 }, { key: "path" }],
    handler: { index: 1, key: "endpoint" }, method: "key:methods", onReceiver: true, proof: { modules: /^(fastapi|starlette)(\.|$)/, inits: /(^|\.)(FastAPI|APIRouter|Starlette)$/, fileImport: true } },
  // aiohttp `app.router.add_get("/x", handler)` and `add_route("GET", "/x", handler)` (the method comes first, unlike Starlette)
  { framework: "aiohttp", kind: "http", role: "provider", ref: "call", languages: PY, target: /(^|\.)add_(get|post|put|delete|patch|head|options)$/, ident: [{ index: 0 }, { key: "path" }],
    handler: { index: 1, key: "handler" }, method: "name", proof: { modules: /^aiohttp(\.|$)/, fileImport: true } },
  { framework: "aiohttp", kind: "http", role: "provider", ref: "call", languages: PY, target: /(^|\.)add_route$/, ident: [{ index: 1 }, { key: "path" }],
    handler: { index: 2, key: "handler" }, method: "arg:0", proof: { modules: /^aiohttp(\.|$)/, fileImport: true } },
  { framework: "django", kind: "http", role: "provider", ref: "call", languages: PY, target: /^(django\.urls\.)?(re_)?path$|^(django\.conf\.urls\.)?url$/, ident: [{ index: 0 }, { key: "route" }],
    handler: { index: 1, key: "view" }, pathFilter: /(^|\/)urls\.py$|(^|\/)urls\/[^/]+\.py$/, specific: true },
  { framework: "express/koa-router/fastify/hono", kind: "http", role: "provider", ref: "call", languages: JS,
    target: new RegExp(`(^|\\.)(${VERB}|all)$`), ident: [{ index: 0 }], method: "name", handler: { index: -1 }, onReceiver: true,
    proof: { modules: JS_WEB, inits: /^(express(\.Router)?|Router|express\.Router|Koa|Fastify|fastify|Hono|new Router)$/, fileImport: true } },
  { framework: "nestjs", kind: "http", role: "provider", ref: "decorate", languages: JS, target: /^(Get|Post|Put|Delete|Patch|Head|Options|All)$/,
    ident: [{ index: 0 }], method: "name", handler: "decorated", proof: { modules: /^@nestjs\/common$/, fileImport: true } },

  // ---------------- HTTP consumers ----------------
  { framework: "requests/httpx/aiohttp/test clients", kind: "http", role: "consumer", ref: "call", languages: PY,
    target: new RegExp(`(^|\\.)(${VERB}|request|stream|ws_connect|open)$`), ident: [{ index: 0 }, { key: "url" }, { key: "path" }], method: "name",
    proof: { modules: PY_HTTP_CLIENT, inits: /(^|\.)(Session|session|Client|AsyncClient|ClientSession|TestClient|APIClient|AsyncClient|RequestsClient|PoolManager|test_client)$/ } },
  { framework: "urllib", kind: "http", role: "consumer", ref: "call", languages: PY, target: /^(urllib\.request\.)?(urlopen|urlretrieve)$|^request\.urlopen$/, ident: [{ index: 0 }], proof: { modules: /^urllib(\.request)?$/ } },
  { framework: "fetch", kind: "http", role: "consumer", ref: "call", languages: JS, target: /^(window\.|globalThis\.)?fetch$/, ident: [{ index: 0 }], method: "fetch", specific: true },
  { framework: "axios/ky/superagent/got", kind: "http", role: "consumer", ref: "call", languages: JS,
    target: new RegExp(`(^|\\.)(${VERB}|request)$|^(axios|ky|got|superagent|request)$`), ident: [{ index: 0 }, { key: "url" }], method: "name",
    proof: { modules: /^(axios|ky|got|superagent|node-fetch|cross-fetch|undici|ofetch|redaxios)$/, inits: /^(axios\.create|ky\.create|ky\.extend|got\.extend)$/ } },
  { framework: "angular HttpClient", kind: "http", role: "consumer", ref: "call", languages: JS, target: new RegExp(`^this\\.\\w+\\.(${VERB}|request)$`), ident: [{ index: 0 }], method: "name",
    proof: { modules: /^@angular\/common\/http$/, inits: /^HttpClient$/ } },


  // ================= JVM: Spring MVC/WebFlux, JAX-RS, Ktor, Retrofit, RestTemplate/WebClient, java.net.http, OkHttp =================
  { framework: "spring", kind: "http", role: "provider", ref: "decorate", languages: JVM, target: /^(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)$/,
    ident: [{ index: 0 }, { key: "value" }, { key: "path" }], method: "name", handler: "decorated", classPrefix: true, proof: { modules: /^org\.springframework/, fileImport: true } },
  { framework: "jax-rs", kind: "http", role: "provider", ref: "decorate", languages: JVM, target: /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/, method: "sibling",
    handler: "decorated", classPrefix: true, proof: { modules: /^(jakarta|javax)\.ws\.rs/, fileImport: true } },
  { framework: "retrofit", kind: "http", role: "consumer", ref: "decorate", languages: JVM, target: /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|HTTP)$/, ident: [{ index: 0 }, { key: "value" }, { key: "path" }],
    method: "name", relative: true, proof: { modules: /^retrofit2/, fileImport: true } },
  { framework: "ktor", kind: "http", role: "provider", ref: "call", languages: ["kotlin"], target: new RegExp(`^(${VERB})$`), ident: [{ index: 0 }], method: "name",
    partialIf: { re: /\broute\s*\(\s*"/, reason: "routes may sit inside route(\"...\") blocks, which are not followed" }, proof: { modules: /^io\.ktor\.server/, fileImport: true } },
  { framework: "spring MockMvc", kind: "http", role: "consumer", ref: "call", languages: JVM, target: /^(MockMvcRequestBuilders\.)?(get|post|put|delete|patch|head|options)$/, ident: [{ index: 0 }], method: "name",
    proof: { modules: /^org\.springframework\.test\.web/, fileImport: true } },
  { framework: "spring RestTemplate", kind: "http", role: "consumer", ref: "call", languages: JVM, target: /(^|\.)(getForObject|getForEntity|postForObject|postForEntity|postForLocation|put|delete|patchForObject|exchange)$/,
    ident: [{ index: 0 }], method: "name", proof: { modules: /^org\.springframework\.web\.client/, inits: /(^|\.)RestTemplate$/, fileImport: true } },
  { framework: "spring WebClient", kind: "http", role: "consumer", ref: "call", languages: JVM, target: /\.(get|post|put|delete|patch|head|options)\(\.\.\.\)\.uri$/, ident: [{ index: 0 }], method: "chain",
    proof: { modules: /^org\.springframework\.web\.reactive/, fileImport: true } },
  { framework: "java.net.http", kind: "http", role: "consumer", ref: "call", languages: JVM, target: /^HttpRequest\.newBuilder(\(\.\.\.\)(\.\w+\(\.\.\.\))*\.uri)?$/, ident: [{ index: 0 }], specific: true },
  { framework: "okhttp", kind: "http", role: "consumer", ref: "call", languages: JVM, target: /Request\.Builder\(\.\.\.\)(\.\w+\(\.\.\.\))*\.url$/, ident: [{ index: 0 }], proof: { modules: /^okhttp3/, fileImport: true } },
  { framework: "ktor client", kind: "http", role: "consumer", ref: "call", languages: ["kotlin"], target: new RegExp(`(^|\\.)(${VERB})$`), ident: [{ index: 0 }], method: "name",
    proof: { modules: /^io\.ktor\.client/, inits: /(^|\.)HttpClient$/ } },
  // ================= ASP.NET Core and .NET HttpClient =================
  { framework: "asp.net", kind: "http", role: "provider", ref: "decorate", languages: ["c_sharp"], target: /^(HttpGet|HttpPost|HttpPut|HttpDelete|HttpPatch|HttpHead|HttpOptions)$/, ident: [{ index: 0 }],
    method: "name", handler: "decorated", classPrefix: true, proof: { modules: /^Microsoft\.AspNetCore/, fileImport: true } },
  { framework: "asp.net minimal API", kind: "http", role: "provider", ref: "call", languages: ["c_sharp"], target: /(^|\.)Map(Get|Post|Put|Delete|Patch)$/, ident: [{ index: 0 }], method: "name", handler: { index: 1 }, groups: true, specific: true },
  { framework: ".NET HttpClient", kind: "http", role: "consumer", ref: "call", languages: ["c_sharp"], target: /(^|\.)(GetAsync|PostAsync|PutAsync|DeleteAsync|PatchAsync|GetStringAsync|GetByteArrayAsync|GetStreamAsync|GetFromJsonAsync|PostAsJsonAsync|PutAsJsonAsync|PatchAsJsonAsync|DeleteFromJsonAsync)$/,
    ident: [{ index: 0 }], method: "name", relative: true, proof: { modules: /^System\.Net\.Http/, inits: /(^|\.)HttpClient$/, fileImport: true } },
  // ================= Go: net/http, gin, echo, chi, fiber, gorilla; net/http client =================
  { framework: "go net/http", kind: "http", role: "provider", ref: "call", languages: ["go"], target: /(^|\.)(HandleFunc|Handle)$/, ident: [{ index: 0 }], handler: { index: 1 },
    partialIf: { re: /\.(Route|Mount)\(\s*"/, reason: "chi Route()/Mount() nesting is not followed" }, groups: true, proof: { modules: /^(net\/http|github\.com\/gorilla\/mux|github\.com\/go-chi\/chi(\/v5)?)$/, fileImport: true } },
  { framework: "gin/echo/fiber/chi", kind: "http", role: "provider", ref: "call", languages: ["go"], target: /(^|\.)(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|Get|Post|Put|Delete|Patch|Head|Options|Any|All)$/,
    ident: [{ index: 0 }], method: "name", handler: { index: -1 }, groups: true, minArgs: 2, partialIf: { re: /\.(Route|Mount)\(\s*"/, reason: "chi Route()/Mount() nesting is not followed" },
    proof: { modules: /^github\.com\/(gin-gonic\/gin|labstack\/echo(\/v4)?|gofiber\/fiber(\/v2)?|go-chi\/chi(\/v5)?)$/, fileImport: true } },
  { framework: "go net/http client", kind: "http", role: "consumer", ref: "call", languages: ["go"], target: /^http\.(Get|Post|Head|PostForm)$/, ident: [{ index: 0 }], method: "name", proof: { modules: /^net\/http$/, fileImport: true } },
  { framework: "go net/http client", kind: "http", role: "consumer", ref: "call", languages: ["go"], target: /^http\.NewRequest(WithContext)?$/, ident: [{ index: 1 }], method: "arg:0", proof: { modules: /^net\/http$/, fileImport: true } },
  { framework: "go net/http client", kind: "http", role: "consumer", ref: "call", languages: ["go"], target: /(^|\.)(Get|Post|Head)$/, ident: [{ index: 0 }], method: "name", proof: { modules: /^net\/http$/, inits: /^(http\.Client|&http\.Client|http\.DefaultClient)$/ } },
  // ================= Rust: axum, actix-web, rocket; reqwest =================
  { framework: "axum", kind: "http", role: "provider", ref: "call", languages: ["rust"], target: /(^|\.)route$/, ident: [{ index: 0 }], method: "argcall:1",
    partialIf: { re: /\.nest\(\s*"/, reason: "routers combined with .nest(\"...\") are not followed" }, proof: { modules: /^axum/, fileImport: true } },
  { framework: "actix-web/rocket", kind: "http", role: "provider", ref: "decorate", languages: ["rust"], target: /^(get|post|put|delete|patch|head|options)$/, ident: [{ index: 0 }], method: "name", handler: "decorated",
    partialIf: { re: /web::scope\(|\.mount\(\s*"\/[^"]/, reason: "actix web::scope() or rocket mount() adds a base path that is not followed" }, proof: { modules: /^(actix_web|rocket)/, fileImport: true } },
  { framework: "reqwest", kind: "http", role: "consumer", ref: "call", languages: ["rust"], target: /^reqwest\.(blocking\.)?get$/, ident: [{ index: 0 }], method: "name", specific: true },
  { framework: "reqwest", kind: "http", role: "consumer", ref: "call", languages: ["rust"], target: new RegExp(`(^|\\.)(${VERB})$`), ident: [{ index: 0 }], method: "name", proof: { modules: /^reqwest/, inits: /^reqwest\.(blocking\.)?Client\.(new|builder)/ } },
  // ================= Ruby: Rails routes.rb, Sinatra; Faraday, Net::HTTP, HTTParty =================
  { framework: "rails", kind: "http", role: "provider", ref: "call", languages: ["ruby"], target: new RegExp(`^(${VERB}|match)$`), ident: [{ index: 0 }], method: "name", handlerString: "rails", pathFilter: /(^|\/)config\/routes(\/[^/]+)?\.rb$/, specific: true,
    partialIf: { re: /^\s*(namespace|scope)\b/m, reason: "routes.rb uses namespace/scope blocks, which are not followed" } },
  { framework: "sinatra", kind: "http", role: "provider", ref: "call", languages: ["ruby"], target: new RegExp(`^(${VERB})$`), ident: [{ index: 0 }], method: "name", proof: { modules: /^sinatra(\/base)?$/, fileImport: true } },
  { framework: "faraday/httparty", kind: "http", role: "consumer", ref: "call", languages: ["ruby"], target: new RegExp(`(^|\\.)(${VERB})$`), ident: [{ index: 0 }], method: "name",
    proof: { modules: /^(faraday|httparty)$/, inits: /^(Faraday\.new|Faraday)$/ } },
  { framework: "Net::HTTP/HTTParty", kind: "http", role: "consumer", ref: "call", languages: ["ruby"], target: /^(Net\.HTTP\.(get|get_response|post_form|post)|HTTParty\.(get|post|put|delete|patch))$/, ident: [{ index: 0 }], method: "name", specific: true },
  // ================= PHP: Laravel, Slim; Guzzle =================
  { framework: "laravel", kind: "http", role: "provider", ref: "call", languages: ["php"], target: /(^|\.|\\)Route\.(get|post|put|patch|delete|options|any)$/, ident: [{ index: 0 }], method: "name", handlerString: "laravel", specific: true,
    partialIf: { re: /Route::(prefix|group)\(|->prefix\(|->group\(/, reason: "Route::prefix()/group() nesting is not followed" } },
  { framework: "slim", kind: "http", role: "provider", ref: "call", languages: ["php"], target: new RegExp(`(^|\\.)(${VERB}|any|map)$`), ident: [{ index: 0 }], method: "name", handler: { index: 1 },
    partialIf: { re: /->group\(/, reason: "Slim ->group() nesting is not followed" }, proof: { modules: /^\\?Slim/, fileImport: true } },
  { framework: "guzzle", kind: "http", role: "consumer", ref: "call", languages: ["php"], target: /(^|\.)(request|requestAsync)$/, ident: [{ index: 1 }], method: "arg:0", proof: { modules: /^\\?GuzzleHttp/, inits: /(GuzzleHttp\\Client|^\\?Client)$/ } },
  { framework: "guzzle", kind: "http", role: "consumer", ref: "call", languages: ["php"], target: new RegExp(`(^|\\.)(${VERB})(Async)?$`), ident: [{ index: 0 }], method: "name", proof: { modules: /^\\?GuzzleHttp/, inits: /(GuzzleHttp\\Client|^\\?Client)$/ } },
  // ================= ROS actions (one server per name, like services) =================
  // ---------------- ROS (topics and services) ----------------
  { framework: "rospy", kind: "ros", role: "provider", ref: "call", languages: PY, target: /(^|\.)Publisher$/, ident: [{ index: 0 }, { key: "name" }], proof: { modules: ROS_MODULES, fileImport: true } },
  { framework: "rospy", kind: "ros", role: "consumer", ref: "call", languages: PY, target: /(^|\.)Subscriber$/, ident: [{ index: 0 }, { key: "name" }], handler: { index: 2 }, proof: { modules: ROS_MODULES, fileImport: true } },
  { framework: "rospy", kind: "ros", role: "provider", ref: "call", languages: PY, target: /(^|\.)Service$/, ident: [{ index: 0 }], service: true, handler: { index: 2 }, proof: { modules: ROS_MODULES, fileImport: true } },
  { framework: "rospy", kind: "ros", role: "consumer", ref: "call", languages: PY, target: /(^|\.)ServiceProxy$/, ident: [{ index: 0 }], service: true, proof: { modules: ROS_MODULES, fileImport: true } },
  { framework: "rclpy", kind: "ros", role: "provider", ref: "call", languages: PY, target: /(^|\.|::)create_publisher$/, ident: [{ index: 1 }, { key: "topic" }], specific: true },
  { framework: "rclpy", kind: "ros", role: "consumer", ref: "call", languages: PY, target: /(^|\.|::)create_subscription$/, ident: [{ index: 1 }, { key: "topic" }], handler: { index: 2, key: "callback" }, specific: true },
  { framework: "rclpy", kind: "ros", role: "provider", ref: "call", languages: PY, target: /(^|\.|::)create_service$/, ident: [{ index: 1 }, { key: "srv_name" }], service: true, handler: { index: 2, key: "callback" }, specific: true },
  { framework: "rclpy", kind: "ros", role: "consumer", ref: "call", languages: PY, target: /(^|\.|::)create_client$/, ident: [{ index: 1 }, { key: "srv_name" }], service: true, specific: true },
  { framework: "rclcpp_action", kind: "ros", role: "provider", ref: "call", languages: C, target: /(^|\.|::)rclcpp_action(\.|::)create_server$/, identFirstStr: true, service: true, specific: true },
  { framework: "rclcpp_action", kind: "ros", role: "consumer", ref: "call", languages: C, target: /(^|\.|::)rclcpp_action(\.|::)create_client$/, identFirstStr: true, service: true, specific: true },
  { framework: "rclpy.action", kind: "ros", role: "provider", ref: "call", languages: PY, target: /(^|\.)ActionServer$/, ident: [{ index: 2 }, { key: "action_name" }], service: true, proof: { modules: ROS_MODULES, fileImport: true } },
  { framework: "rclpy.action", kind: "ros", role: "consumer", ref: "call", languages: PY, target: /(^|\.)ActionClient$/, ident: [{ index: 2 }, { key: "action_name" }], service: true, proof: { modules: ROS_MODULES, fileImport: true } },
  // rclcpp: the message type is a template argument, so the topic is the first argument
  { framework: "rclcpp", kind: "ros", role: "provider", ref: "call", languages: C, target: /(^|\.|::|->)create_publisher$/, ident: [{ index: 0 }], specific: true },
  { framework: "rclcpp", kind: "ros", role: "consumer", ref: "call", languages: C, target: /(^|\.|::|->)create_subscription$/, ident: [{ index: 0 }], specific: true },
  { framework: "rclcpp", kind: "ros", role: "provider", ref: "call", languages: C, target: /(^|\.|::|->)create_service$/, ident: [{ index: 0 }], service: true, specific: true },
  { framework: "rclcpp", kind: "ros", role: "consumer", ref: "call", languages: C, target: /(^|\.|::|->)create_client$/, ident: [{ index: 0 }], service: true, specific: true },
  { framework: "roscpp", kind: "ros", role: "provider", ref: "call", languages: C, target: /(^|\.|::)advertise$/, ident: [{ index: 0 }], proof: { modules: ROS_MODULES, fileImport: true } },
  { framework: "roscpp", kind: "ros", role: "provider", ref: "call", languages: C, target: /(^|\.|::)advertiseService$/, ident: [{ index: 0 }], service: true, proof: { modules: ROS_MODULES, fileImport: true } },
  { framework: "roscpp", kind: "ros", role: "consumer", ref: "call", languages: C, target: /(^|\.|::)serviceClient$/, ident: [{ index: 0 }], service: true, proof: { modules: ROS_MODULES, fileImport: true } },
  { framework: "roscpp", kind: "ros", role: "consumer", ref: "call", languages: C, target: /(^|\.|::)subscribe$/, ident: [{ index: 0 }], proof: { modules: ROS_MODULES, fileImport: true } },
  // rclc/rcl: (&entity, &node, type_support, "name", ...): the name is the fourth argument
  { framework: "rclc (micro-ROS)", kind: "ros", role: "provider", ref: "call", languages: C, target: /^(rclc_publisher_init\w*|rcl_publisher_init)$/, ident: [{ index: 3 }], specific: true },
  { framework: "rclc (micro-ROS)", kind: "ros", role: "consumer", ref: "call", languages: C, target: /^(rclc_subscription_init\w*|rcl_subscription_init)$/, ident: [{ index: 3 }], specific: true },
  { framework: "rclc (micro-ROS)", kind: "ros", role: "provider", ref: "call", languages: C, target: /^rclc_service_init\w*$/, ident: [{ index: 3 }], service: true, specific: true },
  { framework: "rclc (micro-ROS)", kind: "ros", role: "consumer", ref: "call", languages: C, target: /^rclc_client_init\w*$/, ident: [{ index: 3 }], service: true, specific: true },

  // ---------------- MQTT ----------------
  { framework: "paho/mqtt.js/aiomqtt", kind: "queue", role: "provider", ref: "call", languages: [...PY, ...JS], target: /(^|\.)(publish|publishAsync)$/, ident: [{ index: 0 }, { key: "topic" }],
    topicShape: true, proof: { modules: MQTT_MODULES, inits: /(^|\.)(Client|connect|connectAsync|MqttClient|AsyncClient)$/, fileImport: true } },
  { framework: "paho/mqtt.js/aiomqtt", kind: "queue", role: "consumer", ref: "call", languages: [...PY, ...JS], target: /(^|\.)(subscribe|subscribeAsync|message_callback_add)$/, ident: [{ index: 0 }, { key: "topic" }, { key: "sub" }],
    topicShape: true, proof: { modules: MQTT_MODULES, inits: /(^|\.)(Client|connect|connectAsync|MqttClient|AsyncClient)$/, fileImport: true } },
  { framework: "ESP-IDF esp_mqtt", kind: "queue", role: "provider", ref: "call", languages: C, target: /^esp_mqtt_client_(publish|enqueue)$/, ident: [{ index: 1 }], specific: true },
  { framework: "ESP-IDF esp_mqtt", kind: "queue", role: "consumer", ref: "call", languages: C, target: /^esp_mqtt_client_subscribe(_single)?$/, ident: [{ index: 1 }], specific: true },
  { framework: "mosquitto", kind: "queue", role: "provider", ref: "call", languages: C, target: /^mosquitto_publish(_v5)?$/, ident: [{ index: 2 }], specific: true },
  { framework: "mosquitto", kind: "queue", role: "consumer", ref: "call", languages: C, target: /^mosquitto_subscribe(_v5|_multiple)?$/, ident: [{ index: 2 }], specific: true },
  { framework: "Paho C", kind: "queue", role: "provider", ref: "call", languages: C, target: /^MQTT(Async)?Client_publish(Message)?\d*$/, ident: [{ index: 1 }], specific: true },
  { framework: "Paho C", kind: "queue", role: "consumer", ref: "call", languages: C, target: /^MQTT(Async)?Client_subscribe\d*$/, ident: [{ index: 1 }], specific: true },
  { framework: "PubSubClient / Paho C++ (Arduino)", kind: "queue", role: "provider", ref: "call", languages: C, target: /(^|\.|->)publish$/, ident: [{ index: 0 }], topicShape: true, proof: { modules: MQTT_MODULES, fileImport: true } },
  { framework: "PubSubClient / Paho C++ (Arduino)", kind: "queue", role: "consumer", ref: "call", languages: C, target: /(^|\.|->)subscribe$/, ident: [{ index: 0 }], topicShape: true, proof: { modules: MQTT_MODULES, fileImport: true } },

  // ---------------- Kafka ----------------
  { framework: "kafka-python/confluent-kafka/aiokafka", kind: "queue", bus: "kafka", role: "provider", ref: "call", languages: PY, target: /(^|\.)(send|send_and_wait|produce)$/, ident: [{ index: 0 }, { key: "topic" }],
    proof: { modules: /^(kafka|confluent_kafka|aiokafka)(\.|$)/, inits: /(^|\.)(KafkaProducer|Producer|AIOKafkaProducer|SerializingProducer)$/ } },
  { framework: "kafka-python/aiokafka", kind: "queue", bus: "kafka", role: "consumer", ref: "call", languages: PY, target: /(^|\.)(KafkaConsumer|AIOKafkaConsumer)$/, identAll: true, proof: { modules: /^(kafka|aiokafka)(\.|$)/ } },
  { framework: "kafka-python/confluent-kafka/aiokafka", kind: "queue", bus: "kafka", role: "consumer", ref: "call", languages: PY, target: /(^|\.)subscribe$/, identAll: true, ident: [{ index: 0 }, { key: "topics" }],
    proof: { modules: /^(kafka|confluent_kafka|aiokafka)(\.|$)/, inits: /(^|\.)(KafkaConsumer|Consumer|AIOKafkaConsumer|DeserializingConsumer)$/ } },
  { framework: "kafkajs", kind: "queue", bus: "kafka", role: "provider", ref: "call", languages: JS, target: /(^|\.)(send|sendBatch)$/, identLiteral: true, proof: { modules: /^kafkajs$/, fileImport: true } },
  { framework: "kafkajs", kind: "queue", bus: "kafka", role: "consumer", ref: "call", languages: JS, target: /(^|\.)subscribe$/, identLiteral: true, proof: { modules: /^kafkajs$/, fileImport: true } },
  // ---------------- AMQP / RabbitMQ (default exchange: the routing key is the queue) ----------------
  { framework: "pika", kind: "queue", bus: "amqp", role: "provider", ref: "call", languages: PY, target: /(^|\.)basic_publish$/, ident: [{ key: "routing_key" }, { index: 1 }], defaultExchange: { key: "exchange", index: 0 },
    proof: { modules: /^(pika|aio_pika|kombu)(\.|$)/, fileImport: true } },
  { framework: "pika", kind: "queue", bus: "amqp", role: "consumer", ref: "call", languages: PY, target: /(^|\.)basic_consume$/, ident: [{ key: "queue" }, { index: 0 }], proof: { modules: /^(pika|aio_pika|kombu)(\.|$)/, fileImport: true } },
  { framework: "amqplib", kind: "queue", bus: "amqp", role: "provider", ref: "call", languages: JS, target: /(^|\.)sendToQueue$/, ident: [{ index: 0 }], proof: { modules: /^(amqplib|amqplib\/callback_api|amqp-connection-manager)$/, fileImport: true } },
  { framework: "amqplib", kind: "queue", bus: "amqp", role: "consumer", ref: "call", languages: JS, target: /(^|\.)consume$/, ident: [{ index: 0 }], handler: { index: 1 }, proof: { modules: /^(amqplib|amqplib\/callback_api|amqp-connection-manager)$/, fileImport: true } },
  // ---------------- Redis pub/sub and streams ----------------
  { framework: "redis-py/ioredis/node-redis", kind: "queue", bus: "redis", role: "provider", ref: "call", languages: [...PY, ...JS], target: /(^|\.)publish$/, ident: [{ index: 0 }, { key: "channel" }],
    proof: { modules: /^(redis|redis\.asyncio|aioredis|ioredis|@redis\/client)(\.|$)/, inits: /(^|\.)(Redis|StrictRedis|from_url|createClient|Cluster)$/ } },
  { framework: "redis-py/ioredis/node-redis", kind: "queue", bus: "redis", role: "consumer", ref: "call", languages: [...PY, ...JS], target: /(^|\.)(subscribe|psubscribe|pSubscribe)$/, identAll: true, ident: [{ index: 0 }],
    proof: { modules: /^(redis|redis\.asyncio|aioredis|ioredis|@redis\/client)(\.|$)/, inits: /(^|\.)(Redis|StrictRedis|from_url|createClient|Cluster|pubsub|duplicate)$/, fileImport: true }, topicShape: true },
  { framework: "redis streams", kind: "queue", bus: "redis-stream", role: "provider", ref: "call", languages: [...PY, ...JS], target: /(^|\.)(xadd|xAdd)$/, ident: [{ index: 0 }, { key: "name" }],
    proof: { modules: /^(redis|redis\.asyncio|aioredis|ioredis|@redis\/client)(\.|$)/, fileImport: true } },
  // ---------------- NATS ----------------
  { framework: "nats", kind: "queue", bus: "nats", role: "provider", ref: "call", languages: [...PY, ...JS], target: /(^|\.)(publish|request)$/, ident: [{ index: 0 }, { key: "subject" }], proof: { modules: /^(nats|nats\.aio\.client|nats\.ws)(\.|$)/, inits: /(^|\.)(connect|NATS)$/, fileImport: true } },
  { framework: "nats", kind: "queue", bus: "nats", role: "consumer", ref: "call", languages: [...PY, ...JS], target: /(^|\.)subscribe$/, ident: [{ index: 0 }, { key: "subject" }], handler: { key: "cb" }, proof: { modules: /^(nats|nats\.aio\.client|nats\.ws)(\.|$)/, inits: /(^|\.)(connect|NATS)$/, fileImport: true } },
  // ---------------- Socket.IO events ----------------
  { framework: "socket.io", kind: "queue", bus: "socketio", role: "provider", ref: "call", languages: [...PY, ...JS], target: /(^|\.)emit$|^emit$/, ident: [{ index: 0 }, { key: "event" }], exclude: SOCKETIO_RESERVED,
    proof: { modules: /^(socketio|flask_socketio|python_socketio|socket\.io|socket\.io-client)(\.|$)/, fileImport: true } },
  { framework: "socket.io", kind: "queue", bus: "socketio", role: "consumer", ref: "call", languages: [...PY, ...JS], target: /(^|\.)on$/, ident: [{ index: 0 }], handler: { index: 1, key: "handler" }, exclude: SOCKETIO_RESERVED,
    proof: { modules: /^(socketio|flask_socketio|python_socketio|socket\.io|socket\.io-client)(\.|$)/, fileImport: true } },
  { framework: "python-socketio/flask-socketio", kind: "queue", bus: "socketio", role: "consumer", ref: "decorate", languages: PY, target: /(^|\.)on$/, ident: [{ index: 0 }], handler: "decorated", exclude: SOCKETIO_RESERVED,
    proof: { modules: /^(socketio|flask_socketio)(\.|$)/, fileImport: true } },
];

/** Router objects and where their own prefix is written (prefix composition). */
export interface RouterCtor { framework: string; languages: string[]; callee: RegExp; prefix?: ArgPos[]; isApp?: boolean }
export const ROUTER_CTORS: RouterCtor[] = [
  { framework: "fastapi", languages: PY, callee: /(^|\.)APIRouter$/, prefix: [{ key: "prefix" }] },
  { framework: "flask", languages: PY, callee: /(^|\.)Blueprint$/, prefix: [{ key: "url_prefix" }] },
  { framework: "fastapi/flask/starlette/quart/sanic", languages: PY, callee: /(^|\.)(FastAPI|Flask|Starlette|Quart|Sanic)$/, isApp: true },
  { framework: "express", languages: JS, callee: /^(express\.)?Router$/ },
  { framework: "express/koa/fastify", languages: JS, callee: /^(express|Koa|Fastify|fastify|Hono)$/, isApp: true },
];

/** Calls that mount a router under a prefix: `app.include_router(r, prefix=)`, `register_blueprint(bp, url_prefix=)`, `app.use("/api", r)`. */
export interface MountRow { framework: string; languages: string[]; target: RegExp; router: ArgPos; prefix?: ArgPos[]; /** Flask: the mount prefix replaces the blueprint's own. */ replaces?: boolean }
export const MOUNTS: MountRow[] = [
  { framework: "fastapi", languages: PY, target: /(^|\.)include_router$/, router: { index: 0, key: "router" }, prefix: [{ key: "prefix" }] },
  { framework: "flask", languages: PY, target: /(^|\.)register_blueprint$/, router: { index: 0, key: "blueprint" }, prefix: [{ key: "url_prefix" }], replaces: true },
  { framework: "express", languages: JS, target: /(^|\.)use$/, router: { index: -1 }, prefix: [{ index: 0 }] },
];

/** Class-level prefixes for decorator/annotation routes: NestJS `@Controller("users")`. */
export const CLASS_PREFIXES: { framework: string; languages: string[]; target: RegExp; prefix: ArgPos[] }[] = [
  { framework: "nestjs", languages: JS, target: /^Controller$/, prefix: [{ index: 0 }, { key: "path" }] },
  { framework: "spring", languages: JVM, target: /^RequestMapping$/, prefix: [{ index: 0 }, { key: "value" }, { key: "path" }] },
  { framework: "jax-rs", languages: JVM, target: /^Path$/, prefix: [{ index: 0 }, { key: "value" }] },
  { framework: "asp.net", languages: ["c_sharp"], target: /^Route$/, prefix: [{ index: 0 }, { key: "template" }] },
];

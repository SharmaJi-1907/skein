import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as path from "node:path";
import type { FoundRuntime } from "./runtime.js";

/**
 * The engine child process: the same MCP stdio server agents use, so the extension is a client of one protocol.
 * Crash-aware: when the child exits unexpectedly the client is dropped, listeners are told, and the next call starts a
 * fresh process (with a restart budget so a crash loop does not spin). Calls carry timeouts; `stop()` kills the child.
 */

export class EngineError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

export interface EngineOptions {
  /** Resolves the runtime to use (cached by the caller). Throws EngineError("no_runtime") with a user-facing message. */
  runtime: () => Promise<FoundRuntime>;
  /** Absolute path of the engine entry (bundle). */
  entry: string;
  log: (line: string) => void;
  version: string;
}

export interface CallOptions { timeoutMs?: number; signal?: AbortSignal }

export class Engine {
  private client: Client | null = null;
  private starting: Promise<Client> | null = null;
  private stopping = false;
  private generation = 0;
  private crashes: number[] = [];
  private crashListeners: ((info: { code: string; detail: string }) => void)[] = [];
  private startListeners: (() => void)[] = [];
  private stderrTail = "";
  pid: number | null = null;
  runtimeInfo: FoundRuntime | null = null;

  constructor(private readonly o: EngineOptions) {}

  onCrash(fn: (info: { code: string; detail: string }) => void): void { this.crashListeners.push(fn); }
  onStart(fn: () => void): void { this.startListeners.push(fn); }
  get running(): boolean { return this.client !== null; }
  /** Point at another engine entry (setting changed); takes effect at the next start. */
  updateEntry(entry: string): void { this.o.entry = entry; }

  /** The command line agents can use to start the same engine (for MCP registration). */
  async commandLine(): Promise<{ command: string; args: string[]; env: Record<string, string> }> {
    // The entry is passed to node as its first argument: never let it be read as an option (`--eval=...`).
    if (!path.isAbsolute(this.o.entry) || this.o.entry.startsWith("-")) throw new EngineError(`The Skein engine entry "${this.o.entry}" is not an absolute file path; not starting it.`, "engine_start_failed");
    const rt = await this.o.runtime();
    return { command: rt.candidate.path, args: [this.o.entry, "mcp"], env: { ...(rt.candidate.env ?? {}), NODE_NO_WARNINGS: "1" } };
  }

  private async start(): Promise<Client> {
    const recent = this.crashes.filter((t) => Date.now() - t < 60_000);
    if (recent.length >= 5) throw new EngineError("The Skein engine crashed 5 times in the last minute; it will not be restarted automatically. See the Skein output channel, then run \"Skein: Restart Engine\".", "crash_loop");
    const rt = await this.o.runtime();
    this.runtimeInfo = rt;
    const { command, args, env } = await this.commandLine();
    const gen = ++this.generation;
    this.o.log(`starting engine (${rt.candidate.source} runtime, Node ${rt.version}): ${command} ${args.join(" ")}`);
    const baseEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "ELECTRON_RUN_AS_NODE" && k !== "NODE_OPTIONS") baseEnv[k] = v;
    const transport = new StdioClientTransport({ command, args, env: { ...baseEnv, ...env }, stderr: "pipe" });
    const client = new Client({ name: "skein-editor", version: this.o.version });
    client.onclose = () => {
      if (gen !== this.generation) return; // an older process we replaced
      const wasRunning = this.client !== null || this.starting !== null;
      this.client = null; this.starting = null; this.pid = null;
      if (this.stopping || !wasRunning) return;
      this.crashes.push(Date.now());
      const detail = this.stderrTail.trim().split("\n").slice(-3).join(" | ");
      this.o.log(`engine exited unexpectedly${detail ? `: ${detail}` : ""}`);
      for (const l of this.crashListeners) l({ code: "engine_exited", detail });
    };
    transport.stderr?.on("data", (d: Buffer) => {
      const s = d.toString(); this.stderrTail = (this.stderrTail + s).slice(-4000);
      for (const line of s.split("\n")) if (line.trim() && !/ExperimentalWarning|--trace-warnings/.test(line)) this.o.log(`[engine] ${line}`);
    });
    try {
      await client.connect(transport);
    } catch (e) {
      this.generation++; // ignore the close event of the failed attempt
      try { await transport.close(); } catch { /* already gone */ }
      const tail = this.stderrTail.trim().split("\n").slice(-2).join(" ");
      throw new EngineError(`The Skein engine did not start: ${(e as Error).message}${tail ? ` (${tail})` : ""}`, "engine_start_failed");
    }
    this.pid = transport.pid ?? null;
    this.client = client;
    for (const l of this.startListeners) l();
    return client;
  }

  private async get(): Promise<Client> {
    if (this.client) return this.client;
    this.stopping = false;
    if (!this.starting) this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  /** Call a tool; returns its structured result, throws EngineError with the tool's error code. */
  async call<T = unknown>(name: string, args: Record<string, unknown>, opts: CallOptions = {}): Promise<T> {
    const c = await this.get();
    let r: { structuredContent?: unknown; isError?: boolean; content?: { type: string; text?: string }[] };
    try {
      r = await c.callTool({ name, arguments: args }, undefined, { timeout: opts.timeoutMs ?? 120_000, ...(opts.signal ? { signal: opts.signal } : {}) }) as typeof r;
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      if (opts.signal?.aborted) throw new EngineError("cancelled", "cancelled");
      if (/timed out|-32001/i.test(msg)) throw new EngineError(`Skein engine did not answer ${name} in time`, "timeout");
      if (!this.client) throw new EngineError(`The Skein engine stopped while answering ${name}; it restarts on the next request.`, "engine_exited");
      throw new EngineError(msg, "engine_error");
    }
    let data = r.structuredContent as unknown;
    if (data === undefined) {
      const text = r.content?.find((x) => x.type === "text")?.text;
      try { data = text ? JSON.parse(text) : null; } catch { data = { error: { code: "bad_output", message: text ?? "no output" } }; }
    }
    const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
    if (r.isError || err) throw new EngineError(err?.message ?? "engine error", err?.code ?? "engine_error");
    return data as T;
  }

  /** Kill the child. The next call starts a new one. */
  async stop(): Promise<void> {
    this.stopping = true;
    const c = this.client; this.client = null; this.pid = null;
    this.generation++;
    if (c) { try { await c.close(); } catch { /* already gone */ } }
  }

  /** Kill and forget crash history (manual restart). */
  async restart(): Promise<void> { await this.stop(); this.crashes = []; this.stopping = false; }
}

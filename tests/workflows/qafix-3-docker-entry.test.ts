import { describe, it, expect } from "vitest";
import { indexFixture } from "../helpers.js";
import { impactReport } from "../../src/application/query.js";

/**
 * QA 2026-11-29, bug 3: a Dockerfile CMD/ENTRYPOINT fact sat on the Dockerfile node (f2: `python -m robot.main`), so a
 * trace from it reached nothing. The literal command now maps to the project file it runs when that is provable, and
 * stays on the Dockerfile with the reason otherwise.
 */
type Ep = ReturnType<Awaited<ReturnType<typeof indexFixture>>["store"]["entryPointsResolved"]>[number];
const docker = (eps: Ep[]) => eps.filter((e) => e.key.startsWith("docker "));

describe("qafix 3: Docker entry points resolve to the project file the command runs", () => {
  it("f2: python -m robot.main → robot/main.py, and tracing from it finds its dependencies", async () => {
    const { store } = await indexFixture("f2_multi_python");
    const [ep] = docker(store.entryPointsResolved());
    expect(ep!.path).toBe("robot/main.py");
    expect(ep!.value).toBe('["python", "-m", "robot.main"] → robot/main.py  (Dockerfile:4)');
    expect(ep!.nodeId).not.toBeNull();
    const n = store.getNode(ep!.nodeId!)!;
    expect(n.anchor?.path).toBe("robot/main.py");
    const r = impactReport(store, ep!.nodeId!, "forward")!;
    expect("hops" in r && r.hops.length).toBeGreaterThan(0);
    store.close();
  });

  it("f102: python -m through WORKDIR/COPY, an absolute script path, and an installed module kept on the Dockerfile", async () => {
    const { store } = await indexFixture("f102_docker_python");
    const eps = docker(store.entryPointsResolved());
    const by = (p: string) => eps.find((e) => e.value.includes(p))!;
    expect(by("svc.main").path).toBe("svc/main.py");
    expect(by("/app/tools/run.py").path).toBe("tools/run.py");
    expect(by("/app/tools/run.py").nodeId).not.toBeNull();
    const miss = by("gunicorn_like.app");
    expect(miss.path).toBe("Dockerfile.missing");
    expect(miss.line).toBe(2);
    expect(miss.value).toMatch(/not traced into the project: module gunicorn_like\.app is not a project file/);
    const r = impactReport(store, by("svc.main").nodeId!, "forward")!;
    expect("hops" in r && r.hops.map((h) => h.node.qualifiedName)).toContain("step");
    store.close();
  });

  it("f103: node dist/x.js → its TypeScript source via tsconfig outDir/rootDir; ./scripts/x; java -jar, PATH programs, shell lines and ignored bin/ stay with a reason", async () => {
    const { store } = await indexFixture("f103_docker_node");
    const eps = docker(store.entryPointsResolved());
    const at = (file: string) => eps.find((e) => e.value.includes(`(${file}:`) || e.path === file)!;
    expect(at("Dockerfile").path).toBe("src/server.ts");
    expect(at("Dockerfile").nodeId).not.toBeNull();
    expect(at("Dockerfile.cli").path).toBe("scripts/start.sh");
    expect(at("Dockerfile.java").value).toMatch(/not traced into the project: java runs a built archive/);
    expect(at("Dockerfile.gunicorn").value).toMatch(/gunicorn is a program on PATH/);
    expect(at("Dockerfile.shell").value).toMatch(/a shell command line/);
    expect(at("Dockerfile.tool").value).toMatch(/\.\/bin\/tool is not a file Skein indexed/);
    for (const f of ["Dockerfile.java", "Dockerfile.gunicorn", "Dockerfile.shell", "Dockerfile.tool"]) expect(at(f).path).toBe(f);
    store.close();
  });
});

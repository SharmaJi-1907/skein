import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Every test makes throwaway folders under the system temp folder. Give the run one folder of its own and remove it at the end. */
export default function setup(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "skein-tests-")); const before = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  return () => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); };
}

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { uvCommand } from "../local/jobs.ts";

/** The desktop app bundles uv (scripts/fetch-uv.ts) so research runs with nothing installed. */
describe("bundled uv", () => {
  it("uses the copy the shell passes in, and falls back to uv on PATH", () => {
    const d = mkdtempSync(join(tmpdir(), "uv-"));
    const bin = join(d, "uv");
    writeFileSync(bin, "");
    expect(uvCommand({ SAVANT_UV: bin })).toBe(bin);
    expect(uvCommand({ SAVANT_UV: join(d, "missing") })).toBe("uv");
    expect(uvCommand({})).toBe("uv");
  });

  it("the release pins uv's version and every archive's checksum, and bundles it as a sidecar", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("scripts/fetch-uv.ts", "utf8");
    expect(src).toMatch(/UV_VERSION = "\d+\.\d+\.\d+"/);
    expect([...src.matchAll(/sha256: "[0-9a-f]{64}"/g)].length).toBe(5);
    expect(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8")).toContain('"binaries/uv"');
    expect(readFileSync(".github/workflows/release.yml", "utf8")).toContain(
      "scripts/fetch-uv.ts ${{ matrix.target }}",
    );
    expect(readFileSync("desktop/src-tauri/src/lib.rs", "utf8")).toMatch(/SAVANT_UV/);
  });
});

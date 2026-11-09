import type { statfsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultBackupDir } from "../local/backup.ts";
import { DISK_HOLD_BYTES, DISK_WARN_BYTES, diskState, freeBytes } from "../local/disk.ts";
import { readiness } from "../src/cortex/readiness.ts";

/** BLINDSPOTS §2/§3: a full disk holds new trades before SQLite writes fail; backups land somewhere sensible. */
const fake = (bavail: number, bsize = 4096) => (() => ({ bavail, bsize })) as unknown as typeof statfsSync;

describe("free disk space", () => {
  it("reads free bytes from statfs, and null when the OS won't say", () => {
    expect(freeBytes("/x", fake(1000))).toBe(4_096_000);
    expect(
      freeBytes("/x", (() => {
        throw new Error("nope");
      }) as unknown as typeof statfsSync),
    ).toBeNull();
  });

  it("warns below 2 GB and holds below 500 MB", () => {
    expect(diskState(DISK_WARN_BYTES + 1)).toBe("ok");
    expect(diskState(DISK_WARN_BYTES - 1)).toBe("low");
    expect(diskState(DISK_HOLD_BYTES - 1)).toBe("hold");
    expect(diskState(null)).toBe("unknown");
  });

  it("a nearly full disk is the first thing the ready banner names", () => {
    const r = readiness({
      killed: false,
      diskFull: true,
      license: { required: true, ok: false },
      realAccount: true,
      termsAccepted: false,
      modelsOk: true,
      account: null,
      warmingUp: true,
    });
    expect(r.ready).toBe(false);
    expect(r.headline).toMatch(/Disk almost full/);
    expect(r.detail).toMatch(/keep their stops/);
  });
});

describe("savant backup default folder", () => {
  it("is Documents when it exists, else the home folder (never the shell's current folder)", () => {
    expect(defaultBackupDir("/home/u", () => true)).toBe("/home/u/Documents");
    expect(defaultBackupDir("/home/u", () => false)).toBe("/home/u");
  });
});

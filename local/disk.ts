import { statfsSync } from "node:fs";

/**
 * Free disk space under the Savant home (BLINDSPOTS §2). SQLite writes start failing when the disk fills, and a robot
 * that can't record its own fills is unsafe, so below `DISK_HOLD_BYTES` new entries wait (exits and stops never do).
 */
export const DISK_WARN_BYTES = 2 * 1024 ** 3;
export const DISK_HOLD_BYTES = 500 * 1024 ** 2;

/** Free bytes available to this user on the volume that holds `path`; null when the OS won't say. */
export function freeBytes(path: string, statfs: typeof statfsSync = statfsSync): number | null {
  try {
    const s = statfs(path);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

export type DiskState = "ok" | "low" | "hold" | "unknown";

export function diskState(free: number | null): DiskState {
  if (free === null) return "unknown";
  if (free < DISK_HOLD_BYTES) return "hold";
  if (free < DISK_WARN_BYTES) return "low";
  return "ok";
}

export const gb = (b: number) => `${(b / 1024 ** 3).toFixed(b < 10 * 1024 ** 3 ? 1 : 0)} GB`;

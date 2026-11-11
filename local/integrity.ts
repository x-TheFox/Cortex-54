import { createHash, randomInt } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tierOf } from "../src/license/format.ts";
import { type LicenseState, licensePath, readLicense } from "./license.ts";

/**
 * ADR-126: a second, native opinion on the licence, and what happens when the two disagree.
 *
 * The desktop shell (Rust, desktop/src-tauri) checks the brain bundle's hash before it runs it (ADR-089) and also
 * verifies license.json itself with the publisher key compiled into the shell. It passes its verdict to the brain as
 * SAVANT_NATIVE_LICENSE:
 *   off                     a build without a publisher key (nothing to compare)
 *   none                    no licence file when the shell started
 *   ok:<sha256>:<tier>      the file with that hash verified, and unlocks that tier
 *   invalid:<sha256>        the file with that hash did not verify
 * The brain compares only while license.json still has the hash the shell saw (a licence activated or renewed after
 * launch is checked again at the next start), so an honest install never disagrees with itself.
 *
 * A disagreement means the brain's own check was changed (a patched bundle, a swapped public key). The app does not
 * crash or say which check failed: after a random delay of 6 to 48 hours it quietly holds new entries and falls back
 * to the Standard tier, the same state as a lapsed licence. Open positions keep their stops and exits (U4); holding
 * entries is always safe.
 */

export type NativeVerdict =
  | { kind: "off" | "none" | "absent" }
  | { kind: "ok"; sha: string; tier: string }
  | { kind: "invalid"; sha: string };

export function nativeVerdict(env: NodeJS.ProcessEnv = process.env): NativeVerdict {
  const v = env.SAVANT_NATIVE_LICENSE;
  if (!v) return { kind: "absent" }; // headless image, CLI from source: no shell, nothing to compare
  if (v === "off" || v === "none") return { kind: v };
  const ok = /^ok:([0-9a-f]{64}):(standard|growth|enterprise)$/.exec(v);
  if (ok) return { kind: "ok", sha: ok[1] as string, tier: ok[2] as string };
  const bad = /^invalid:([0-9a-f]{64})$/.exec(v);
  if (bad) return { kind: "invalid", sha: bad[1] as string };
  return { kind: "invalid", sha: "" }; // a value the shell never writes
}

const fileSha = (home: string): string | null => {
  try {
    return createHash("sha256")
      .update(readFileSync(licensePath(home)))
      .digest("hex");
  } catch {
    return null;
  }
};

/** True when the brain's licence verdict contradicts the shell's for the same file. */
export function disagrees(home: string, st: LicenseState, native: NativeVerdict): boolean {
  if (!st.required || !st.ok) return false; // nothing unlocked: nothing to protect
  // absent/off: nothing to compare; none: the file appeared after launch and is checked at the next start
  if (!("sha" in native)) return false;
  const sha = fileSha(home);
  if (sha === null || sha !== native.sha) return false; // renewed since launch
  return native.kind === "invalid" || native.tier !== tierOf(st.license);
}

/** Where the delayed hold is kept (a plain name on purpose). */
const statePath = (home: string) => join(home, "license-sync.json");

interface Hold {
  since: number;
  at: number;
}

/**
 * Called on every licence read. Returns true once a disagreement has lasted past its random delay. The record
 * survives restarts (deleting it only restarts the delay) and clears itself when the verdicts agree again.
 */
export function heldByIntegrity(
  home: string,
  st: LicenseState,
  now = Date.now(),
  native = nativeVerdict(),
): boolean {
  const p = statePath(home);
  if (!disagrees(home, st, native)) {
    if (existsSync(p)) rmSync(p, { force: true });
    return false;
  }
  let h: Hold | null = null;
  try {
    h = JSON.parse(readFileSync(p, "utf8")) as Hold;
  } catch {
    h = null;
  }
  if (!h || !Number.isFinite(h.at)) {
    h = { since: now, at: now + randomInt(6 * 3_600_000, 48 * 3_600_000) };
    try {
      writeFileSync(p, `${JSON.stringify(h)}\n`, { mode: 0o600 });
    } catch {
      /* read-only home: the delay restarts with the process, the hold still comes */
    }
  }
  return now >= h.at;
}

/** The licence state the rest of the app sees: a held install looks exactly like one without a valid licence. */
export function effectiveLicense(home: string, st: LicenseState, now = Date.now()): LicenseState {
  if (!heldByIntegrity(home, st, now)) return st;
  return {
    required: true,
    ok: false,
    reason:
      "Savant needs to check its licence. Sign in again from Settings → Licence, or reinstall from getsavant.pro.",
  };
}

/** readLicense with the integrity hold applied: what every entry gate and status screen uses. */
export const readEffectiveLicense = (home: string, now = Date.now()): LicenseState =>
  effectiveLicense(home, readLicense(home, undefined, now), now);

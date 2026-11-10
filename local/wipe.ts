/** Reset (ADR-076): delete the Savant home and its keychain item. Refuses anything that isn't a Savant home. */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configPath } from "./config.ts";
import { accountFor, type SecretBackend, secretBackend } from "./keychain.ts";

export function wipeHome(home: string, secrets: SecretBackend = secretBackend(home)): void {
  if (!existsSync(configPath(home)) && !existsSync(join(home, "hot.sqlite")))
    throw new Error(`${home} doesn't look like a Savant home`);
  try {
    secrets.del(accountFor(home));
  } catch {
    /* no keychain item */
  }
  rmSync(home, { recursive: true, force: true });
}

/**
 * ADR-073: changes made outside the app (an agent running `savant llm add`, `savant setup --set …`) apply live.
 * `check()` is what each file-watch tick runs: reload only when config.json now holds something new.
 */
import { type LocalConfig, loadConfig } from "./config.ts";

export class ConfigWatch {
  private seen: string;
  constructor(
    private readonly home: string,
    cfg: LocalConfig,
    private readonly onChange: () => void,
    private readonly busy: () => boolean,
  ) {
    this.seen = JSON.stringify(cfg);
  }
  /** The app saved this config itself: don't treat it as an outside change. */
  mark(cfg: LocalConfig): void {
    this.seen = JSON.stringify(cfg);
  }
  check(): boolean {
    try {
      const next = loadConfig(this.home);
      if (!next || JSON.stringify(next) === this.seen || this.busy()) return false;
      this.seen = JSON.stringify(next);
      this.onChange();
      return true;
    } catch {
      return false; // half-written file: the next tick reads it whole
    }
  }
}

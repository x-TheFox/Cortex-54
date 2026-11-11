/**
 * Cassettes for the court replay (audit PROMPT §6.2): every model HTTP request/response is recorded to a JSONL file,
 * keyed by SHA-256 of (url host+path, request body). In replay mode responses come only from the cassette; a request
 * with no entry stops the run (`CassetteMiss`) instead of reaching the network, so a changed prompt can never quietly
 * call a live model.
 *
 * Stored per entry: key, seq, host+path (never the query string, which can carry API keys), status, content-type, body.
 * Request headers are never stored. Repeated identical requests are replayed in the order they were recorded.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type Fetcher = (u: string, init?: RequestInit) => Promise<Response>;

export class CassetteMiss extends Error {
  constructor(
    readonly key: string,
    readonly where: string,
    why: string,
  ) {
    super(`cassette miss: prompt changed? ${why} (${where}, key ${key.slice(0, 12)})`);
    this.name = "CassetteMiss";
  }
}

interface Entry {
  key: string;
  seq: number;
  where: string;
  status: number;
  contentType: string | null;
  body: string;
}

const bodyText = (b: unknown): string => {
  if (b === undefined || b === null) return "";
  if (typeof b === "string") return b;
  if (b instanceof URLSearchParams) return b.toString();
  if (b instanceof ArrayBuffer) return Buffer.from(b).toString("utf8");
  if (ArrayBuffer.isView(b)) return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8");
  throw new Error("cassette: unsupported request body type");
};

export function cassetteKey(u: string, init?: RequestInit): { key: string; where: string } {
  const url = new URL(u);
  const where = `${url.host}${url.pathname}`;
  return {
    key: createHash("sha256")
      .update(`${where}\n${bodyText(init?.body)}`)
      .digest("hex"),
    where,
  };
}

const NULL_BODY = new Set([101, 204, 205, 304]);

export class Cassette {
  readonly entries: Entry[] = [];
  private readonly queues = new Map<string, Entry[]>();
  private served = 0;
  private seq = 0;

  constructor(
    readonly file: string,
    readonly mode: "record" | "replay",
  ) {
    if (mode === "replay") {
      if (!existsSync(file)) throw new Error(`cassette not found: ${file}`);
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        const e = JSON.parse(line) as Entry;
        this.entries.push(e);
        const q = this.queues.get(e.key) ?? [];
        q.push(e);
        this.queues.set(e.key, q);
      }
    } else {
      mkdirSync(dirname(file), { recursive: true });
      if (existsSync(file)) this.seq = readFileSync(file, "utf8").split("\n").filter(Boolean).length;
    }
  }

  /** Wrap a fetcher: record mode calls it and appends; replay mode never calls it. */
  wrap(inner: Fetcher): Fetcher {
    return async (u, init) => {
      const { key, where } = cassetteKey(u, init);
      if (this.mode === "record") {
        const r = await inner(u, init);
        const body = await r.clone().text();
        const e: Entry = {
          key,
          seq: this.seq++,
          where,
          status: r.status,
          contentType: r.headers.get("content-type"),
          body,
        };
        appendFileSync(this.file, `${JSON.stringify(e)}\n`);
        this.entries.push(e);
        return r;
      }
      const q = this.queues.get(key);
      if (!q) throw new CassetteMiss(key, where, "no recorded response for this request.");
      const e = q.shift();
      if (!e) throw new CassetteMiss(key, where, "every recorded response for this request is already used.");
      this.served++;
      return new Response(NULL_BODY.has(e.status) ? null : e.body, {
        status: e.status,
        headers: e.contentType ? { "content-type": e.contentType } : {},
      });
    };
  }

  /** Entries not yet served in replay mode (a run that asked for less than was recorded). */
  unused(): number {
    return this.mode === "replay" ? this.entries.length - this.served : 0;
  }

  sha256(): string {
    return createHash("sha256")
      .update(existsSync(this.file) ? readFileSync(this.file) : "")
      .digest("hex");
  }

  summary() {
    return {
      file: this.file,
      mode: this.mode,
      entries: this.entries.length,
      served: this.served,
      unused: this.unused(),
      sha256: this.sha256(),
    };
  }
}

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Cassette, CassetteMiss, cassetteKey, type Fetcher } from "../scripts/lab/cassette.ts";

const tmp = () => join(mkdtempSync(join(tmpdir(), "cassette-")), "sub", "run.jsonl");

/** A fake model API: answers with a counter, so two identical requests get different responses. */
function fakeFetch() {
  const calls: { u: string; body: string }[] = [];
  const f: Fetcher = async (u, init) => {
    calls.push({ u, body: String(init?.body ?? "") });
    const n = calls.length;
    if (u.includes("limited")) return new Response("slow down", { status: 429 });
    return new Response(JSON.stringify({ n, echo: String(init?.body ?? "") }), {
      status: 200,
      headers: { "content-type": "application/json", "x-secret": "never stored" },
    });
  };
  return { f, calls };
}
const post = (f: Fetcher, u: string, body: string) =>
  f(u, { method: "POST", headers: { authorization: "Bearer SECRET-KEY" }, body });
const read = async (r: Response) => ({
  status: r.status,
  type: r.headers.get("content-type"),
  text: await r.text(),
});

describe("cassette", () => {
  it("record then replay returns identical responses in the same sequence, with no network", async () => {
    const file = tmp();
    const live = fakeFetch();
    const rec = new Cassette(file, "record").wrap(live.f);
    const recorded = [
      await read(await post(rec, "https://api.groq.com/openai/v1/chat/completions", "A")),
      await read(await post(rec, "https://api.groq.com/openai/v1/chat/completions", "B")),
      await read(await post(rec, "https://api.groq.com/openai/v1/chat/completions", "A")), // same request twice
      await read(await post(rec, "https://x.test/limited", "A")),
    ];
    expect(recorded[0]?.text).not.toBe(recorded[2]?.text);
    expect(recorded[3]?.status).toBe(429);

    const offline = fakeFetch();
    const replay = new Cassette(file, "replay");
    const rp = replay.wrap(offline.f);
    const replayed = [
      await read(await post(rp, "https://api.groq.com/openai/v1/chat/completions", "A")),
      await read(await post(rp, "https://api.groq.com/openai/v1/chat/completions", "B")),
      await read(await post(rp, "https://api.groq.com/openai/v1/chat/completions", "A")),
      await read(await post(rp, "https://x.test/limited", "A")),
    ];
    expect(replayed).toEqual(recorded.map((r) => ({ ...r })));
    expect(offline.calls).toHaveLength(0); // the network was never called
    expect(replay.unused()).toBe(0);
    expect(replay.summary().sha256).toBe(new Cassette(file, "record").sha256());
  });

  it("never stores request headers or the query string", async () => {
    const file = tmp();
    const rec = new Cassette(file, "record").wrap(fakeFetch().f);
    await post(rec, "https://generativelanguage.googleapis.com/v1/models/m:generate?key=QUERY-SECRET", "A");
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("never stored");
    expect(text).toContain("generativelanguage.googleapis.com/v1/models/m:generate");
  });

  it("a request with no entry throws a CassetteMiss and does not call the network", async () => {
    const file = tmp();
    await post(new Cassette(file, "record").wrap(fakeFetch().f), "https://a.test/v1", "A");
    const offline = fakeFetch();
    const rp = new Cassette(file, "replay").wrap(offline.f);
    await expect(post(rp, "https://a.test/other-path", "A")).rejects.toThrow(
      /cassette miss: prompt changed\?/,
    );
    await expect(post(rp, "https://a.test/v1", "A")).resolves.toBeDefined(); // the real entry still replays
    // the entry is used up: asking again is a miss too (a rerun that asks for more than was recorded)
    await expect(post(rp, "https://a.test/v1", "A")).rejects.toBeInstanceOf(CassetteMiss);
    expect(offline.calls).toHaveLength(0);
  });

  it("a changed body is a miss (a changed prompt never reaches a live model)", async () => {
    const file = tmp();
    await post(new Cassette(file, "record").wrap(fakeFetch().f), "https://a.test/v1", '{"prompt":"v1"}');
    const offline = fakeFetch();
    const rp = new Cassette(file, "replay").wrap(offline.f);
    await expect(post(rp, "https://a.test/v1", '{"prompt":"v2"}')).rejects.toThrow(/cassette miss/);
    expect(offline.calls).toHaveLength(0);
    expect(cassetteKey("https://a.test/v1?x=1", { body: "q" }).key).toBe(
      cassetteKey("https://a.test/v1?x=2", { body: "q" }).key,
    ); // the query string is not part of the key
    expect(cassetteKey("https://a.test/v1", { body: "q" }).key).not.toBe(
      cassetteKey("https://b.test/v1", { body: "q" }).key,
    );
  });

  it("replay of a missing file fails loudly; record appends to an existing file", async () => {
    expect(() => new Cassette(join(tmpdir(), "no-such-cassette.jsonl"), "replay")).toThrow(/not found/);
    const file = tmp();
    await post(new Cassette(file, "record").wrap(fakeFetch().f), "https://a.test/v1", "A");
    await post(new Cassette(file, "record").wrap(fakeFetch().f), "https://a.test/v1", "B");
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => (JSON.parse(l) as { seq: number }).seq)).toEqual([0, 1]);
    writeFileSync(file, `${lines[0]}\n`);
    expect(new Cassette(file, "replay").entries).toHaveLength(1);
  });
});

import type { EngineCardView } from "./api.ts";
import { Dialog } from "./dialog.tsx";

/**
 * KEEL, the engine card (ADR-123). What the engine trades, how it decides, the limits on this account, and how it
 * behaved in replays including the bad cases, before the first loss rather than after it. Every number comes from the
 * daemon (config, this account, the replay summary built from run records); none is typed here.
 */
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d).replace(/\.0$/, "")}%`;
const signed = (x: number) => `${x >= 0 ? "+" : "−"}${pct(Math.abs(x))}`;
const usd = (x: number) =>
  `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function EngineCard({ c }: { c: EngineCardView }) {
  const a = c.account;
  const h = c.history;
  return (
    <article className="engine-card" aria-labelledby="keel-title">
      <header className="hallmark-head">
        <p className="hallmark" id="keel-title">
          {c.hallmark}
        </p>
        <p className="hallmark-sub">{c.subline}</p>
      </header>

      <section>
        <h3>What it trades</h3>
        <p>
          {c.trades.crypto.length} crypto pairs (
          {c.trades.crypto
            .slice(0, 4)
            .map((x) => x.replace("/USD", ""))
            .join(", ")}
          {c.trades.crypto.length > 4 ? " and others" : ""}) and {c.trades.stocks.length} large US stocks and
          index funds ({c.trades.stocks.slice(0, 4).join(", ")}
          {c.trades.stocks.length > 4 ? " and others" : ""}). It only buys, with cash.
          {c.trades.cryptoMinUsd !== null && (
            <>
              {" "}
              Crypto needs an account of at least {usd(c.trades.cryptoMinUsd)}
              {a.cryptoAllowed ? "." : <b>; this account trades stocks only until it reaches that.</b>}
            </>
          )}
        </p>
      </section>

      <section>
        <h3>How it decides</h3>
        <ul>
          {c.decides.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      </section>

      <section>
        <h3>On this account</h3>
        <dl className="engine-limits">
          <div>
            <dt>Profile</dt>
            <dd>{c.profile.label}</dd>
          </div>
          <div>
            <dt>Size tier</dt>
            <dd>
              {a.tier} of {a.tiers}
            </dd>
          </div>
          <div>
            <dt>Most a trade can lose</dt>
            <dd>
              {pct(a.riskPerTradePct)} of the account
              {a.riskPerTradeUsd !== null && <> ({usd(a.riskPerTradeUsd)})</>}
            </dd>
          </div>
          <div>
            <dt>Largest position</dt>
            <dd>{pct(a.maxPositionPct, 0)} of the account</dd>
          </div>
          <div>
            <dt>Positions at once</dt>
            <dd>up to {a.maxPositions}</dd>
          </div>
          <div>
            <dt>All open trades together</dt>
            <dd>can lose at most {pct(a.totalRiskPct, 0)}</dd>
          </div>
        </dl>
      </section>

      {h && (
        <section>
          <h3>How it behaved in replays</h3>
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable table must be reachable by keyboard */}
          <section className="engine-table" tabIndex={0} aria-label="Replay results">
            <table>
              <thead>
                <tr>
                  <th scope="col">Period</th>
                  <th scope="col">A year</th>
                  <th scope="col">Worst drop</th>
                  <th scope="col">Worst day</th>
                  <th scope="col">Longest below a high</th>
                </tr>
              </thead>
              <tbody>
                {h.periods.map((p) => (
                  <tr key={p.label}>
                    <th scope="row">{p.label}</th>
                    <td>{signed(p.cagr)}</td>
                    <td>−{pct(p.maxDrop)}</td>
                    <td>−{pct(Math.abs(p.worstDay))}</td>
                    <td>{p.underwater}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <p>
            <b>Worst case we measured:</b> a drop of {pct(h.worstDrop)} from a high, and up to{" "}
            {h.longestUnderwater} before a new high, including harder tests: a stock list fixed in 2018,
            stricter fills, unadjusted prices, and real-money unlock rules.
          </p>
          {h.stress.length > 0 && (
            <details>
              <summary>The harder tests</summary>
              <ul className="engine-stress">
                {h.stress.map((x) => (
                  <li key={x.label}>
                    {x.label}: {signed(x.cagr)} a year, worst drop −{pct(x.maxDrop)}, {x.underwater} below a
                    high
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}

      <section>
        <h3>Your first loss</h3>
        <p>{c.firstLoss}</p>
      </section>

      {c.profile.warning && <p className="warntext">{c.profile.warning}</p>}
      <p className="engine-foot">{c.footnote}</p>
    </article>
  );
}

export function EngineCardDialog({ c, onClose }: { c: EngineCardView; onClose: () => void }) {
  return (
    <Dialog label="The engine card" onClose={onClose} wide>
      <EngineCard c={c} />
      <div className="onb-nav">
        <button type="button" className="onb-btn primary" data-autofocus onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}

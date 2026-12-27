import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { evaluatePolicy } from "./preflight.js";
import { historyReader, readHistory } from "../../dashboard/history.js";
import { expectBlock, failureDetails, PolicyRejection, UnconfirmedPayment, verifyDelivery, withRestoration } from "./outcomes.js";

const research = {
  active: true, expired: false,
  policy: { maxPerTxXlm: 5, remainingDailyBudgetXlm: 12, maxTxPerMinute: 2 },
  state: { txThisMinute: 0 },
};

const vault = "C" + "A".repeat(55);
const merchant = "G" + "B".repeat(55);
const payment = { asset_type: "native", type: "transfer", amount: "8.0000000", from: vault, to: merchant };
const op = {
  id: "27666306715201537", transaction_hash: "a".repeat(64), transaction_successful: true,
  created_at: "2026-12-25T20:44:39Z", asset_balance_changes: [payment],
};

test("Horizon deduplicates participant records and retains distinct transfers per operation", async () => {
  let calls = 0;
  const history = historyReader(vault, ["owner", "merchant"], async () => {
    calls++;
    return Response.json({ _embedded: { records: [
      { ...op, transaction_successful: false },
      { ...op, asset_balance_changes: [payment, { ...payment, to: vault, from: merchant },
        { ...payment, asset_type: "credit_alphanum4" }, { ...payment, amount: "0" },
        { ...payment, from: merchant }, { ...payment, to: vault }] },
    ] } });
  });
  const [data] = await Promise.all([history(), history()]);
  await history();
  assert.equal(calls, 2);
  assert.deepEqual(data.items.map(t => [t.direction, t.amountXlm, t.ledger]),
    [["OUT", 8, 6441564], ["IN", 8, 6441564]]);
});

test("partial, empty and unavailable Horizon history remain distinct", async () => {
  const data = await readHistory(vault, ["one", "two"], async url =>
    String(url).includes("/one/") ? Response.json({ _embedded: { records: [op] } }) : new Response(null, {status: 429}));
  assert.equal(data.items.length, 1);
  assert.equal(data.partial, true);
  assert.equal(data.unavailable, false);
  assert.equal((await readHistory(vault, ["one"], async () => { throw new Error("offline"); })).unavailable, true);
  assert.deepEqual(await readHistory(vault, ["one"], async () => Response.json({ _embedded: { records: [] } })),
    { items: [], partial: false, unavailable: false });
});

test("the dashboard links to the same Testnet receipts as the judge's guide", () => {
  const receipts = (file: string) => {
    const text = readFileSync(resolve(__dirname, "../..", file), "utf8");
    return new Set(text.match(/https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[a-f0-9]{64}/g));
  };
  const published = receipts("README.md");
  assert.ok(published.size >= 11);
  assert.deepEqual(receipts("dashboard/public/index.html"), published);
});

test("the four guide scenarios use real policy logic", () => {
  const trading = { ...research, policy: { ...research.policy, maxPerTxXlm: 10 } };
  assert.deepEqual(evaluatePolicy(research, 2, false, true, true), []);
  assert.deepEqual(evaluatePolicy(research, 1, false, true, false).map(b => b.code), [4]);
  assert.deepEqual(evaluatePolicy(research, 8, false, true, true).map(b => b.code), [5]);
  assert.deepEqual(evaluatePolicy(trading, 8, false, true, true), []);
});

test("boundary amounts, unavailable keys and simultaneous failures", () => {
  const capped = { ...research, policy: { ...research.policy, remainingDailyBudgetXlm: 5 } };
  assert.deepEqual(evaluatePolicy(capped, 5, false, true, true), []);
  assert.equal(evaluatePolicy(undefined, 5, false, true, true)[0].code, 10);
  const disabled = { ...capped, active: false, expired: true, state: { txThisMinute: 2 } };
  assert.deepEqual(evaluatePolicy(disabled, 6, true, false, false).map(b => b.code), [1, 11, 12, 13, 4, 5, 6, 7]);
});

test("unexpected success, wrong rejection and RPC outages fail the demo", async () => {
  const reject = async () => { throw new PolicyRejection(4, "merchant"); };
  assert.equal(await expectBlock(reject, 4), "merchant");
  await assert.rejects(expectBlock(reject, 5), /merchant/);
  await assert.rejects(expectBlock(async () => {}, 4), /succeeded/);
  await assert.rejects(expectBlock(async () => { throw new Error("RPC down"); }, 4), /RPC down/);
  assert.equal(failureDetails(new Error("AegisError #4")).type, "ERROR");
  assert.equal(failureDetails(new PolicyRejection(4, "merchant")).type, "BLOCKED");
  assert.equal(failureDetails(new UnconfirmedPayment("hash", "timeout")).type, "UNKNOWN");
});

test("restore after a failed assertion, never revert a change that failed before applying", async () => {
  let restores = 0;
  const fail = async () => { throw new Error("failed"); };
  const restore = async () => { restores++; };
  await assert.rejects(withRestoration(async () => {}, fail, restore), /failed/);
  await assert.rejects(withRestoration(fail, fail, restore), /failed/);
  assert.equal(restores, 1);
});

test("settlement survives bad delivery without requesting a second payment", async () => {
  const ok = { txHash: "receipt", unlocked: true, verifiedOnChain: true };
  const run = (request: typeof fetch) => verifyDelivery("https://example.invalid", "receipt", request);
  assert.equal((await run(async () => Response.json(ok))).resourceUnlocked, true);
  const failures: (typeof fetch)[] = [
    async () => Response.json(ok, { status: 503 }),
    async () => Response.json({ ...ok, txHash: "other" }),
    async () => Response.json({ ...ok, unlocked: false }),
    async () => new Response("bad body"),
    async () => { throw new Error("timeout"); },
  ];
  for (const request of failures) {
    const outcome = await run(request);
    assert.equal(outcome.paymentSettled, true);
    assert.equal(outcome.resourceUnlocked, false);
    assert.equal(outcome.retryPayment, false);
  }
});

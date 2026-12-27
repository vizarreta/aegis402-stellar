type Change = { asset_type: string; type: string; from: string; to: string; amount: string };
type Operation = {
  id: string; transaction_successful: boolean; transaction_hash: string;
  created_at: string; asset_balance_changes?: Change[];
};

export async function readHistory(vault: string, accounts: string[], request = fetch) {
  const pages = await Promise.allSettled([...new Set(accounts)].map(async account => {
    const url = `https://horizon-testnet.stellar.org/accounts/${account}/operations?order=desc&limit=100`;
    const res = await request(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error("History unavailable");
    const records = (await res.json())?._embedded?.records;
    if (!Array.isArray(records)) throw new Error("Invalid operation list");
    return records as Operation[];
  }));
  const seen = new Set<string>();
  const items = [];
  for (const page of pages) {
    if (page.status !== "fulfilled") continue;
    for (const op of page.value) {
      if (!op?.transaction_successful || !/^\d{1,20}$/.test(op.id) || seen.has(op.id) ||
          !/^[a-f0-9]{64}$/.test(op.transaction_hash) || !Number.isFinite(Date.parse(op.created_at)) ||
          !Array.isArray(op.asset_balance_changes)) continue;
      // The same operation may appear for both participants. Keep all its transfer events.
      seen.add(op.id);
      for (const change of op.asset_balance_changes) {
        if (change?.asset_type !== "native" || change.type !== "transfer") continue;
        const { from, to } = change;
        const amountXlm = Number(change.amount);
        if ((from !== vault && to !== vault) || from === to || !Number.isFinite(amountXlm) || amountXlm <= 0 ||
            !/^[GC][A-Z2-7]{55}$/.test(from) || !/^[GC][A-Z2-7]{55}$/.test(to)) continue;
        items.push({
          from, to, amountXlm, direction: from === vault ? "OUT" : "IN",
          createdAt: op.created_at, txHash: op.transaction_hash,
          // Horizon operation IDs encode the ledger in the high 32 bits.
          ledger: Number(BigInt(op.id) >> 32n), operationId: op.id,
        });
      }
    }
  }
  items.sort((a,b) => a.operationId === b.operationId ? 0 : BigInt(a.operationId) > BigInt(b.operationId) ? -1 : 1);
  const failures = pages.filter(p => p.status === "rejected").length;
  return { items, unavailable: failures === pages.length, partial: failures > 0 };
}

export function historyReader(vault: string, accounts: string[], request = fetch) {
  let pending: ReturnType<typeof readHistory> | undefined;
  let expires = 0;
  return () => {
    if (!pending || Date.now() >= expires) {
      expires = Date.now() + 120_000;
      pending = readHistory(vault, accounts, request).then(result => {
        if (result.partial) expires = Date.now() + 30_000;
        return result;
      }).catch(error => { pending = undefined; throw error; });
    }
    return pending;
  };
}

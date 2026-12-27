// Keep policy decisions, network uncertainty and delivery failures distinct.
export class PolicyRejection extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export class UnconfirmedPayment extends Error {
  constructor(readonly txHash: string, cause: unknown) {
    super("Confirmation unavailable. Check the transaction hash before retrying.", { cause });
  }
}

export function failureDetails(err: unknown) {
  if (err instanceof PolicyRejection) {
    return { type: "BLOCKED", phase: "simulation", failedCode: err.code, detail: err.message } as const;
  }
  if (err instanceof UnconfirmedPayment) {
    return { type: "UNKNOWN", phase: "confirmation", txHash: err.txHash, detail: err.message } as const;
  }
  return { type: "ERROR", phase: "request", detail: "Payment could not be verified. Check RPC connectivity and the transaction history." } as const;
}

export async function verifyDelivery(url: string, hash: string, request = fetch) {
  let httpStatus: number | null = null;
  const receipt = { settled: true, paymentSettled: true, retryPayment: false };
  try {
    const res = await request(url, {
      headers: { "X-Payment-Tx": hash },
      signal: AbortSignal.timeout(30000),
    });
    httpStatus = res.status;
    const response = await res.json();
    const resourceUnlocked = res.ok && response?.unlocked === true &&
      response?.verifiedOnChain === true && response?.txHash === hash;
    return { ...receipt, httpStatus, resourceUnlocked, response };
  } catch {
    // A lost or malformed response must never trigger a second payment.
    return { ...receipt, httpStatus, resourceUnlocked: false, response: null };
  }
}

export async function expectBlock(action: () => Promise<unknown>, code: number) {
  try {
    await action();
  } catch (err) {
    if (err instanceof PolicyRejection && err.code === code) return err.message;
    throw err;
  }
  throw new Error(`Expected policy rejection #${code}, but the operation succeeded`);
}

export async function withRestoration<T>(change: () => Promise<T>, check: () => Promise<void>, restore: () => Promise<T>) {
  await change();
  try {
    await check();
  } finally {
    await restore();
  }
}

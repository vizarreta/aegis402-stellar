import { PolicyRejection, UnconfirmedPayment } from "./outcomes.js";
import {
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  authorizeEntry,
  hash,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";

const envCandidates = [
  path.resolve(typeof __dirname !== "undefined" ? __dirname : process.cwd(), "../../.env"),
  path.resolve(process.cwd(), ".env"),
];
const envPath = envCandidates.find((p) => fs.existsSync(p));
if (envPath) {
  dotenv.config({ path: envPath, quiet: true });
} else {
  dotenv.config({ quiet: true });
}

export const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
export const NETWORK_PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
export const AEGIS_CONTRACT_ID = process.env.AEGIS_CONTRACT_ID!;
export const XLM_SAC_ID = process.env.XLM_SAC_ID!;
export const MERCHANT_OK_G = process.env.MERCHANT_OK_G!;
export const MERCHANT_BAD_G = process.env.MERCHANT_BAD_G!;

export const ownerKeypair = Keypair.fromSecret(process.env.OWNER_SECRET!);
export const agentKeypair = Keypair.fromSecret(process.env.AGENT_SECRET!);
export const tradingKeypair = process.env.TRADING_AGENT_SECRET
  ? Keypair.fromSecret(process.env.TRADING_AGENT_SECRET)
  : null;

export const server = new rpc.Server(RPC_URL);

export const AEGIS_ERRORS: Record<number, string> = {
  1: "VaultPaused (Global Kill-Switch is active)",
  2: "InvalidSignature (Invalid Ed25519 signature or signer)",
  3: "ActionNotAllowed (Action blocked for Agent role)",
  4: "MerchantNotAllowed (Recipient not in Owner allowlist — Prompt Injection blocked)",
  5: "ExceedsTxLimit (Amount exceeds agent per-transaction cap)",
  6: "ExceedsDailyLimit (Amount exceeds agent 24h daily budget)",
  7: "RateLimitExceeded (Per-minute rate limit exceeded — Runaway loop stopped)",
  8: "InvalidTransferArgs (Invalid transfer arguments)",
  9: "InvalidPolicy (Invalid spending policy parameters)",
  10: "AgentNotFound (Session Key not registered in vault)",
  11: "AgentRevoked (Agent Session Key individually revoked by Owner)",
  12: "SessionExpired (Session Key expired by ledger timestamp)",
  13: "TokenNotAllowed (Asset/Token contract not in Owner allowlist)",
  14: "EmptyAuthContext (Empty authorization context)",
};

export function decodeAegisError(errorMsg: string, events: any[] = []): string {
  const match = errorMsg.match(/Error\(Contract,\s*#(\d+)\)/);
  if (match) {
    const code = Number(match[1]);
    return `AegisError #${code}: ${AEGIS_ERRORS[code] ?? "Unknown error"}`;
  }
  for (const e of events) {
    const b64 = typeof e?.toXDR === "function" ? e.toXDR("base64") : "";
    if (!b64) continue;
    const buf = Buffer.from(b64, "base64");
    if (buf.includes(Buffer.from("failed account authentication with error")) && buf.length >= 4) {
      const code = buf.readUInt32BE(buf.length - 4);
      if (AEGIS_ERRORS[code]) {
        return `AegisError #${code}: ${AEGIS_ERRORS[code]}`;
      }
    }
  }
  return errorMsg;
}

function simulationFailure(message: string, events: any[] = []) {
  const detail = decodeAegisError(message, events);
  const code = Number(/^AegisError #(\d+):/.exec(detail)?.[1]);
  return [1, 3, 4, 5, 6, 7, 10, 11, 12, 13].includes(code)
    ? new PolicyRejection(code, detail)
    : new Error(detail);
}

function buildAuthSignatureScVal(
  role: "Owner" | "Agent",
  signerPubBytes: Uint8Array,
  sigBytes: Uint8Array
): xdr.ScVal {
  // Claves ordenadas alfabéticamente (obligatorio en Soroban ScMap):
  // "role" < "signature" < "signer"
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("role"),
      val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(role)]),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("signature"),
      val: xdr.ScVal.scvBytes(Buffer.from(sigBytes)),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("signer"),
      val: xdr.ScVal.scvBytes(Buffer.from(signerPubBytes)),
    }),
  ]);
}

function encodePreimage(preimage: unknown): Uint8Array {
  const p = preimage as Record<string, unknown>;
  if (typeof p?.toXDR === "function") {
    return (p.toXDR as () => Uint8Array)();
  }
  const x = xdr as Record<string, unknown>;
  const hip = x.HashIdPreimage as Record<string, unknown> | undefined;
  if (hip && typeof hip.toXDR === "function") {
    return (hip.toXDR as (v: unknown) => Uint8Array)(preimage);
  }
  if (typeof x.encode === "function") {
    return (x.encode as (t: string, v: unknown) => Uint8Array)("HashIdPreimage", preimage);
  }
  throw new Error("No se pudo serializar HashIdPreimage a XDR");
}

export async function invokeWithAegisAuth(params: {
  targetContractId: string;
  method: string;
  args: xdr.ScVal[];
  role: "Owner" | "Agent";
  signer: Keypair;
  feePayer: Keypair;
}): Promise<{ hash: string; explorerUrl: string }> {
  const { targetContractId, method, args, role, signer, feePayer } = params;

  const account = await server.getAccount(feePayer.publicKey());
  const contract = new Contract(targetContractId);
  const op = contract.call(method, ...args);

  const tx1 = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const sim1 = await server.simulateTransaction(tx1);
  if (rpc.Api.isSimulationError(sim1) || !sim1.result) {
    throw simulationFailure(rpc.Api.isSimulationError(sim1) ? sim1.error : "Simulación vacía");
  }

  const expirationLedger = sim1.latestLedger + 100;
  const rawAuths = sim1.result.auth ?? [];

  const signedAuths = await Promise.all(
    rawAuths.map(async (entry: any) => {
      const credentials = typeof entry.credentials === "function" ? entry.credentials() : entry.credentials;
      if (
        !credentials ||
        (credentials.type !== "sorobanCredentialsAddressV2" &&
          credentials.type !== "sorobanCredentialsAddress")
      ) {
        return entry;
      }

      const addrStr = Address.fromScAddress(credentials.value.address).toString();
      if (addrStr !== AEGIS_CONTRACT_ID) {
        return entry;
      }

      return authorizeEntry(
        entry,
        async (preimage: any) => {
          const payloadHash = hash(Buffer.from(encodePreimage(preimage)));
          const sigBytes = signer.sign(payloadHash);
          return {
            signatureScVal: buildAuthSignatureScVal(
              role,
              new Uint8Array(signer.rawPublicKey()),
              new Uint8Array(sigBytes)
            ),
          };
        },
        expirationLedger,
        NETWORK_PASSPHRASE
      );
    })
  );

  const opWithAuth = contract.call(method, ...args) as any;
  if (opWithAuth?.body?.value) {
    opWithAuth.body.value.auth = signedAuths;
  } else if (typeof opWithAuth?.body === "function") {
    opWithAuth.body().invokeHostFunctionOp().auth(signedAuths);
  }

  const account2 = await server.getAccount(feePayer.publicKey());
  const tx2 = new TransactionBuilder(account2, {
    fee: "100000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(opWithAuth)
    .setTimeout(60)
    .build();

  const sim2 = await server.simulateTransaction(tx2);
  if (rpc.Api.isSimulationError(sim2)) {
    throw simulationFailure(sim2.error, sim2.events ?? []);
  }

  const prepared = rpc.assembleTransaction(tx2, sim2).build();
  prepared.sign(feePayer);

  const sendRes = await server.sendTransaction(prepared).catch((err) => {
    throw new UnconfirmedPayment(Buffer.from(prepared.hash()).toString("hex"), err);
  });
  if (sendRes.status === "ERROR") {
    throw new Error(`Error enviando tx: ${JSON.stringify(sendRes.errorResult)}`);
  }

  const MAX_POLL_ATTEMPTS = 30;
  const POLL_INTERVAL_MS = 2000;
  const poll = () => server.getTransaction(sendRes.hash).catch((err) => {
    throw new UnconfirmedPayment(sendRes.hash, err);
  });
  let txStatus = await poll();
  let attempts = 0;
  while (txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    attempts += 1;
    if (attempts >= MAX_POLL_ATTEMPTS) {
      throw new UnconfirmedPayment(sendRes.hash, "Polling timeout");
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    txStatus = await poll();
  }

  if (txStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction failed (${txStatus.status}): ${sendRes.hash}`);
  }

  return {
    hash: sendRes.hash,
    explorerUrl: `https://stellar.expert/explorer/testnet/tx/${sendRes.hash}`,
  };
}

// --- Métodos administrativos (Role::Owner) ---

export async function allowMerchant(merchantG: string, allowed: boolean) {
  return invokeWithAegisAuth({
    targetContractId: AEGIS_CONTRACT_ID,
    method: "set_merchant",
    args: [new Address(merchantG).toScVal(), nativeToScVal(allowed, { type: "bool" })],
    role: "Owner",
    signer: ownerKeypair,
    feePayer: ownerKeypair,
  });
}

export async function setTokenAllowed(tokenContractId: string, allowed: boolean) {
  return invokeWithAegisAuth({
    targetContractId: AEGIS_CONTRACT_ID,
    method: "set_token_allowed",
    args: [new Address(tokenContractId).toScVal(), nativeToScVal(allowed, { type: "bool" })],
    role: "Owner",
    signer: ownerKeypair,
    feePayer: ownerKeypair,
  });
}

export async function setVaultPaused(paused: boolean) {
  return invokeWithAegisAuth({
    targetContractId: AEGIS_CONTRACT_ID,
    method: "set_paused",
    args: [nativeToScVal(paused, { type: "bool" })],
    role: "Owner",
    signer: ownerKeypair,
    feePayer: ownerKeypair,
  });
}

export async function upsertAgent(params: {
  agentPubKeyBytes: Uint8Array;
  label: string;
  maxPerTxStroops: bigint;
  dailyLimitStroops: bigint;
  maxTxPerMinute: number;
  expiresAtUnix: bigint;
  active: boolean;
}) {
  return invokeWithAegisAuth({
    targetContractId: AEGIS_CONTRACT_ID,
    method: "upsert_agent",
    args: [
      nativeToScVal(Buffer.from(params.agentPubKeyBytes), { type: "bytes" }),
      nativeToScVal(params.label, { type: "symbol" }),
      nativeToScVal(params.maxPerTxStroops, { type: "i128" }),
      nativeToScVal(params.dailyLimitStroops, { type: "i128" }),
      nativeToScVal(params.maxTxPerMinute, { type: "u32" }),
      nativeToScVal(params.expiresAtUnix, { type: "u64" }),
      nativeToScVal(params.active, { type: "bool" }),
    ],
    role: "Owner",
    signer: ownerKeypair,
    feePayer: ownerKeypair,
  });
}

export async function setAgentActive(agentPubKeyBytes: Uint8Array, active: boolean) {
  return invokeWithAegisAuth({
    targetContractId: AEGIS_CONTRACT_ID,
    method: "set_agent_active",
    args: [
      nativeToScVal(Buffer.from(agentPubKeyBytes), { type: "bytes" }),
      nativeToScVal(active, { type: "bool" }),
    ],
    role: "Owner",
    signer: ownerKeypair,
    feePayer: ownerKeypair,
  });
}

// --- Pagos de agentes (Role::Agent) ---

export async function agentPayMerchant(
  merchantG: string,
  amountStroops: bigint,
  signer: Keypair = agentKeypair,
  tokenContractId: string = XLM_SAC_ID
) {
  return invokeWithAegisAuth({
    targetContractId: tokenContractId,
    method: "transfer",
    args: [
      new Address(AEGIS_CONTRACT_ID).toScVal(),
      new Address(merchantG).toScVal(),
      nativeToScVal(amountStroops, { type: "i128" }),
    ],
    role: "Agent",
    signer,
    feePayer: signer,
  });
}

export {
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

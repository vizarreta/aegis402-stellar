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
import path from "path";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

export const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
export const AEGIS_CONTRACT_ID = process.env.AEGIS_CONTRACT_ID!;
export const XLM_SAC_ID = process.env.XLM_SAC_ID!;
export const MERCHANT_OK_G = process.env.MERCHANT_OK_G!;
export const MERCHANT_BAD_G = process.env.MERCHANT_BAD_G!;

export const ownerKeypair = Keypair.fromSecret(process.env.OWNER_SECRET!);
export const agentKeypair = Keypair.fromSecret(process.env.AGENT_SECRET!);

export const server = new rpc.Server(RPC_URL);

export const AEGIS_ERRORS: Record<number, string> = {
  1: "VaultPaused (Kill-Switch activo)",
  2: "InvalidSignature (Firma inválida)",
  3: "ActionNotAllowed (Acción bloqueada para el agente)",
  4: "MerchantNotAllowed (Comercio fuera de allowlist — Prompt Injection bloqueado)",
  5: "ExceedsTxLimit (Supera el tope por transacción)",
  6: "ExceedsDailyLimit (Supera el presupuesto diario)",
  7: "RateLimitExceeded (Límite por minuto excedido — Loop infinito frenado)",
  8: "InvalidTransferArgs (Argumentos de transferencia inválidos)",
  9: "InvalidPolicy (Política inválida)",
};

export function decodeAegisError(errorMsg: string, events: any[] = []): string {
  const match = errorMsg.match(/Error\(Contract,\s*#(\d+)\)/);
  if (match) {
    const code = Number(match[1]);
    return `AegisError #${code}: ${AEGIS_ERRORS[code] ?? "Error desconocido"}`;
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

function buildAuthSignatureScVal(role: "Owner" | "Agent", sigBytes: Uint8Array): xdr.ScVal {
  // Layout exacto en Rust:
  // struct AuthSignature { role: Role, signature: BytesN<64> }
  // enum Role { Owner, Agent } -> Vec([Symbol("Owner")])
  return new xdr.ScValMap([
    new xdr.ScMapEntry({
      key: nativeToScVal("role", { type: "symbol" }),
      val: new xdr.ScValVec([nativeToScVal(role, { type: "symbol" })]),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("signature", { type: "symbol" }),
      val: nativeToScVal(sigBytes, { type: "bytes" }),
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

/**
 * Invoca cualquier función que requiera autorización del Smart Account AegisAccount.
 * Firma el entry de Soroban Auth con Role::Owner o Role::Agent y ejecuta __check_auth on-chain.
 */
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
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();

  // 1. Primera simulación (Recording Mode) para obtener los auth entries
  const sim1 = await server.simulateTransaction(tx1);
  if (rpc.Api.isSimulationError(sim1) || !sim1.result) {
    throw new Error(decodeAegisError(rpc.Api.isSimulationError(sim1) ? sim1.error : "Simulación vacía"));
  }

  const expirationLedger = sim1.latestLedger + 100;
  const rawAuths = sim1.result.auth ?? [];

  // 2. Firmar los auth entries cuyo remitente sea nuestro Smart Account AegisAccount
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
            signatureScVal: buildAuthSignatureScVal(role, new Uint8Array(sigBytes)),
          };
        },
        expirationLedger,
        Networks.TESTNET
      );
    })
  );

  // 3. Inyectar los auth entries firmados y re-simular en Enforcing Mode (ejecuta __check_auth)
  const opWithAuth = contract.call(method, ...args) as any;
  if (opWithAuth?.body?.value) {
    opWithAuth.body.value.auth = signedAuths;
  } else if (typeof opWithAuth?.body === "function") {
    opWithAuth.body().invokeHostFunctionOp().auth(signedAuths);
  }

  const account2 = await server.getAccount(feePayer.publicKey());
  const tx2 = new TransactionBuilder(account2, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(opWithAuth)
    .setTimeout(60)
    .build();

  const sim2 = await server.simulateTransaction(tx2);
  if (rpc.Api.isSimulationError(sim2)) {
    throw new Error(decodeAegisError(sim2.error, sim2.events ?? []));
  }

  // 4. Ensamblar recursos, firmar envoltorio externo y enviar a Testnet
  const prepared = rpc.assembleTransaction(tx2, sim2).build();
  prepared.sign(feePayer);

  const sendRes = await server.sendTransaction(prepared);
  if (sendRes.status === "ERROR") {
    throw new Error(`Error enviando tx: ${JSON.stringify(sendRes.errorResult)}`);
  }

  // 5. Esperar confirmación en ledger
  let txStatus = await server.getTransaction(sendRes.hash);
  while (txStatus.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    await new Promise((r) => setTimeout(r, 1500));
    txStatus = await server.getTransaction(sendRes.hash);
  }

  if (txStatus.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transacción fallida (${txStatus.status}): ${sendRes.hash}`);
  }

  return {
    hash: sendRes.hash,
    explorerUrl: `https://stellar.expert/explorer/testnet/tx/${sendRes.hash}`,
  };
}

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

export async function agentPayMerchant(merchantG: string, amountStroops: bigint) {
  return invokeWithAegisAuth({
    targetContractId: XLM_SAC_ID,
    method: "transfer",
    args: [
      new Address(AEGIS_CONTRACT_ID).toScVal(),
      new Address(merchantG).toScVal(),
      nativeToScVal(amountStroops, { type: "i128" }),
    ],
    role: "Agent",
    signer: agentKeypair,
    feePayer: agentKeypair,
  });
}

export { Address, Contract, Networks, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";

export async function updatePolicy(
  maxPerTxStroops: bigint,
  dailyLimitStroops: bigint,
  maxTxPerMinute: number
) {
  return invokeWithAegisAuth({
    targetContractId: AEGIS_CONTRACT_ID,
    method: "set_policy",
    args: [
      nativeToScVal(maxPerTxStroops, { type: "i128" }),
      nativeToScVal(dailyLimitStroops, { type: "i128" }),
      nativeToScVal(maxTxPerMinute, { type: "u32" }),
    ],
    role: "Owner",
    signer: ownerKeypair,
    feePayer: ownerKeypair,
  });
}

export { nativeToScVal, xdr } from "@stellar/stellar-sdk";

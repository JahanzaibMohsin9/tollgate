/**
 * Live sealed calls (QoreSeal, ML-KEM-1024) on an open channel:
 *   1. publish the provider's and the voucher account's ML-KEM-1024 keys in QoreChain's KEM key registry
 *      (MsgRegisterKEMKey, hybrid signed; skipped when already registered),
 *   2. paid calls whose request AND answer are sealed, each answer opened only after the ML-DSA-87 receipt over
 *      the sealed bytes verified,
 *   3. two refusals that cost nothing: a sealed request replayed with another voucher, and one sealed to the wrong key,
 *   4. ONE claim that settles the channel's vouchers.
 *   npm run sealed [-- <channelId> <calls>]      (defaults: channel 2, 3 calls)
 */
import { evmWindowCost } from "@qorechain/evm";
import { fileURLToPath } from "node:url";
import { formatEther, getAddress, parseEther, type Address, type Hex } from "viem";
import { generateSealKeys } from "@qorechain/qoreseal";
import { TollgateAgent } from "../src/agent.ts";
import { EXPLORER_TX, FEES, NET, ensureKemKey, loadState, openScopedWindow, publicClient, requireAccount, saveState, sleep } from "../src/chain.ts";
import { escrowAbi } from "../src/escrow.ts";
import { TollgateProvider } from "../src/provider.ts";
import { describeEnvelope, registeredKemKey, sealKeysFromMnemonic, sealRequest } from "../src/seal.ts";

const st = loadState();
const escrow = getAddress(st.escrow) as Address;
const channelId = BigInt(process.argv[2] ?? "2");
const CALLS = Number(process.argv[3] ?? "3");
const PRICE = parseEther("0.001");
const say = (s = "") => console.log(s);
const qor = (wei: bigint) => `${formatEther(wei)} QOR`;

const owner = await requireAccount("TG_OWNER_MNEMONIC"); // only its public addresses are used
const providerAcc = await requireAccount("TG_PROVIDER_MNEMONIC");
const voucherAcc = await requireAccount("TG_VOUCHER_MNEMONIC");
const providerSeal = sealKeysFromMnemonic(process.env.TG_PROVIDER_MNEMONIC!.trim());
const voucherSeal = sealKeysFromMnemonic(process.env.TG_VOUCHER_MNEMONIC!.trim());

say(`Tollgate sealed calls (QoreSeal, ML-KEM-1024) on qorechain-diana, block ${await publicClient.getBlockNumber()}`);
say();
say(`1. ML-KEM-1024 keys in QoreChain's KEM key registry (x/pqc MsgRegisterKEMKey)`);
for (const [name, acc, keys, stateKey] of [
  ["provider", providerAcc, providerSeal, "kemProviderTx"],
  ["agent voucher account", voucherAcc, voucherSeal, "kemVoucherTx"],
] as const) {
  const tx = await ensureKemKey(acc, keys.mlkemPublicKey);
  if (tx) {
    st[stateKey] = tx;
    saveState(st);
    await sleep(6000);
  }
  const onChain = await registeredKemKey(NET.rest, acc.cosmos);
  say(`   ${name.padEnd(22)} ${acc.cosmos}  ${onChain ? `${onChain.length}-byte key registered` : "NOT registered"}  ${tx ? `tx ${tx}` : `(already registered${st[stateKey] ? `, tx ${st[stateKey]}` : ""})`}`);
  if (!onChain) throw new Error(`${name} KEM key not visible yet`);
}
say();

const provider = new TollgateProvider({
  account: providerAcc,
  escrow,
  priceWei: PRICE,
  port: 8791,
  vouchersPath: fileURLToPath(new URL("../provider-vouchers.json", import.meta.url)),
  seal: providerSeal,
});
const port = await provider.listen();
const base = `http://127.0.0.1:${port}`;
const agent = new TollgateAgent({
  escrow,
  owner: { evm: getAddress(owner.evm), cosmos: owner.cosmos },
  ed25519PrivateKey: process.env.TG_AGENT_ED25519 as Hex,
  voucher: voucherAcc,
  relayer: await requireAccount("RELAYER_MNEMONIC"),
  statePath: fileURLToPath(new URL("../agent-vouchers.json", import.meta.url)),
  seal: voucherSeal,
});

type Ch = { provider: Address; voucherSigner: Address; deposit: bigint; paid: bigint; exitAt: bigint; closed: boolean };
const channel = async () => (await publicClient.readContract({ address: escrow, abi: escrowAbi, functionName: "channel", args: [channelId] })) as unknown as Ch;
const before = await channel();
if (before.closed || before.exitAt !== 0n) throw new Error(`channel ${channelId} is not open`);
const ch = { id: channelId, provider: getAddress(before.provider) as Address, priceWei: PRICE };
say(`2. ${CALLS} sealed paid calls on channel ${channelId} (deposit ${qor(before.deposit)}, settled ${qor(before.paid)}, vouchers so far ${qor(agent.spent(channelId))})`);
const path = `/v1/pq-status?address=${owner.evm}`;
let valid = 0;
let last: Awaited<ReturnType<typeof agent.fetchSealed>> | undefined;
for (let i = 1; i <= CALLS; i++) {
  last = await agent.fetchSealed(base, path, ch);
  if (!last.ok) throw new Error(`call ${i}: ${last.status} ${last.body}`);
  const ok = last.receiptValid && "opened" in last && last.opened;
  if (ok) valid++;
  const req = describeEnvelope(last.sealedRequest);
  const res = "sealedResponse" in last && last.sealedResponse ? describeEnvelope(last.sealedResponse) : undefined;
  say(`   call ${i}: request ${req.bytes} B sealed (${req.mode}, ${req.mlkemCiphertextBytes}-byte ML-KEM ciphertext) -> answer ${res?.bytes ?? "?"} B sealed; receipt ${last.receiptValid ? "valid" : "INVALID"}, opened ${ok ? "yes" : "NO"}; vouchers ${qor(last.cumulative)}`);
}
if (last?.ok) {
  say(`   what travels: ${last.sealedRequest.slice(0, 64)}…`);
  say(`   what the agent reads after opening: ${last.body}`);
}
say(`   ${valid}/${CALLS} answers verified (ML-DSA-87 receipt) and opened (ML-KEM-1024)`);
say();

say(`3. refused, nothing charged`);
const spent = agent.spent(channelId);
const v1 = `${channelId}.${spent + PRICE}.${Buffer.from(agent.signVoucher(channelId, ch.provider, spent + PRICE)).toString("base64")}`;
const v2 = `${channelId}.${spent + 2n * PRICE}.${Buffer.from(agent.signVoucher(channelId, ch.provider, spent + 2n * PRICE)).toString("base64")}`;
const replay = await fetch(`${base}/v1/sealed`, { method: "POST", headers: { "x-tollgate-voucher": v2 }, body: sealRequest(providerSeal.mlkemPublicKey, { path }, v1) });
say(`   request sealed with one voucher, sent with another  -> HTTP ${replay.status} ${(await replay.json()).error}`);
const wrong = await fetch(`${base}/v1/sealed`, { method: "POST", headers: { "x-tollgate-voucher": v1 }, body: sealRequest(generateSealKeys().mlkemPublicKey, { path }, v1) });
say(`   request sealed to a key that is not the provider's   -> HTTP ${wrong.status} ${(await wrong.json()).error}`);
say(`   provider still holds ${qor(provider.latestVoucher(channelId)!.cumulative)} for channel ${channelId}: neither refusal moved it`);
say();

say(`4. one claim settles the channel's vouchers`);
const perTx = evmWindowCost({ gas: 1_000_000n, maxFeePerGas: FEES.maxFeePerGas });
const win = await openScopedWindow(providerAcc, { blocks: 300n, maxTxs: 1n, maxValueUqor: perTx, allowedTargets: [escrow] });
say(`   scoped EVM window (1 tx, only to the escrow) ${win}`);
await sleep(6000);
const c = await provider.claimLatest(channelId);
if (!c) throw new Error("nothing to claim");
const after = await channel();
say(`   claim(${qor(c.cumulative)}) ${c.hash}  gas ~${c.gasEstimate}`);
say(`   channel ${channelId} settled on chain: ${qor(before.paid)} -> ${qor(after.paid)}`);
st.sealedClaimTx = c.hash;
st.sealedWindowTx = win;
saveState(st);
say();
say(`explorer: ${EXPLORER_TX}${c.hash}`);
provider.close();
process.exit(0);

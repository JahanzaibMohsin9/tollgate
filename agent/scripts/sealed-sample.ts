/**
 * One sealed paid call on the open channel, saved for the demo page (web/src/sealed-sample.json): the sealed
 * request, the sealed answer and the provider's ML-DSA-87 receipt over it, exactly as they travelled.
 * The page verifies the receipt in the browser and shows that the answer opens only with the voucher
 * account's ML-KEM-1024 key, which it does not have. No transaction.
 *   npm run sealed-sample
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress, parseEther, type Address, type Hex } from "viem";
import { TollgateAgent } from "../src/agent.ts";
import { loadState, publicClient, requireAccount } from "../src/chain.ts";
import { escrowAbi } from "../src/escrow.ts";
import { TollgateProvider } from "../src/provider.ts";
import { sealKeysFromMnemonic } from "../src/seal.ts";

const escrow = getAddress(loadState().escrow) as Address;
const channelId = BigInt(process.argv[2] ?? "2");
const PRICE = parseEther("0.001");
const providerAcc = await requireAccount("TG_PROVIDER_MNEMONIC");
const owner = await requireAccount("TG_OWNER_MNEMONIC");
const provider = new TollgateProvider({
  account: providerAcc,
  escrow,
  priceWei: PRICE,
  port: 8793,
  vouchersPath: fileURLToPath(new URL("../provider-vouchers.json", import.meta.url)),
  seal: sealKeysFromMnemonic(process.env.TG_PROVIDER_MNEMONIC!.trim()),
});
const base = `http://127.0.0.1:${await provider.listen()}`;
const agent = new TollgateAgent({
  escrow,
  owner: { evm: getAddress(owner.evm), cosmos: owner.cosmos },
  ed25519PrivateKey: process.env.TG_AGENT_ED25519 as Hex,
  voucher: await requireAccount("TG_VOUCHER_MNEMONIC"),
  relayer: await requireAccount("RELAYER_MNEMONIC"),
  statePath: fileURLToPath(new URL("../agent-vouchers.json", import.meta.url)),
  seal: sealKeysFromMnemonic(process.env.TG_VOUCHER_MNEMONIC!.trim()),
});
const c = (await publicClient.readContract({ address: escrow, abi: escrowAbi, functionName: "channel", args: [channelId] })) as { provider: Address; voucherSigner: Address };

const r = await agent.fetchSealed(base, `/v1/pq-status?address=${owner.evm}`, { id: channelId, provider: getAddress(c.provider) as Address, priceWei: PRICE });
if (!r.ok || !r.receiptValid || !("opened" in r) || !r.opened) throw new Error("sealed call failed");

const sample = {
  note: "A real sealed paid call on qorechain-diana, captured by agent/scripts/sealed-sample.ts. The request was sealed to the provider's ML-KEM-1024 key and the answer to the voucher account's, both read from QoreChain's KEM key registry.",
  capturedAt: new Date().toISOString(),
  channel: channelId.toString(),
  cumulativeWei: r.cumulative.toString(),
  provider: getAddress(c.provider),
  voucherSigner: getAddress(c.voucherSigner),
  sealedRequest: r.sealedRequest,
  sealedResponse: r.sealedResponse,
  receipt: r.receipt, // the x-tollgate-receipt header as it travelled
};
writeFileSync(fileURLToPath(new URL("../../web/src/sealed-sample.json", import.meta.url)), JSON.stringify(sample, null, 2) + "\n");
console.log(`saved: channel ${sample.channel}, cumulative ${sample.cumulativeWei} wei, answer ${r.sealedResponse.length} chars, receipt ${Buffer.from(r.receipt, "base64").length} B`);
console.log(`the agent read: ${r.body}`);
provider.close();
process.exit(0);

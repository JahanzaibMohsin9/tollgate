/**
 * MCP check of sealed calls: a real MCP client spawns src/mcp.ts over stdio (as Claude Desktop / Claude Code
 * would) and calls tollgate_fetch, which now seals the request and the answer with QoreSeal (ML-KEM-1024).
 * No transaction: two paid calls on the open channel, settled later by the provider's next claim.
 *   npm run mcp-sealed
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { parseEther, type Address } from "viem";
import { loadState, requireAccount } from "../src/chain.ts";
import { TollgateProvider } from "../src/provider.ts";
import { sealKeysFromMnemonic } from "../src/seal.ts";

const escrow = loadState().escrow as Address;
const providerAcc = await requireAccount("TG_PROVIDER_MNEMONIC");
const owner = await requireAccount("TG_OWNER_MNEMONIC"); // only the address goes to the MCP server
const PRICE = parseEther("0.001");
const provider = new TollgateProvider({
  account: providerAcc,
  escrow,
  priceWei: PRICE,
  port: 8792,
  vouchersPath: fileURLToPath(new URL("../provider-vouchers.json", import.meta.url)),
  seal: sealKeysFromMnemonic(process.env.TG_PROVIDER_MNEMONIC!.trim()),
});
await provider.listen();

const client = new Client({ name: "tollgate-mcp-sealed", version: "0.1.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "--env-file=.env", "src/mcp.ts"],
    env: {
      ...(process.env as Record<string, string>),
      TOLLGATE_ESCROW: escrow,
      TOLLGATE_PROVIDER: providerAcc.evm,
      TOLLGATE_PROVIDER_URL: "http://127.0.0.1:8792",
      TOLLGATE_PRICE_WEI: PRICE.toString(),
      TG_OWNER_EVM: owner.evm,
    },
  }),
);
const call = async (name: string, args: Record<string, unknown> = {}) => {
  console.log(`\n> model calls ${name}(${Object.keys(args).length ? JSON.stringify(args) : ""})`);
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
  for (const l of r.content.map((c) => c.text).join("\n").split("\n")) console.log(`    ${l}`);
};
const fetchTool = (await client.listTools()).tools.find((t) => t.name === "tollgate_fetch");
console.log(`tollgate_fetch, as the model sees it: ${fetchTool?.description}`);
await call("tollgate_fetch", { path: `/v1/pq-status?address=${owner.evm}` });
await call("tollgate_fetch", { path: `/v1/pq-status?address=${providerAcc.evm}` });
await call("tollgate_status");
console.log(`\nprovider: ${provider.stats.sealedCalls} sealed calls served, ${provider.stats.paidCalls} paid`);
await client.close();
provider.close();
process.exit(0);

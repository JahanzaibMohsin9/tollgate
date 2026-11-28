// Offline tests for the agent, provider and signed texts (no network, no funds):  npm test
// The on-chain parts are covered by the Foundry suite and the live runs in docs/TESTNET_RUN.md.
import { deriveUnifiedAccount, generateMnemonic } from "@qorechain/sdk";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import { TollgateAgent } from "../src/agent.ts";
import { TollgateProvider } from "../src/provider.ts";
import { providerText, qoreSignBytes, voucherText } from "../src/texts.ts";

const ESCROW = "0xc764E126AB277F9a1b46d45101A2F1Cf7BcdC408" as Address;
const PROVIDER = "0xb518Ae67AE27122D4314366cC58F18813dc88868" as Address;

test("voucherText is byte-identical to the text the live run checked against the contract", () => {
  // From docs/TESTNET_RUN.md section 6 (verified equal to ChannelEscrow.voucherText via eth_call).
  const expected = [
    "Tollgate voucher v1",
    "chain: 9800",
    "escrow: 0xc764e126ab277f9a1b46d45101a2f1cf7bcdc408",
    "channel: 0",
    "provider: 0xb518ae67ae27122d4314366cc58f18813dc88868",
    "cumulative wei: 1000000000000000",
  ].join("\n");
  assert.equal(voucherText({ chainId: 9800, escrow: ESCROW, channelId: 0n, provider: PROVIDER, cumulativeWei: 10n ** 15n }), expected);
});

test("signed bytes come from QoreSign (@qorechain/qoresign): message-signing-v1 framing, what pqcVerify is given", () => {
  const text = voucherText({ chainId: 9800, escrow: ESCROW, channelId: 2n, provider: PROVIDER, cumulativeWei: 3_000_000_000_000_000n });
  const bytes = qoreSignBytes(text);
  assert.equal(Buffer.from(bytes).toString("utf8"), "qorechain-msg-v1|qorechain-diana|" + text);
});

test("providerText binds the voucher signer and is byte-identical to the live approval", () => {
  const expected = [
    "Tollgate provider v1",
    "chain: 9800",
    "escrow: 0xc764e126ab277f9a1b46d45101a2f1cf7bcdc408",
    "owner: 0x8d1d8bce31cd200587ec853d10ab5af45699459a",
    "provider: 0xb518ae67ae27122d4314366cc58f18813dc88868",
    "voucher signer: 0xc76b568737a209161d24317d66b42551749de243",
    "nonce: 0",
    "valid until: 1795218032",
  ].join("\n");
  const got = providerText({
    chainId: 9800,
    escrow: ESCROW,
    owner: "0x8D1D8BCe31cd200587Ec853D10aB5aF45699459A",
    provider: PROVIDER,
    voucherSigner: "0xC76b568737A209161D24317D66b42551749DE243",
    nonce: 0n,
    deadline: 1795218032n,
  });
  assert.equal(got, expected);
});

// ---------------------------------------------------------------- provider persistence (review P-1)

async function providerWith(file: string, escrow: Address = ESCROW) {
  const account = await deriveUnifiedAccount(generateMnemonic(), 0);
  return new TollgateProvider({ account, escrow, priceWei: 10n ** 15n, vouchersPath: file });
}

test("provider reads legacy files as its own escrow and keeps other escrows' vouchers on save", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-"));
  const file = join(dir, "vouchers.json");
  const other = "0x1111111111111111111111111111111111111111";
  writeFileSync(
    file,
    JSON.stringify({
      "3": { cumulative: "5", sig: Buffer.from([1, 2]).toString("base64") }, // legacy: this escrow
      [`${other}:3`]: { cumulative: "9", sig: Buffer.from([3]).toString("base64") }, // another escrow
    }),
  );
  const p = await providerWith(file);
  assert.equal(p.latestVoucher(3n)?.cumulative, 5n);
  (p as unknown as { persist(): void }).persist();
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), [`${ESCROW.toLowerCase()}:3`, `${other}:3`].sort());
  assert.equal(saved[`${other}:3`].cumulative, "9", "another escrow's earned voucher must survive");
  assert.equal(existsSync(`${file}.tmp`), false, "atomic write leaves no temp file");
});

test("a provider for another escrow does not pick up these vouchers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-"));
  const file = join(dir, "vouchers.json");
  writeFileSync(file, JSON.stringify({ [`${ESCROW.toLowerCase()}:0`]: { cumulative: "7", sig: "AQ==" } }));
  const p = await providerWith(file, "0x2222222222222222222222222222222222222222");
  assert.equal(p.latestVoucher(0n), undefined);
});

// ---------------------------------------------------------------- agent: totals advance only on consumption

async function agentWith(statePath: string) {
  const voucher = await deriveUnifiedAccount(generateMnemonic(), 0);
  return new TollgateAgent({
    escrow: ESCROW,
    owner: { evm: "0x8D1D8BCe31cd200587Ec853D10aB5aF45699459A", cosmos: "qor1unused" },
    ed25519PrivateKey: `0x${"11".repeat(32)}` as Hex,
    voucher,
    relayer: voucher,
    statePath,
  });
}

async function fakeProvider(handler: (voucher: string | undefined) => { status: number; headers?: Record<string, string>; body: string }) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const v = req.headers["x-tollgate-voucher"] as string | undefined;
    if (v) seen.push(v);
    const r = handler(v);
    res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
    res.end(r.body);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => server.close() };
}

test("agent does not advance its total on 402 or on a route that did not consume the voucher", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-"));
  const agent = await agentWith(join(dir, "agent.json"));
  const ch = { id: 1n, provider: PROVIDER, priceWei: 10n ** 15n };

  const unpaid = await fakeProvider(() => ({ status: 200, body: "{}" })); // no x-tollgate-cumulative header
  const r1 = await agent.fetch(`${unpaid.url}/health`, ch);
  unpaid.close();
  assert.equal(r1.ok, false);
  assert.equal(agent.spent(1n), 0n);

  const refusing = await fakeProvider(() => ({ status: 402, body: JSON.stringify({ error: "payment required" }) }));
  const r2 = await agent.fetch(`${refusing.url}/v1/x`, ch);
  refusing.close();
  assert.equal(r2.ok, false);
  assert.equal(agent.spent(1n), 0n);
  // the voucher it offered was exactly one call's price, ML-DSA-87 signed (4627 bytes)
  const [id, cum, sig] = refusing.seen[0].split(".");
  assert.equal(id, "1");
  assert.equal(cum, (10n ** 15n).toString());
  assert.equal(Buffer.from(sig, "base64").length, 4627);
});

test("QoreChain's MCP server (@qorechain/mcp) starts over stdio and exposes the read tools the preflight uses", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { qorechainMcpBin } = await import("../src/qorechain.ts");
  const client = new Client({ name: "tollgate-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [qorechainMcpBin(), "--network", "testnet"], stderr: "ignore" }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  await client.close();
  for (const n of ["get_address_info", "get_pq_status", "read_contract"]) assert.ok(names.includes(n), `${n} missing`);
  // It is read-only by design: no tool signs or broadcasts.
  assert.ok(!names.some((n) => /sign|broadcast|send/.test(n)), names.join(","));
});

// ---------------------------------------------------------------- QoreSeal sealed calls (ML-KEM-1024)

test("QoreSeal: a sealed request opens only with the provider's key AND the exact voucher it was sent with", async () => {
  const { generateSealKeys, parseEnvelope, envelopeFromText } = await import("@qorechain/qoreseal");
  const { sealRequest, openRequest } = await import("../src/seal.ts");
  const provider = generateSealKeys();
  const voucher = "2.6000000000000000.AAAA";
  const text = sealRequest(provider.mlkemPublicKey, { path: "/v1/pq-status?address=0xabc" }, voucher);
  assert.ok(text.startsWith("qoreseal:"));
  const env = parseEnvelope(envelopeFromText(text));
  assert.equal(env.mode, "mlkem", "ML-KEM-1024 only: nothing classical in the key exchange");
  assert.equal(env.entries[0].mlkemCiphertext.length, 1568);
  assert.ok(!Buffer.from(envelopeFromText(text)).toString("latin1").includes("pq-status"), "the path is not visible");
  assert.deepEqual(openRequest(provider, text, voucher), { path: "/v1/pq-status?address=0xabc" });
  assert.throws(() => openRequest(provider, text, "2.7000000000000000.AAAA"), "replayed with another voucher");
  assert.throws(() => openRequest(generateSealKeys(), text, voucher), "someone else's key");
});

test("QoreSeal: a sealed answer is bound to its channel and cumulative amount", async () => {
  const { generateSealKeys } = await import("@qorechain/qoreseal");
  const { sealResponse, openResponse } = await import("../src/seal.ts");
  const payer = generateSealKeys();
  const text = sealResponse(payer.mlkemPublicKey, '{"q_day_ready":true}', 2n, 6n);
  assert.equal(openResponse(payer, text, 2n, 6n), '{"q_day_ready":true}');
  assert.throws(() => openResponse(payer, text, 2n, 7n));
  assert.throws(() => openResponse(payer, text, 3n, 6n));
});

test("provider: a sealed request it cannot open is refused with 400 before any voucher is taken", async () => {
  const { generateSealKeys } = await import("@qorechain/qoreseal");
  const { sealRequest } = await import("../src/seal.ts");
  const dir = mkdtempSync(join(tmpdir(), "tollgate-"));
  const account = await deriveUnifiedAccount(generateMnemonic(), 0);
  const keys = generateSealKeys();
  const p = new TollgateProvider({ account, escrow: ESCROW, priceWei: 10n ** 15n, vouchersPath: join(dir, "v.json"), port: 0, seal: keys });
  const base = `http://127.0.0.1:${await p.listen()}`;
  const voucher = "2.6000000000000000.AAAA";
  const wrongKey = sealRequest(generateSealKeys().mlkemPublicKey, { path: "/v1/pq-status?address=0x0" }, voucher);
  const r = await fetch(`${base}/v1/sealed`, { method: "POST", headers: { "x-tollgate-voucher": voucher }, body: wrongKey });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /nothing was charged/);
  const replay = sealRequest(keys.mlkemPublicKey, { path: "/v1/pq-status?address=0x0" }, "2.5000000000000000.AAAA");
  assert.equal((await fetch(`${base}/v1/sealed`, { method: "POST", headers: { "x-tollgate-voucher": voucher }, body: replay })).status, 400);
  assert.equal(p.latestVoucher(2n), undefined, "no voucher was stored");
  assert.equal((await (await fetch(`${base}/health`)).json()).sealed, true);
  p.close();
});

test("agent: fetchSealed opens the answer only after the provider's ML-DSA-87 receipt over the sealed bytes verifies", async () => {
  const { generateSealKeys } = await import("@qorechain/qoreseal");
  const { openRequest, sealResponse } = await import("../src/seal.ts");
  const { mldsa87 } = await import("@qorechain/pqc");
  const { createHash } = await import("node:crypto");
  const { receiptText } = await import("../src/texts.ts");
  const dir = mkdtempSync(join(tmpdir(), "tollgate-"));
  const voucher = await deriveUnifiedAccount(generateMnemonic(), 0);
  const payerSeal = generateSealKeys();
  const providerSeal = generateSealKeys();
  const providerPq = await deriveUnifiedAccount(generateMnemonic(), 0);
  const agent = new TollgateAgent({
    escrow: ESCROW,
    owner: { evm: "0x8D1D8BCe31cd200587Ec853D10aB5aF45699459A", cosmos: "qor1unused" },
    ed25519PrivateKey: `0x${"11".repeat(32)}` as Hex,
    voucher,
    relayer: voucher,
    statePath: join(dir, "a.json"),
    seal: payerSeal,
  });
  // Keys the agent would read from chain (pqcKeyStatus and the KEM key registry), stubbed for the offline test.
  (agent as unknown as { providerKeys: Map<string, Uint8Array> }).providerKeys.set(PROVIDER, providerPq.pqc.publicKey);
  (agent as unknown as { providerKems: Map<string, Uint8Array> }).providerKems.set(PROVIDER, providerSeal.mlkemPublicKey);

  let tamper = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const v = req.headers["x-tollgate-voucher"] as string;
    const [id, cum] = v.split(".");
    const inner = openRequest(providerSeal, body, v); // the provider can read it
    let out = sealResponse(payerSeal.mlkemPublicKey, JSON.stringify({ path: inner.path, q_day_ready: true }), BigInt(id), BigInt(cum));
    const sha = createHash("sha256").update(out).digest("hex");
    const receipt = mldsa87.sign(providerPq.pqc.secretKey, qoreSignBytes(receiptText({ provider: PROVIDER, channelId: BigInt(id), cumulativeWei: BigInt(cum), bodySha256: sha })));
    if (tamper) out = sealResponse(payerSeal.mlkemPublicKey, JSON.stringify({ q_day_ready: false }), BigInt(id), BigInt(cum));
    res.writeHead(200, { "x-tollgate-cumulative": cum, "x-tollgate-receipt": Buffer.from(receipt).toString("base64") });
    res.end(out);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const ch = { id: 2n, provider: PROVIDER, priceWei: 10n ** 15n };

  const r = await agent.fetchSealed(base, "/v1/pq-status?address=0xabc", ch);
  assert.ok(r.ok && r.receiptValid && r.opened);
  assert.deepEqual(JSON.parse(r.body), { path: "/v1/pq-status?address=0xabc", q_day_ready: true });
  assert.ok(r.sealedRequest.startsWith("qoreseal:") && !r.sealedRequest.includes("pq-status"));

  tamper = true; // provider swaps the sealed answer after signing: the receipt no longer matches, nothing is opened
  const t = await agent.fetchSealed(base, "/v1/pq-status?address=0xabc", ch);
  server.close();
  assert.ok(t.ok && !t.receiptValid && !("opened" in t && t.opened));
  assert.equal(agent.spent(2n), 2n * 10n ** 15n, "both calls were paid (the voucher was consumed)");
});

test("MsgRegisterKEMKey: the SDK message the signer sends is byte-identical to QoreSeal's buildRegisterKemKeyMessage", async () => {
  const { buildRegisterKemKeyMessage, generateSealKeys } = await import("@qorechain/qoreseal");
  const { msg, qorechainRegistry } = await import("@qorechain/sdk");
  const k = generateSealKeys().mlkemPublicKey;
  const sender = "qor1ca44dpeh5gy3v8fyx97kddp9296fmcjrau7q6t";
  type Reg = { encodeAsAny(m: unknown): { typeUrl: string; value: Uint8Array } };
  const reg = (typeof qorechainRegistry === "function" ? (qorechainRegistry as () => Reg)() : qorechainRegistry) as unknown as Reg;
  const ours = reg.encodeAsAny(msg.pqc.registerKemKey({ sender, algorithmId: 2, publicKey: k }));
  const ref = buildRegisterKemKeyMessage({ sender, mlkemPublicKey: k });
  assert.equal(ours.typeUrl, ref.typeUrl);
  assert.deepEqual(Buffer.from(ours.value), Buffer.from(ref.value));
});

/**
 * Sealed calls with QoreSeal (@qorechain/qoreseal): ML-KEM-1024 (FIPS 203) encryption between the agent and
 * the provider, with both public keys read from QoreChain's KEM key registry (x/pqc MsgRegisterKEMKey).
 *
 *  - The agent seals each request to the PROVIDER's registered key. The voucher header is the envelope's
 *    associated data, so a sealed request only opens together with the exact voucher it was sent with.
 *  - The provider seals each response to the channel's VOUCHER SIGNER's registered key: the account the owner
 *    approved and the escrow pinned at open, read from chain, never from the request. Associated data:
 *    "<channel>.<cumulative wei>", binding the answer to the payment.
 *  - The provider's ML-DSA-87 receipt signs sha256 of the sealed body as sent, so the payment proof covers the
 *    ciphertext and anyone can check it without being able to read it.
 *
 * Mode: ML-KEM-1024 only (QoreSeal "mlkem"). Both keys come straight from the chain registry, so no recipient
 * card is needed, and nothing in the key exchange is classical.
 * What stays public: addresses, amounts, timing and sizes (QoreSeal seals payloads, not metadata).
 */
import { deriveSealKeys, envelopeFromText, envelopeToText, open, parseEnvelope, seal, type SealKeyPair } from "@qorechain/qoreseal";
import { fetchKemKey } from "@qorechain/qoreseal/network";

export const SEAL_CHAIN_ID = "qorechain-diana";
export const PURPOSE_REQUEST = "tollgate-request-v1";
export const PURPOSE_RESPONSE = "tollgate-response-v1";
export const SEAL_MODE = "mlkem" as const;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** QoreSeal keys derived from an account's BIP-39 mnemonic (QoreSeal spec section 4, index 0). */
export const sealKeysFromMnemonic = (mnemonic: string): SealKeyPair => deriveSealKeys({ mnemonic, index: 0 });

/** The request a sealed call carries: the paid path the plain API would have been asked for. */
export interface SealedRequest {
  path: string;
}

export function sealRequest(providerKemKey: Uint8Array, req: SealedRequest, voucherHeader: string): string {
  const env = seal({
    chainId: SEAL_CHAIN_ID,
    purpose: PURPOSE_REQUEST,
    mode: SEAL_MODE,
    recipients: [{ mlkemPublicKey: providerKemKey }],
    plaintext: enc.encode(JSON.stringify(req)),
    aad: enc.encode(voucherHeader),
  });
  return envelopeToText(env);
}

export function openRequest(keys: SealKeyPair, text: string, voucherHeader: string): SealedRequest {
  const plain = open({ chainId: SEAL_CHAIN_ID, purpose: PURPOSE_REQUEST, envelope: envelopeFromText(text.trim()), keys, aad: enc.encode(voucherHeader) });
  const req = JSON.parse(dec.decode(plain)) as SealedRequest;
  if (typeof req.path !== "string") throw new Error("sealed request has no path");
  return req;
}

export const responseAad = (channelId: bigint, cumulativeWei: bigint) => enc.encode(`${channelId}.${cumulativeWei}`);

export function sealResponse(recipientKemKey: Uint8Array, body: string, channelId: bigint, cumulativeWei: bigint): string {
  const env = seal({
    chainId: SEAL_CHAIN_ID,
    purpose: PURPOSE_RESPONSE,
    mode: SEAL_MODE,
    recipients: [{ mlkemPublicKey: recipientKemKey }],
    plaintext: enc.encode(body),
    aad: responseAad(channelId, cumulativeWei),
  });
  return envelopeToText(env);
}

export function openResponse(keys: SealKeyPair, text: string, channelId: bigint, cumulativeWei: bigint): string {
  return dec.decode(open({ chainId: SEAL_CHAIN_ID, purpose: PURPOSE_RESPONSE, envelope: envelopeFromText(text.trim()), keys, aad: responseAad(channelId, cumulativeWei) }));
}

/** Structure of an envelope (mode, recipients, sizes), for logs and the demo page. Reads no plaintext. */
export function describeEnvelope(text: string) {
  const bytes = envelopeFromText(text.trim());
  const p = parseEnvelope(bytes);
  return { bytes: bytes.length, mode: p.mode, recipients: p.entries.length, mlkemCiphertextBytes: p.entries[0]?.mlkemCiphertext.length ?? 0 };
}

/** An account's ML-KEM-1024 key from QoreChain's KEM key registry (qor1… or 0x…), or undefined if none. */
export async function registeredKemKey(rest: string, address: string): Promise<Uint8Array | undefined> {
  const st = await fetchKemKey({ rest, address });
  return st.registered && st.algorithmId === 2 && st.publicKey ? st.publicKey : undefined;
}

export const sameBytes = (a?: Uint8Array, b?: Uint8Array) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

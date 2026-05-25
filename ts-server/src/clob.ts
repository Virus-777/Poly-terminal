import { ClobClient, AssetType, SignatureTypeV2, Chain } from '@polymarket/clob-client-v2';
import { Wallet } from '@ethersproject/wallet';
import {
  CLOB_HOST, CHAIN_ID,
  PRIVATE_KEY, SIG_TYPE, FUNDER_ADDR,
  OUTCOME_TOKEN_DECIMALS,
} from './config.js';
import type { OpenOrder } from './models.js';
import { formatMMDDHHMM } from './api.js';

export type ClobAuthResult = {
  client: ClobClient;
  address: string;
};

/**
 * Construct and authenticate a CLOB client.
 *
 * The v2 SDK uses an options-object constructor and does not expose
 * setApiCreds() — instead we derive creds with an unauthenticated client,
 * then construct a second (authenticated) client that carries them.
 *
 * Throws on any error — the caller (clob-init worker) decides whether the
 * error is transient (retry) or permanent (give up and stay read-only).
 */
export async function authenticateClob(): Promise<ClobAuthResult> {
  const wallet = new Wallet(PRIVATE_KEY);
  const sigType: SignatureTypeV2 = (SIG_TYPE as SignatureTypeV2) || SignatureTypeV2.EOA;
  const funder = FUNDER_ADDR || undefined;
  const chain: Chain = CHAIN_ID as Chain;

  // Step 1: unauthenticated client to derive API creds
  const unauthClient = new ClobClient({
    host: CLOB_HOST,
    chain,
    signer: wallet as any,
    signatureType: sigType,
    funderAddress: funder,
  });

  const creds = await unauthClient.createOrDeriveApiKey();

  // Step 2: authenticated client that carries the derived creds
  const client = new ClobClient({
    host: CLOB_HOST,
    chain,
    signer: wallet as any,
    creds,
    signatureType: sigType,
    funderAddress: funder,
  });

  // address is the signing wallet (EOA). For proxy/Safe accounts the balance
  // we want is the proxy/funder balance, but the SDK handles that lookup
  // internally based on signatureType.
  const address = await wallet.getAddress();
  return { client, address };
}

/**
 * Fetch USDC balance in whole units (e.g. 50.0). Returns null on transient error.
 */
export async function fetchBalance(client: ClobClient): Promise<number | null> {
  try {
    const r = await client.getBalanceAllowance({
      asset_type: AssetType.COLLATERAL,
    });
    if (!r || r.balance === undefined || r.balance === null) return null;
    const bal = Math.floor(Number(r.balance)) / (10 ** OUTCOME_TOKEN_DECIMALS);
    return bal;
  } catch (e) {
    if (isTransient(e)) return null;
    throw e;
  }
}

/**
 * Fetch open orders. Returns [] on transient error.
 *
 * `upToken` / `downToken` are passed so we can label each order.
 */
export async function fetchOpenOrders(
  client: ClobClient,
  upToken: string,
  downToken: string,
): Promise<OpenOrder[]> {
  try {
    const raw = (await client.getOpenOrders({})) ?? [];
    const orders: OpenOrder[] = [];
    for (const o of raw) {
      const label = o.asset_id === upToken ? 'UP' : o.asset_id === downToken ? 'DOWN' : '?';
      // created_at is a number (Unix seconds) in the SDK type
      let createdAt = '';
      if (o.created_at) {
        const ms = o.created_at * 1000;
        if (Number.isFinite(ms) && ms > 0) {
          createdAt = formatMMDDHHMM(new Date(ms));
        }
      }
      orders.push({
        orderId: String(o.id ?? '').slice(-10),
        label,
        side: String(o.side ?? ''),
        price: Number(o.price ?? 0),
        originalSize: Number(o.original_size ?? 0),
        sizeMatched: Number(o.size_matched ?? 0),
        status: String(o.status ?? ''),
        createdAt,
      });
    }
    return orders;
  } catch (e) {
    if (isTransient(e)) return [];
    throw e;
  }
}

/**
 * Preflight: confirm CLOB transport is reachable. Hits /ok and /time.
 * Returns the server time string on success. Throws on failure.
 */
export async function preflight(): Promise<string> {
  const ok = await fetch(`${CLOB_HOST}/ok`, { signal: AbortSignal.timeout(10000) });
  if (ok.status !== 200) throw new Error(`/ok status ${ok.status}`);
  const t = await fetch(`${CLOB_HOST}/time`, { signal: AbortSignal.timeout(10000) });
  if (t.status !== 200) throw new Error(`/time status ${t.status}`);
  return await t.text();
}

/** Returns true for network blips / 5xx — caller should swallow and retry. */
export function isTransient(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes('status_code=None')) return true;
  if (msg.includes('timed out') || msg.toLowerCase().includes('timeout')) return true;
  for (const code of [500, 502, 503, 504]) {
    if (msg.includes(`status_code=${code}`)) return true;
    if (msg.includes(` ${code} `)) return true;
  }
  return false;
}

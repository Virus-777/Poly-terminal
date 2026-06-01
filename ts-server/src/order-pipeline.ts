import type { ClobClient, SignedOrder } from '@polymarket/clob-client-v2';
import { OrderType, Side } from '@polymarket/clob-client-v2';

/**
 * Intents the pipeline caches. Each lifecycle event of a real-mode pair
 * may pre-sign one of these and replay it via getSigned() at fire-time.
 */
export type PipelineIntent = 'opp' | 'profitMain' | 'profitOpp' | 'emergencyOpp' | 'emergencyMain';

/**
 * Pre-sign cache. createOrder / createMarketOrder calls go through here so
 * the executor can kick off signing concurrently with whatever else it's
 * doing and read the result later. Pipeline owns no execution semantics —
 * it just holds SignedOrder objects keyed by intent.
 */
export class OrderPipeline {
  private cache: Map<PipelineIntent, SignedOrder> = new Map();

  constructor(private readonly clob: ClobClient) {}

  async signMainFak(args: {
    side: 'BUY' | 'SELL';
    tokenID: string;
    /** $ for BUY; shares for SELL */
    amount: number;
    /** worst-price cap (slippage protection) */
    price: number;
    /** when set, cache the signed order under this intent for later replay */
    intent?: PipelineIntent;
  }): Promise<SignedOrder> {
    const userOrder = {
      tokenID: args.tokenID,
      price: args.price,
      amount: args.amount,
      side: args.side === 'BUY' ? Side.BUY : Side.SELL,
      orderType: OrderType.FAK,
    };
    const signed = await this.clob.createMarketOrder(userOrder as any, undefined);
    if (args.intent) this.cache.set(args.intent, signed);
    return signed;
  }

  async signLimit(
    intent: PipelineIntent,
    args: {
      side: 'BUY' | 'SELL';
      tokenID: string;
      price: number;
      size: number;
    },
  ): Promise<SignedOrder> {
    const userOrder = {
      tokenID: args.tokenID,
      price: args.price,
      size: args.size,
      side: args.side === 'BUY' ? Side.BUY : Side.SELL,
      orderType: OrderType.GTC,
    };
    const signed = await this.clob.createOrder(userOrder as any, undefined);
    this.cache.set(intent, signed);
    return signed;
  }

  getSigned(intent: PipelineIntent): SignedOrder | null {
    return this.cache.get(intent) ?? null;
  }

  clear(): void {
    this.cache.clear();
  }
}

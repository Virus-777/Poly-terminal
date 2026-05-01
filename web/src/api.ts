import type { AutoConfigReq, AutoToggleResp, ManualBuyReq, ManualSellReq, ManualResp } from './types';

async function postJSON<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method:  'POST',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body:    body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`${res.status} ${detail || res.statusText}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  toggleAuto:    ()                    => postJSON<AutoToggleResp>('/api/auto/toggle'),
  setAutoConfig: (b: AutoConfigReq)    => postJSON<AutoToggleResp>('/api/auto/config', b),
  manualBuy:     (b: ManualBuyReq)     => postJSON<ManualResp>    ('/api/manual/buy',  b),
  manualSell:    (b: ManualSellReq)    => postJSON<ManualResp>    ('/api/manual/sell', b),
};

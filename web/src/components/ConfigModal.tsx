import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../store';

type Props = {
  open: boolean;
  onClose: () => void;
};

/**
 * Live strategy-config editor. Reads STRAT_CFG + STRAT_META from the store
 * (seeded by the snapshot, refreshed on every `strat_cfg` event). Local edit
 * buffer is committed to POST /api/strategy/config on Apply. Server mutates
 * STRAT_CFG in place and broadcasts a `strat_cfg` event so all clients sync.
 */
export default function ConfigModal({ open, onClose }: Props) {
  const stratCfg  = useStore(s => s.stratCfg);
  const stratMeta = useStore(s => s.stratMeta);
  const recentlyChanged = useStore(s => s.stratCfgRecentlyChanged);

  // Local edit buffer. Each value is stored as a string so the user can type
  // freely (intermediate states like "0." or empty input). Parsed on submit.
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-seed the draft whenever the modal opens or the server-side config
  // changes (so stale local edits don't drift).
  useEffect(() => {
    if (!open) return;
    const next: Record<string, string> = {};
    for (const k of Object.keys(stratCfg)) {
      const v = stratCfg[k];
      next[k] = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
    }
    setDraft(next);
    setError(null);
  }, [open, stratCfg]);

  // Group fields by section in metadata-declaration order.
  const sections = useMemo(() => {
    const order: string[] = [];
    const groups: Record<string, string[]> = {};
    for (const key of Object.keys(stratMeta)) {
      const sec = stratMeta[key]?.section ?? 'Other';
      if (!(sec in groups)) {
        groups[sec] = [];
        order.push(sec);
      }
      groups[sec].push(key);
    }
    return { order, groups };
  }, [stratMeta]);

  if (!open) return null;

  const isDirty = (key: string): boolean => {
    const cur = stratCfg[key];
    const drf = draft[key];
    if (cur === undefined || drf === undefined) return false;
    if (typeof cur === 'boolean') return (cur ? '1' : '0') !== drf;
    return String(cur) !== drf;
  };

  const dirtyKeys = Object.keys(stratMeta).filter(isDirty);

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    // Parse only the dirty keys into typed values.
    const payload: Record<string, number | boolean> = {};
    for (const k of dirtyKeys) {
      const meta = stratMeta[k];
      const raw = draft[k] ?? '';
      if (meta.kind === 'bool') {
        payload[k] = raw === '1' || raw.toLowerCase() === 'true';
      } else {
        const n = Number(raw);
        if (!Number.isFinite(n)) {
          setError(`"${meta.label}" must be a finite number (got "${raw}")`);
          setSubmitting(false);
          return;
        }
        payload[k] = n;
      }
    }
    try {
      const res = await fetch('/api/strategy/config', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.ok === false) {
        setError(body?.error ?? `HTTP ${res.status}`);
      }
      // Server will broadcast `strat_cfg` over the WS; the store reseeds the
      // draft on the next render. No explicit local update needed.
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm"
         onClick={onClose}>
      <div className="bg-bg-elev border border-border rounded-lg w-[820px] max-w-[95vw] max-h-[88vh] flex flex-col"
           onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="px-5 py-3 border-b border-border flex items-baseline justify-between">
          <div>
            <span className="text-text-dim text-xs uppercase tracking-wide mr-2">Live config</span>
            <span className="text-white font-semibold">Strategy parameters</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-text-dim text-xs">
              {dirtyKeys.length === 0 ? 'no edits' : `${dirtyKeys.length} field${dirtyKeys.length === 1 ? '' : 's'} edited`}
            </span>
            <button onClick={onClose}
                    className="text-text-dim hover:text-white text-lg leading-none px-2"
                    aria-label="Close">×</button>
          </div>
        </div>

        {/* Body — scrollable */}
        <div className="flex-1 overflow-y-auto px-5 py-3">
          {sections.order.map((sec) => (
            <div key={sec} className="mb-5">
              <div className="text-text-dim text-xs uppercase tracking-wide border-b border-border/50 pb-1 mb-2">
                {sec}
              </div>
              <div className="space-y-2">
                {sections.groups[sec].map((key) => {
                  const meta = stratMeta[key];
                  const flash = recentlyChanged.includes(key);
                  const dirty = isDirty(key);
                  return (
                    <div key={key}
                         className={`grid grid-cols-[260px_140px_1fr] items-start gap-3 px-2 py-1.5 rounded ${
                           flash ? 'bg-yellow-300/10' : ''
                         } ${dirty ? 'ring-1 ring-cyan-500/30' : ''}`}>
                      <div className="min-w-0">
                        <div className="text-white text-sm">{meta.label}</div>
                        <div className="text-text-dim text-[11px] font-mono">{key}</div>
                      </div>
                      <div className="flex items-center gap-1">
                        {meta.kind === 'bool' ? (
                          <select
                            value={draft[key] ?? ''}
                            onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                            className="bg-bg border border-border rounded px-2 py-1 text-sm text-white w-full">
                            <option value="0">off</option>
                            <option value="1">on</option>
                          </select>
                        ) : (
                          <>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={draft[key] ?? ''}
                              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                              className="bg-bg border border-border rounded px-2 py-1 text-sm text-white tabular-nums w-full"/>
                            {meta.unit && (
                              <span className="text-text-dim text-xs select-none">{meta.unit}</span>
                            )}
                          </>
                        )}
                      </div>
                      <div className="text-text-dim text-xs leading-snug">{meta.description}</div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {Object.keys(stratMeta).length === 0 && (
            <div className="text-text-dim text-sm py-8 text-center">
              Waiting for snapshot…
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-border flex items-center justify-between">
          <div className="text-xs">
            {error && <span className="text-red-400">{error}</span>}
            {!error && submitting && <span className="text-text-dim">Applying…</span>}
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onClose}
                    className="px-3 py-1.5 text-sm rounded border border-border text-text-dim hover:text-white hover:border-white/30">
              Close
            </button>
            <button onClick={submit}
                    disabled={submitting || dirtyKeys.length === 0}
                    className="px-3 py-1.5 text-sm rounded bg-cyan-600 hover:bg-cyan-500 text-white
                               disabled:bg-bg disabled:text-text-dim disabled:cursor-not-allowed">
              Apply {dirtyKeys.length > 0 && `(${dirtyKeys.length})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

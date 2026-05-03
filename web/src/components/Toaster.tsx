import { useEffect } from 'react';
import { useStore, type Toast } from '../store';

const TOAST_TTL_MS = 4000;

const toneClass: Record<Toast['tone'], string> = {
  info:    'bg-blue-700 border-blue-500 text-white',
  success: 'bg-green-700 border-green-500 text-white',
  warn:    'bg-amber-600 border-amber-400 text-black',
  danger:  'bg-red-700 border-red-500 text-white',
};

const toneIcon: Record<Toast['tone'], string> = {
  info:    '▲',
  success: '✓',
  warn:    '⏰',
  danger:  '✗',
};

function ToastItem({ t }: { t: Toast }) {
  const dismiss = useStore(s => s.dismissToast);
  useEffect(() => {
    const timer = window.setTimeout(() => dismiss(t.id), TOAST_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [t.id, dismiss]);

  return (
    <div
      role="status"
      className={`pointer-events-auto rounded border px-3 py-2 shadow-lg ${toneClass[t.tone]} animate-fade-in`}
      onClick={() => dismiss(t.id)}
      title="Click to dismiss"
    >
      <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide">
        <span className="text-base leading-none">{toneIcon[t.tone]}</span>
        <span>{t.title}</span>
      </div>
      <div className="text-xs font-mono mt-0.5 opacity-90">{t.body}</div>
    </div>
  );
}

export default function Toaster() {
  const toasts = useStore(s => s.toasts);
  if (toasts.length === 0) return null;
  return (
    <div className="fixed top-14 right-4 z-50 flex flex-col gap-2 max-w-xs pointer-events-none">
      {toasts.map(t => <ToastItem key={t.id} t={t} />)}
    </div>
  );
}

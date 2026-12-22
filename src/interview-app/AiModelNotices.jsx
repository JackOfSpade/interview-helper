import React, { useEffect, useState } from 'react';
import { Info } from 'lucide-react';

/** What the daily check for newer AI models found. Each notice stays until it is dismissed. */
export function AiModelNotices({ onError }) {
  const [notices, setNotices] = useState([]);

  useEffect(() => {
    const api = window.interviewAppAPI;
    if (typeof api?.getAiModelNotices !== 'function') return undefined;
    let disposed = false;
    let changed = false;
    const unsubscribe = api.onAiModelNoticesChanged?.((list) => { changed = true; if (!disposed && Array.isArray(list)) setNotices(list); });
    api.getAiModelNotices().then((list) => { if (!disposed && !changed && Array.isArray(list)) setNotices(list); }).catch(() => {});
    return () => { disposed = true; unsubscribe?.(); };
  }, []);

  const dismiss = async (id) => {
    try { setNotices(await window.interviewAppAPI.dismissAiModelNotice({ id })); }
    catch (error) { onError?.(error?.message || 'The notice could not be dismissed.'); }
  };
  return notices.map(notice => (
    <div key={notice.id} role="status" className="flex items-start gap-2 rounded-xl border border-violet-400/30 bg-neutral-900/95 px-3 py-2 text-xs leading-relaxed text-violet-100">
      <Info size={14} className="mt-0.5 shrink-0 text-violet-300" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-violet-50">{notice.title}</div>
        <div className="mt-0.5 text-violet-100/80">{notice.text}</div>
      </div>
      <button type="button" className="shrink-0 underline" aria-label={`Dismiss: ${notice.title}`} onClick={() => { void dismiss(notice.id); }}>Dismiss</button>
    </div>
  ));
}

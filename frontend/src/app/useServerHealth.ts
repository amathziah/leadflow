import { useEffect, useState } from 'react';
import { api } from '@/shared/api';
import type { ConfigStatus } from '@/shared/api';

const POLL_MS = 15_000;

/**
 * Polls the backend: whether it answers, and whether the model actually
 * works (not just whether a key is set). `online` is null until the first check.
 */
export function useServerHealth() {
  const [online, setOnline] = useState<boolean | null>(null);
  const [gemini, setGemini] = useState<ConfigStatus['gemini'] | null>(null);

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      const ok = await api.checkHealth();
      if (cancelled) return;
      setOnline(ok);
      try {
        const status = await api.fetchConfigStatus();
        if (!cancelled) setGemini(status.gemini);
      } catch {
        if (!cancelled) setGemini(null);
      }
    };
    void check();
    const timer = setInterval(check, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return { online, gemini };
}

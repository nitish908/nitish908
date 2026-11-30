import { useCallback, useEffect, useState } from "react";
import { api } from "../services/api";

export function useApi<T = any>(path: string | null, params?: Record<string, string | undefined>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState(!!path);
  const key = path + JSON.stringify(params ?? {});
  const load = useCallback(async () => {
    if (!path) return;
    setLoading(true);
    try { setData(await api<T>(path, { params })); setError(""); }
    catch (e: any) { setError(e.message); }
    finally { setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => { void load(); }, [load]);
  return { data, error, loading, reload: load };
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async <R,>(fn: () => Promise<R>): Promise<R | undefined> => {
    setBusy(true); setError("");
    try { return await fn(); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  return { busy, error, run, clear: () => setError("") };
}

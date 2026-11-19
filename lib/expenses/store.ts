"use client";

import { useCallback, useEffect, useState } from "react";
import type { CustomCategory, Txn } from "./types";

const KEY = "gpay-tracker:v1";

function load(): Txn[] {
  try {
    const raw = localStorage.getItem(KEY);
    const data = raw ? JSON.parse(raw) : [];
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

/** Transactions persisted in this browser's localStorage — nothing leaves the device. */
export function useTxns() {
  const [txns, setTxns] = useState<Txn[]>([]);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrate from localStorage after mount
    setTxns(load());
    setReady(true);
  }, []);

  const update = useCallback((fn: (prev: Txn[]) => Txn[]) => {
    setTxns((prev) => {
      const next = fn(prev);
      try {
        localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        /* storage full or blocked — keep in-memory state */
      }
      return next;
    });
  }, []);

  return { txns, ready, update };
}

const OPEN_KEY = "gpay-tracker:opening:v1";

/** "Money I have" per month (salary + whatever you start the month with), keyed by YYYY-MM. */
export function useOpening() {
  const [opening, setOpeningMap] = useState<Record<string, number>>({});

  useEffect(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "{}");
      // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrate from localStorage after mount
      if (raw && typeof raw === "object") setOpeningMap(raw);
    } catch { /* ignore */ }
  }, []);

  const setOpening = useCallback((ym: string, amount: number) => {
    setOpeningMap((prev) => {
      const next = { ...prev, [ym]: amount };
      try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  return { opening, setOpening };
}

const CAT_KEY = "gpay-tracker:cats:v1";

/** Categories you add yourself (name + emoji), saved on this device. */
export function useCategories() {
  const [custom, setCustom] = useState<CustomCategory[]>([]);

  useEffect(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(CAT_KEY) ?? "[]");
      // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrate from localStorage after mount
      if (Array.isArray(raw)) setCustom(raw);
    } catch { /* ignore */ }
  }, []);

  const addCategory = useCallback((c: CustomCategory) => {
    setCustom((prev) => {
      if (prev.some((x) => x.name.toLowerCase() === c.name.toLowerCase())) return prev;
      const next = [...prev, c];
      try { localStorage.setItem(CAT_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  return { custom, addCategory };
}

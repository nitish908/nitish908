"use client";

import { useCallback, useEffect, useState } from "react";
import type { Txn } from "./types";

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

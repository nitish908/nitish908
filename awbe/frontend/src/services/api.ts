// Thin API client. Token lives in sessionStorage (cleared with the tab), never in localStorage or a URL.
const KEY = "awbe.session";

export interface Session { token: string; email: string; role: Role; tenant: string }
export type Role = "viewer" | "analyst" | "approver" | "admin";
const ORDER: Record<Role, number> = { viewer: 1, analyst: 2, approver: 3, admin: 4 };

export const session = {
  get(): Session | null { try { return JSON.parse(sessionStorage.getItem(KEY) ?? "null"); } catch { return null; } },
  set(s: Session | null) { s ? sessionStorage.setItem(KEY, JSON.stringify(s)) : sessionStorage.removeItem(KEY); },
  can(role: Role): boolean { const s = this.get(); return !!s && ORDER[s.role] >= ORDER[role]; },
};

export class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; params?: Record<string, string | undefined> } = {}): Promise<T> {
  const qs = opts.params ? "?" + new URLSearchParams(Object.entries(opts.params).filter(([, v]) => v) as [string, string][]).toString() : "";
  const s = session.get();
  const res = await fetch(`/api/v1${path}${qs}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", ...(s ? { Authorization: `Bearer ${s.token}` } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && s) { session.set(null); window.location.assign("/login"); }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const d = data?.detail;
    throw new ApiError(res.status, typeof d === "string" ? d : Array.isArray(d) ? d.map((e: any) => e.msg).join("; ") : `HTTP ${res.status}`);
  }
  return data as T;
}

export async function login(email: string, password: string, tenant: string) {
  const r = await api<{ access_token: string; role: Role; email: string; tenant: string }>("/auth/login", { body: { email, password, tenant } });
  session.set({ token: r.access_token, email: r.email, role: r.role, tenant: r.tenant });
}

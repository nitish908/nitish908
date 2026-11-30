import { FormEvent, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ErrorBox } from "../components/ui";
import { useAction } from "../hooks/useApi";
import { login } from "../services/api";

export default function Login() {
  const nav = useNavigate();
  const [email, setEmail] = useState(""); const [password, setPassword] = useState(""); const [tenant, setTenant] = useState("default");
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => { e.preventDefault(); const ok = await run(async () => { await login(email, password, tenant); return true; }); if (ok) nav("/"); };
  return (
    <div className="grid min-h-screen place-items-center px-4">
      <form onSubmit={submit} className="card w-full max-w-sm space-y-4 p-6">
        <div><div className="mb-2 grid h-10 w-10 place-items-center rounded-lg bg-accent-600 font-bold text-ink-950">AW</div>
          <h1 className="text-lg font-semibold text-slate-50">AI Workload Behaviour Engineer</h1><p className="text-sm text-slate-400">Sign in to your tenant</p></div>
        <ErrorBox message={error} />
        <label className="block text-sm text-slate-300">Tenant<input className="input mt-1" value={tenant} onChange={(e) => setTenant(e.target.value)} autoComplete="organization" /></label>
        <label className="block text-sm text-slate-300">Email<input className="input mt-1" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required /></label>
        <label className="block text-sm text-slate-300">Password<input className="input mt-1" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></label>
        <button className="btn btn-primary w-full" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </div>
  );
}

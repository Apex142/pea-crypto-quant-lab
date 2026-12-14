"use client";
import { FormEvent, ReactNode, useEffect, useState } from "react";

export default function ApiAccessGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<"loading" | "login" | "setup" | "ready" | "error">("loading");
  const [secret, setSecret] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    fetch("/api/session", { cache: "no-store" }).then(r => { if (!r.ok) throw new Error(); return r.json(); })
      .then(s => setState(s.authenticated ? "ready" : s.configured ? "login" : "setup")).catch(() => setState("error"));
  }, []);
  async function login(event: FormEvent) {
    event.preventDefault(); setMessage("");
    try {
      const response = await fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ secret }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      setSecret(""); setState("ready");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Connexion indisponible."); }
  }
  if (state === "ready") return children;
  return <main className="mx-auto max-w-md space-y-4 p-8 text-slate-100">
    <h1 className="text-xl font-semibold">Accès privé au laboratoire</h1>
    {state === "loading" && <p>Vérification de la session…</p>}
    {state === "setup" && <p>Configure APP_API_SECRET dans les variables du serveur pour activer l’accès privé.</p>}
    {state === "error" && <p>Connexion au serveur indisponible. Recharge la page pour réessayer.</p>}
    {state === "login" && <form onSubmit={login} className="space-y-3">
      <label className="block" htmlFor="access-secret">Secret d’accès</label>
      <input id="access-secret" type="password" autoComplete="current-password" value={secret} onChange={e => setSecret(e.target.value)} className="w-full rounded border border-slate-600 bg-slate-900 p-2" required />
      <button className="rounded bg-emerald-700 px-4 py-2" type="submit">Ouvrir le laboratoire</button>
      {message && <p role="alert">{message}</p>}
    </form>}
  </main>;
}

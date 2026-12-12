"use client";

import React, { useEffect, useRef, useState } from "react";
import { ArrowDown, MessageCircle, Send, Sparkles, X } from "lucide-react";

export interface MascotFeedMessage {
  id: string;
  sender: "nova" | "user";
  text: string;
  time: string;
  tag?: string;
}

function NovaMascotSvg({ thinking }: { thinking?: boolean }) {
  return (
    <svg viewBox="0 0 64 64" className={`h-11 w-11 sm:h-12 sm:w-12 drop-shadow-lg ${thinking ? "animate-bounce" : ""}`}>
      <defs>
        <linearGradient id="novaGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#d946ef" /><stop offset="100%" stopColor="#38bdf8" />
        </linearGradient>
      </defs>
      <polygon points="12,26 18,6 28,20" fill="url(#novaGrad)" /><polygon points="52,26 46,6 36,20" fill="url(#novaGrad)" />
      <polygon points="16,22 19,12 24,19" fill="#fdf4ff" opacity="0.7" /><polygon points="48,22 45,12 40,19" fill="#fdf4ff" opacity="0.7" />
      <rect x="10" y="18" width="44" height="36" rx="16" fill="#0f172a" stroke="url(#novaGrad)" strokeWidth="2.8" />
      <rect x="16" y="27" width="32" height="15" rx="7.5" fill="#1e293b" />
      <circle cx="25" cy="34.5" r={thinking ? "3.2" : "3.6"} fill="#34d399" /><circle cx="39" cy="34.5" r={thinking ? "3.2" : "3.6"} fill="#34d399" />
      <circle cx="26.2" cy="33.2" r="1.2" fill="#ffffff" /><circle cx="40.2" cy="33.2" r="1.2" fill="#ffffff" />
      <path d="M 27 46 Q 32 50 37 46" stroke="#f0abfc" strokeWidth="2.2" fill="none" strokeLinecap="round" />
    </svg>
  );
}

export default function MascotChatOverlay({ latestOneLiner, isThinking, cycleFeed }: {
  latestOneLiner: string;
  isThinking?: boolean;
  cycleFeed: Array<{ id: string; text: string; time: string; tag?: string }>;
}) {
  const [open, setOpen] = useState(false);
  const [bubbleVisible, setBubbleVisible] = useState(true);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [chatHistory, setChatHistory] = useState<MascotFeedMessage[]>([]);
  const [showJumpDown, setShowJumpDown] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedBottomRef = useRef(true);
  const lastMsgKeyRef = useRef("");

  const combinedMessages: MascotFeedMessage[] = [
    ...cycleFeed.map((c) => ({ id: `cyc-${c.id}`, sender: "nova" as const, text: c.text, time: c.time, tag: c.tag })),
    ...chatHistory,
  ];
  const lastMsgKey = `${combinedMessages.length}:${combinedMessages[combinedMessages.length - 1]?.id ?? ""}`;

  const scrollToBottom = (smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    pinnedBottomRef.current = true;
    setShowJumpDown(false);
  };

  useEffect(() => { if (latestOneLiner) setBubbleVisible(true); }, [latestOneLiner]);
  useEffect(() => {
    if (open) { pinnedBottomRef.current = true; requestAnimationFrame(() => scrollToBottom(false)); }
  }, [open]);
  useEffect(() => {
    if (!open || lastMsgKey === lastMsgKeyRef.current) return;
    lastMsgKeyRef.current = lastMsgKey;
    if (pinnedBottomRef.current) requestAnimationFrame(() => scrollToBottom(false));
  }, [open, lastMsgKey]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    pinnedBottomRef.current = near;
    setShowJumpDown(!near);
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending) return;
    const nowTime = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    pinnedBottomRef.current = true;
    setChatHistory((prev) => [...prev, { id: `u-${Date.now()}`, sender: "user", text, time: nowTime }]);
    setInput("");
    setSending(true);
    try {
      const res = await fetch("/api/crypto/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: text }) });
      const data = await res.json();
      setChatHistory((prev) => [...prev, { id: `n-${Date.now()}`, sender: "nova", text: data.reply ?? data.error ?? "Je surveille tes cryptos en direct !", time: new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }), tag: "Nova IA" }]);
    } catch {
      setChatHistory((prev) => [...prev, { id: `err-${Date.now()}`, sender: "nova", text: "Oups, petit souci réseau — je continue de surveiller le marché !", time: nowTime }]);
    } finally { setSending(false); }
  };

  return (
    <div className="fixed bottom-3 right-3 sm:bottom-5 sm:right-5 z-50 flex flex-col items-end gap-2">
      {open && (
        <div className="relative flex h-[72vh] max-h-[540px] w-[calc(100vw-1.5rem)] sm:h-[460px] sm:w-[380px] flex-col overflow-hidden rounded-2xl border border-fuchsia-500/40 bg-slate-950/95 shadow-2xl shadow-fuchsia-900/30 backdrop-blur">
          <div className="flex items-center justify-between border-b border-slate-800 bg-gradient-to-r from-fuchsia-950/80 to-slate-900 px-3.5 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles className="h-4 w-4 shrink-0 text-fuchsia-300" />
              <div className="min-w-0">
                <div className="truncate text-xs font-bold text-white">Nova — Mascotte IA en Direct</div>
                <div className="truncate text-[10px] text-emerald-300">
                  {isThinking ? "En train d'analyser le marché..." : "Connectée • 1 phrase par action"}
                </div>
              </div>
            </div>
            <button onClick={() => setOpen(false)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>

          <div ref={scrollRef} onScroll={handleScroll} className="flex-1 space-y-2.5 overflow-y-auto overscroll-contain p-3 text-xs">
            {combinedMessages.length === 0 && (
              <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 text-slate-300">
                Salut ! Je suis <strong>Nova</strong>. Lance l&apos;Agent Autonome et je te dirai à chaque cycle en 1 phrase ce que j&apos;achète, vends ou protège !
              </div>
            )}
            {combinedMessages.map((m) => (
              <div key={m.id} className={`flex flex-col ${m.sender === "user" ? "items-end" : "items-start"}`}>
                <div className={`max-w-[88%] break-words rounded-2xl px-3 py-2 leading-relaxed ${m.sender === "user" ? "bg-fuchsia-600 text-white" : "border border-slate-800 bg-slate-900 text-slate-200"}`}>
                  {m.tag && <div className="mb-0.5 text-[9px] font-bold uppercase tracking-wider text-fuchsia-300">{m.tag}</div>}
                  {m.text}
                </div>
                <span className="mt-0.5 px-1 text-[9px] text-slate-500">{m.time}</span>
              </div>
            ))}
            {sending && <div className="text-[11px] italic text-fuchsia-300">Nova réfléchit…</div>}
          </div>

          {showJumpDown && (
            <button
              onClick={() => scrollToBottom(true)}
              className="absolute bottom-14 right-3 inline-flex items-center gap-1 rounded-full border border-fuchsia-500/50 bg-slate-900/95 px-2.5 py-1 text-[10px] font-semibold text-fuchsia-200 shadow-lg hover:bg-slate-800"
            >
              <ArrowDown className="h-3 w-3" /> Derniers messages
            </button>
          )}

          <form onSubmit={handleSend} className="flex items-center gap-1.5 border-t border-slate-800 bg-slate-900/80 p-2">
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Demande à Nova (ex: pourquoi tu attends ?)"
              className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-fuchsia-500 focus:outline-none"
            />
            <button type="submit" disabled={sending || !input.trim()} className="shrink-0 rounded-xl bg-fuchsia-600 p-2 text-white hover:bg-fuchsia-500 disabled:opacity-40">
              <Send className="h-3.5 w-3.5" />
            </button>
          </form>
        </div>
      )}

      <div className="flex items-end gap-2">
        {!open && bubbleVisible && (
          <div
            onClick={() => setOpen(true)}
            className="relative max-w-[calc(100vw-5.75rem)] sm:max-w-[330px] cursor-pointer rounded-2xl rounded-br-sm border border-fuchsia-500/40 bg-slate-900/95 px-3 py-2 text-xs text-slate-100 shadow-xl backdrop-blur transition hover:border-fuchsia-400"
          >
            <div className="mb-0.5 flex items-center justify-between gap-2">
              <span className="text-[10px] font-bold text-fuchsia-300">Nova IA</span>
              <button onClick={(e) => { e.stopPropagation(); setBubbleVisible(false); }} className="text-slate-500 hover:text-slate-300" title="Masquer la bulle">
                <X className="h-3 w-3" />
              </button>
            </div>
            <p className="line-clamp-3 leading-snug">{isThinking ? "J'analyse 120+ cryptos Binance, les carnets d'ordres et les actus…" : latestOneLiner}</p>
          </div>
        )}
        <button
          onClick={() => setOpen((o) => !o)}
          className="group relative flex h-14 w-14 sm:h-16 sm:w-16 shrink-0 items-center justify-center rounded-full border-2 border-fuchsia-500/60 bg-slate-900 shadow-xl shadow-fuchsia-600/25 transition hover:scale-105 hover:border-fuchsia-400"
          title="Ouvrir le chat Nova IA"
        >
          <NovaMascotSvg thinking={isThinking} />
          <span className="absolute -right-0.5 -top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-fuchsia-600 text-white shadow">
            <MessageCircle className="h-3 w-3" />
          </span>
        </button>
      </div>
    </div>
  );
}

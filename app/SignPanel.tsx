"use client";
// Sign a finished statement with the wallet that received the payments (signMessage only, no
// transaction, no fee) and make a link for the accountant. The statement goes into the link
// fragment after "#", which browsers never send to the server.
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { useWallet, WalletProvider } from "@solana/wallet-adapter-react";
import bs58 from "bs58";
import { useEffect, useMemo, useState } from "react";
import { canonical, encodeLink, signMessage as buildMessage, statementHash, verifySignature } from "@/lib/statement";
import type { Payslip } from "@/lib/types";

// Wallets that follow the Wallet Standard (Phantom, Solflare, Backpack) are found automatically.
const NO_ADAPTERS: never[] = [];

export default function SignPanel({ payslip }: { payslip: Payslip }) {
  return (
    <WalletProvider wallets={NO_ADAPTERS} autoConnect={false}>
      <Inner payslip={payslip} />
    </WalletProvider>
  );
}

const short = (a: string) => `${a.slice(0, 4)}...${a.slice(-4)}`;

function Inner({ payslip }: { payslip: Payslip }) {
  const { wallets, wallet, select, connect, connected, connecting, publicKey, signMessage, disconnect } = useWallet();
  const c = useMemo(() => canonical(payslip), [payslip]);
  const [want, setWant] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [tooLong, setTooLong] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  // After a wallet is picked, connect to it once.
  useEffect(() => {
    if (!want || !wallet || connected || connecting) return;
    connect()
      .catch((e: Error) => setError(e?.message || "The wallet did not connect."))
      .finally(() => setWant(false));
  }, [want, wallet, connected, connecting, connect]);

  // Check early whether the statement fits in a link (the signature adds 88 characters).
  useEffect(() => {
    let live = true;
    encodeLink({ c, sig: "1".repeat(88) }).then((r) => live && setTooLong(r.fragment ? null : r.bytes));
    return () => {
      live = false;
    };
  }, [c]);

  const installed = wallets.filter((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable);
  const mine = connected && publicKey?.toBase58() === payslip.address;

  async function sign() {
    if (!signMessage || !publicKey) return;
    setBusy(true);
    setError(null);
    try {
      const hash = await statementHash(c);
      const message = buildMessage(c, hash);
      const sig = bs58.encode(await signMessage(new TextEncoder().encode(message)));
      if (!verifySignature(message, sig, payslip.address)) throw new Error("The wallet returned a signature that does not match this statement.");
      const enc = await encodeLink({ c, sig });
      if (!enc.fragment) {
        setTooLong(enc.bytes);
        return;
      }
      setLink(`${window.location.origin}/verify#${enc.fragment}`);
    } catch (e) {
      setError((e as Error)?.message || "Signing was cancelled.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!link) return;
    await navigator.clipboard.writeText(link);
    setCopied(true);
  }

  const btn = "rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50";
  return (
    <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4 text-sm shadow-sm">
      <h2 className="mb-1 font-medium text-slate-900">Sign this statement</h2>
      <p className="mb-3 text-xs text-slate-500">
        The wallet that received the payments signs a short text with the totals and a hash of every row. It is free: no transaction is sent. Your accountant gets a link that rechecks each row.
      </p>
      {tooLong != null ? (
        <p className="text-amber-700">This statement is too long for a link ({Math.round(tooLong / 1024)} KB, the limit is 16 KB). Narrow the period and sign the shorter statement.</p>
      ) : link ? (
        <div className="space-y-2">
          <p className="text-emerald-700">Signed by {short(payslip.address)}. The link holds the statement and the signature; our server does not keep it.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn} onClick={copy}>{copied ? "Copied" : "Copy link for your accountant"}</button>
            <a className="rounded-lg border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50" href={link} target="_blank" rel="noreferrer">Open the check page</a>
          </div>
        </div>
      ) : !connected ? (
        installed.length ? (
          <div className="flex flex-wrap items-center gap-2">
            {installed.map((w) => (
              <button key={w.adapter.name} type="button" className={btn} disabled={connecting} onClick={() => { setError(null); select(w.adapter.name); setWant(true); }}>
                Connect {w.adapter.name}
              </button>
            ))}
          </div>
        ) : (
          <p className="text-slate-600">No Solana wallet found in this browser. Install Phantom, Solflare or Backpack to sign.</p>
        )
      ) : !mine ? (
        <div className="space-y-2">
          <p className="text-amber-700">
            The connected wallet is {short(publicKey!.toBase58())}, but this statement is for {short(payslip.address)}. Only the wallet that received the payments can sign it. Switch the account in your wallet and connect again.
          </p>
          <button type="button" className="rounded-lg border border-slate-300 px-4 py-2 hover:bg-slate-50" onClick={() => disconnect()}>Disconnect</button>
        </div>
      ) : !signMessage ? (
        <p className="text-amber-700">This wallet cannot sign messages. Try Phantom, Solflare or Backpack.</p>
      ) : (
        <button type="button" className={btn} disabled={busy} onClick={sign}>{busy ? "Waiting for the wallet..." : "Sign with your wallet (free, no transaction)"}</button>
      )}
      {error && <p className="mt-2 text-red-700">{error}</p>}
    </section>
  );
}

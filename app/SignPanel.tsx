"use client";
// Sign a finished statement with the wallet that received the payments (solana:signMessage only,
// no transaction, no fee) and make a link for the accountant. Wallets are found through the
// Wallet Standard (Phantom, Solflare, Backpack). The statement goes into the link fragment after
// "#", which browsers never send to the server.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import bs58 from "bs58";
import { useEffect, useMemo, useState } from "react";
import { canonical, encodeLink, signMessage as buildMessage, statementHash, verifySignature } from "@/lib/statement";
import type { Payslip } from "@/lib/types";

type ConnectFeature = { connect: () => Promise<{ accounts: readonly WalletAccount[] }> };
type DisconnectFeature = { disconnect: () => Promise<void> };
type SignMessageFeature = { signMessage: (...inputs: { account: WalletAccount; message: Uint8Array }[]) => Promise<{ signature: Uint8Array }[]> };

const canSign = (w: Wallet) => w.chains.some((c) => c.startsWith("solana:")) && "standard:connect" in w.features && "solana:signMessage" in w.features;

// Wallets register themselves when their extension loads, sometimes after this page.
function useSolanaWallets(): Wallet[] {
  const [list, setList] = useState<Wallet[]>([]);
  useEffect(() => {
    const api = getWallets();
    const update = () => setList(api.get().filter(canSign));
    update();
    const off1 = api.on("register", update);
    const off2 = api.on("unregister", update);
    return () => {
      off1();
      off2();
    };
  }, []);
  return list;
}

const short = (a: string) => `${a.slice(0, 4)}...${a.slice(-4)}`;

const FRESH_S = 3 * 3600;

export default function SignPanel({ payslip }: { payslip: Payslip }) {
  const wallets = useSolanaWallets();
  const c = useMemo(() => canonical(payslip), [payslip]);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [accounts, setAccounts] = useState<readonly WalletAccount[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [tooLong, setTooLong] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  // Check early whether the statement fits in a link (the signature adds 88 characters).
  useEffect(() => {
    let live = true;
    encodeLink({ c, sig: "1".repeat(88) }).then((r) => live && setTooLong(r.fragment ? null : r.bytes));
    return () => {
      live = false;
    };
  }, [c]);

  const account = accounts.find((a) => a.address === payslip.address) ?? null;

  async function connect(w: Wallet) {
    setError(null);
    setBusy(true);
    try {
      const { accounts } = await (w.features["standard:connect"] as ConnectFeature).connect();
      setWallet(w);
      setAccounts(accounts);
    } catch (e) {
      setError((e as Error)?.message || "The wallet did not connect.");
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    const f = wallet?.features["standard:disconnect"] as DisconnectFeature | undefined;
    await f?.disconnect().catch(() => {});
    setWallet(null);
    setAccounts([]);
  }

  async function sign() {
    if (!wallet || !account) return;
    setBusy(true);
    setError(null);
    try {
      const hash = await statementHash(c);
      const message = buildMessage(c, hash);
      const [out] = await (wallet.features["solana:signMessage"] as SignMessageFeature).signMessage({ account, message: new TextEncoder().encode(message) });
      const sig = bs58.encode(out.signature);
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

  // A period that ends today, or prices from the few hours before the statement was built, can still change.
  const fresh = payslip.scan.asOf != null || payslip.rows.some((r) => Date.parse(payslip.generatedAt) / 1000 - (r.price.pointTs ?? r.time) < FRESH_S);
  const btn = "rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50";
  return (
    <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4 text-sm shadow-sm">
      <h2 className="mb-1 font-medium text-slate-900">Sign this statement</h2>
      <p className="mb-3 text-xs text-slate-500">
        The wallet that received the payments signs a short text with the totals and a hash of every row. It is free: no transaction is sent. Your accountant gets a link that rechecks each row.
      </p>
      {fresh && !link && (
        <p className="mb-3 rounded bg-amber-50 px-3 py-2 text-xs text-amber-800">
          {payslip.scan.asOf != null ? "This period ends today. Payments that arrive later will be missing from what you sign, and" : "Some payments here are only a few hours old, and"} CoinGecko can still revise prices of the last few hours and today&apos;s exchange rate. Your accountant&apos;s check may then show a row or the coverage in red. For a statement that stays green, sign it once the period is over and its last payment is at least 3 hours old.
        </p>
      )}
      {payslip.scan.rowLimitHit ? (
        <p className="text-amber-700">Some payments here are not priced because of the per-statement limit, so the totals are too low. Narrow the period and sign the shorter statement.</p>
      ) : tooLong != null ? (
        <p className="text-amber-700">This statement is too long for a link ({Math.round(tooLong / 1024)} KB, the limit is 16 KB). Narrow the period and sign the shorter statement.</p>
      ) : link ? (
        <div className="space-y-2">
          <p className="text-emerald-700">Signed by {short(payslip.address)}. The link holds the statement and the signature; our server does not keep it.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn} onClick={copy}>{copied ? "Copied" : "Copy link for your accountant"}</button>
            <a className="rounded-lg border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50" href={link} target="_blank" rel="noreferrer">Open the check page</a>
          </div>
        </div>
      ) : !wallet ? (
        wallets.length ? (
          <div className="flex flex-wrap items-center gap-2">
            {wallets.map((w) => (
              <button key={w.name} type="button" className={btn} disabled={busy} onClick={() => connect(w)}>
                Connect {w.name}
              </button>
            ))}
          </div>
        ) : (
          <p className="text-slate-600">No Solana wallet found in this browser. Install Phantom, Solflare or Backpack to sign.</p>
        )
      ) : !account ? (
        <div className="space-y-2">
          <p className="text-amber-700">
            The connected wallet {accounts[0] ? `is ${short(accounts[0].address)}, but this statement is for ${short(payslip.address)}` : "shared no account"}. Only the wallet that received the payments can sign it. Switch the account in your wallet and connect again.
          </p>
          <button type="button" className="rounded-lg border border-slate-300 px-4 py-2 hover:bg-slate-50" onClick={disconnect}>Disconnect</button>
        </div>
      ) : (
        <button type="button" className={btn} disabled={busy} onClick={sign}>{busy ? "Waiting for the wallet..." : "Sign with your wallet (free, no transaction)"}</button>
      )}
      {error && <p className="mt-2 text-red-700">{error}</p>}
    </section>
  );
}

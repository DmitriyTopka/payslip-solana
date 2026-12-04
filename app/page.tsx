import { Suspense } from "react";
import Statement from "./Statement";

export default function Home() {
  return (
    <Suspense fallback={<main className="mx-auto max-w-5xl px-5 py-10 text-sm text-slate-400">Loading...</main>}>
      <Statement demoWallet={process.env.DEMO_WALLET || null} />
    </Suspense>
  );
}

// /example opens the check page of a statement the demo wallet signed beforehand, so a judge or an
// accountant sees /verify in one click without a wallet. The link lives in DEMO_VERIFY_LINK
// (the "/verify#..." part); the page still rechecks every row against Solana and CoinGecko.
import { connection } from "next/server";

export async function GET() {
  await connection(); // read the variable at request time, not at build time
  const link = process.env.DEMO_VERIFY_LINK;
  if (!link || !link.startsWith("/verify#")) return new Response("No example is set up on this server.", { status: 404 });
  // ?example=1 lets the page say it is an example and offer the way back to the start page.
  return new Response(null, { status: 307, headers: { Location: link.replace("/verify#", "/verify?example=1#") } });
}

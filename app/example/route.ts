// /example opens the check page of a statement the demo wallet signed beforehand, so a judge or an
// accountant sees /verify in one click without a wallet. The link lives in DEMO_VERIFY_LINK
// (the "/verify#..." part); the page still rechecks every row against Solana and CoinGecko.
export const dynamic = "force-dynamic";

export function GET(req: Request) {
  const link = process.env.DEMO_VERIFY_LINK;
  if (!link || !link.startsWith("/verify#")) return new Response("No example is set up on this server.", { status: 404 });
  return new Response(null, { status: 307, headers: { Location: new URL(link, req.url).toString() } });
}

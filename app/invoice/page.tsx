import type { Metadata } from "next";
import Invoice from "./Invoice";

export const metadata: Metadata = { title: "Payslip invoice: a Solana Pay link for USDC" };

export default function InvoicePage() {
  return <Invoice />;
}

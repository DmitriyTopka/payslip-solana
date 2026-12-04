import type { Metadata } from "next";
import Verify from "./Verify";

export const metadata: Metadata = { title: "Payslip check: a signed statement, rechecked" };

export default function VerifyPage() {
  return <Verify />;
}

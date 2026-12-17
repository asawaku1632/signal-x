"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { purchaseHref, type Reason } from "@/app/lib/paperTradeJournal";
type Props = { code: string; fallback: Reason; className: string; "aria-label": string; children: ReactNode };
function ContextLink({code, fallback, ...props}: Props) {
  const params = useSearchParams();
  return <Link href={purchaseHref(code, params, fallback)} {...props}/>;
}
export default function PaperPurchaseLink(props: Props) {
  return <Suspense fallback={<span className={props.className}>読み込み中…</span>}><ContextLink {...props}/></Suspense>;
}

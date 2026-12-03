import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ReactQueryProvider } from "@/components/react-query-provider";

export const metadata: Metadata = { title: "Inference token volume" };

export default function TokensLayout({ children }: { children: ReactNode }) {
  return <ReactQueryProvider>{children}</ReactQueryProvider>;
}

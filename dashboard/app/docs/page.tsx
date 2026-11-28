import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocArticle } from "@/components/docs/DocArticle";
import { renderDoc } from "@/lib/docs";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Documentation — BaseForge Docs" };

export default function DocsIndexPage() {
  const doc = renderDoc([]);
  if (!doc) notFound();

  return <DocArticle doc={doc} />;
}

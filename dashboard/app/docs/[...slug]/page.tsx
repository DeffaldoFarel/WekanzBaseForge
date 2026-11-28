import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocArticle } from "@/components/docs/DocArticle";
import { renderDoc } from "@/lib/docs";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ slug: string[] }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { slug } = await params;
  const doc = renderDoc(slug);
  return { title: doc ? `${doc.title} — BaseForge Docs` : "Not Found — BaseForge Docs" };
}

export default async function DocsPage({ params }: Params) {
  const { slug } = await params;
  const doc = renderDoc(slug);
  if (!doc) notFound();

  return <DocArticle doc={doc} />;
}

import type { RenderedDoc } from "@/lib/docs";

/** Isi dokumen + daftar "On this page" (hanya di layar xl ke atas). */
export function DocArticle({ doc }: { doc: RenderedDoc }) {
  const toc = doc.toc;

  return (
    <div className="flex gap-10 items-start">
      <article
        className="prose prose-invert max-w-none flex-1 min-w-0
          prose-headings:tracking-tight prose-headings:scroll-mt-24
          prose-a:text-foreground prose-a:underline prose-a:decoration-foreground/30 hover:prose-a:decoration-foreground
          prose-code:text-foreground prose-code:before:content-none prose-code:after:content-none
          prose-pre:bg-secondary prose-pre:border prose-pre:border-border prose-pre:rounded-lg
          prose-th:text-foreground prose-td:text-muted-foreground
          prose-strong:text-foreground
          prose-blockquote:border-foreground/30 prose-blockquote:font-normal prose-blockquote:not-italic
          [&_.doc-table]:overflow-x-auto [&_.doc-table>table]:my-0 [&_.doc-table]:my-6"
        dangerouslySetInnerHTML={{ __html: doc.html }}
      />

      {toc.length > 1 && (
        <nav
          aria-label="On this page"
          className="hidden xl:block w-[200px] shrink-0 sticky top-[77px] max-h-[calc(100vh-100px)] overflow-y-auto"
        >
          <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-2">
            On this page
          </div>
          <ul className="space-y-1 border-l border-border">
            {toc.map((entry) => (
              <li key={entry.id}>
                <a
                  href={`#${entry.id}`}
                  className={
                    "block -ml-px border-l border-transparent py-0.5 text-[12px] leading-snug text-muted-foreground " +
                    "hover:text-foreground hover:border-foreground/40 transition-colors " +
                    (entry.depth === 3 ? "pl-6" : "pl-3")
                  }
                >
                  {entry.text}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}

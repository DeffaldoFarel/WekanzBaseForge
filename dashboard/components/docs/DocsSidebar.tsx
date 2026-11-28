"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BookOpen, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import type { DocsGroup } from "@/lib/docs";

const COLLAPSED_COUNT = 3;

function hrefFor(slug: string) {
  return slug ? `/docs/${slug}` : "/docs";
}

function DocsNav({ groups, pathname }: { groups: DocsGroup[]; pathname: string | null }) {
  return (
    <nav className="space-y-5">
      {groups.map((group) => {
        const groupActive =
          !!group.indexSlug &&
          (pathname === hrefFor(group.indexSlug) || group.items.some((i) => pathname === hrefFor(i.slug)));
        const collapsed = !!group.indexSlug && !groupActive && group.items.length > COLLAPSED_COUNT;
        const items = collapsed ? group.items.slice(0, COLLAPSED_COUNT) : group.items;
        return (
          <div key={group.label}>
            <div className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider mb-1.5 px-2">
              {group.indexSlug ? (
                <Link href={hrefFor(group.indexSlug)} className="hover:text-foreground transition-colors">
                  {group.label}
                </Link>
              ) : (
                group.label
              )}
            </div>
            <div className="space-y-0.5">
              {items.map((item) => {
                const href = hrefFor(item.slug);
                const active = pathname === href;
                return (
                  <Link
                    key={item.slug || "root"}
                    href={href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "block px-2.5 py-1.5 rounded-md text-[13px] transition-colors truncate",
                      active
                        ? "bg-accent text-foreground font-medium"
                        : "text-muted-foreground hover:text-foreground hover:bg-accent/60"
                    )}
                    title={item.title}
                  >
                    {item.title}
                  </Link>
                );
              })}
              {collapsed && group.indexSlug && (
                <Link
                  href={hrefFor(group.indexSlug)}
                  className="block px-2.5 py-1.5 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-accent/60"
                >
                  View all {group.items.length} entries
                </Link>
              )}
            </div>
          </div>
        );
      })}
    </nav>
  );
}

export function DocsSidebar({ groups }: { groups: DocsGroup[] }) {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);

  // Tutup menu mobile setelah berpindah halaman
  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  const current = groups.flatMap((g) => g.items).find((i) => pathname === hrefFor(i.slug));

  return (
    <>
      {/* Mobile / tablet: menu lipat di atas konten */}
      <div className="lg:hidden w-full mb-6">
        <button
          type="button"
          onClick={() => setMobileOpen((o) => !o)}
          aria-expanded={mobileOpen}
          aria-controls="docs-mobile-nav"
          className="w-full flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-left hover:bg-accent/60 transition-colors"
        >
          <BookOpen className="w-4 h-4 text-muted-foreground shrink-0" />
          <span className="flex-1 truncate">{current?.title ?? "Documentation"}</span>
          <ChevronDown
            className={cn("w-4 h-4 text-muted-foreground transition-transform", mobileOpen && "rotate-180")}
          />
        </button>
        {mobileOpen && (
          <div
            id="docs-mobile-nav"
            className="mt-2 rounded-md border border-border p-3 max-h-[60vh] overflow-y-auto"
          >
            <DocsNav groups={groups} pathname={pathname} />
          </div>
        )}
      </div>

      {/* Desktop: sidebar tetap */}
      <aside className="w-[260px] shrink-0 hidden lg:block sticky top-[77px] max-h-[calc(100vh-100px)] overflow-y-auto pr-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground mb-4">
          <BookOpen className="w-4 h-4 text-muted-foreground" />
          <span>Documentation</span>
        </div>
        <DocsNav groups={groups} pathname={pathname} />
      </aside>
    </>
  );
}

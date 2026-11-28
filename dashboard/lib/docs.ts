// ============================================================================
// DOCS VIEWER (server-only) — membaca file .md asli dari repo & me-render HTML
//
// Sumber: ../docs/*.md (panduan), ../docs/learnings/*.md (jurnal),
//         ../packages/client/README.md (SDK), ../COMPARISON.md.
// Aman dari path traversal: segmen slug divalidasi [A-Za-z0-9_-] + tanpa '..'.
// Link relatif antar-dokumen (mis. "./api-rules.md#contoh") di-resolve terhadap
// lokasi file sumbernya, lalu dipetakan ke route /docs/…
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import { Marked } from "marked";
import sanitizeHtml from "sanitize-html";

const REPO_ROOT = path.join(process.cwd(), "..");
const DOCS_DIR = path.join(REPO_ROOT, "docs");

export interface DocsEntry {
  slug: string; // mis. 'getting-started' | 'learnings/M10-oauth2'
  title: string;
}

export interface DocsGroup {
  label: string;
  items: DocsEntry[];
  /** Halaman indeks grup; sidebar menautkannya saat daftar diringkas. */
  indexSlug?: string;
}

export interface TocEntry {
  id: string;
  text: string;
  depth: 2 | 3;
}

export interface RenderedDoc {
  title: string;
  html: string;
  toc: TocEntry[];
}

/** Judul = heading H1 pertama file (tanpa markup inline); fallback ke nama file. */
function firstTitle(filePath: string, fallback: string): string {
  try {
    const md = fs.readFileSync(filePath, "utf-8");
    const m = md.match(/^#\s+(.+)$/m);
    if (m) return m[1].replace(/[*`]/g, "").trim();
  } catch {}
  return fallback;
}

const MAIN_GUIDES: Array<{ file: string; title: string }> = [
  { file: "README.md", title: "Overview" },
  { file: "getting-started.md", title: "Getting Started" },
  { file: "api-reference.md", title: "REST API Reference" },
  { file: "api-rules.md", title: "API Rules & Security" },
  { file: "realtime.md", title: "Realtime (SSE)" },
  { file: "functions.md", title: "Serverless Functions" },
  { file: "storage.md", title: "Storage & Files" },
  { file: "admin-api.md", title: "Admin API" },
  { file: "backup-restore.md", title: "Backup & Restore" },
  { file: "deployment.md", title: "Production Deployment" },
];

const SPECIAL_DOCS: DocsEntry[] = [
  { slug: "sdk", title: "Client SDK (@wekanz/baseforge)" },
  { slug: "comparison", title: "Comparison: PocketBase, Supabase, Appwrite" },
];

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Urutan jurnal: milestone (M..), pendalaman database (B/D..), lalu operasional. */
function journalRank(file: string): number {
  if (/^m\d/i.test(file)) return 0;
  if (/^[BD]\d*-/.test(file)) return 1;
  return 2;
}

function naturalSort(a: string, b: string): number {
  return journalRank(a) - journalRank(b) || collator.compare(a, b);
}

/** Daftar dokumen untuk sidebar navigasi (dibaca dari disk setiap request). */
export function listDocs(): DocsGroup[] {
  const guides: DocsEntry[] = MAIN_GUIDES.map((g) => ({
    slug: g.file === "README.md" ? "" : g.file.replace(/\.md$/, ""),
    title: g.title,
  }));

  const learnings: DocsEntry[] = [];
  const learningsDir = path.join(DOCS_DIR, "learnings");
  if (fs.existsSync(learningsDir)) {
    const files = fs
      .readdirSync(learningsDir)
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .sort(naturalSort);
    for (const f of files) {
      const name = f.replace(/\.md$/, "");
      learnings.push({
        slug: `learnings/${name}`,
        title: firstTitle(path.join(learningsDir, f), name),
      });
    }
  }

  return [
    { label: "Guides", items: [...guides, ...SPECIAL_DOCS] },
    { label: "Architecture Journal", items: learnings, indexSlug: "learnings/README" },
  ];
}

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Resolve slug (segmen URL) → path file .md absolut. null bila tidak valid/ada. */
export function resolveDocPath(slug: string[]): string | null {
  if (slug.length === 0) return path.join(DOCS_DIR, "README.md");
  if (slug.length === 1 && slug[0] === "sdk") {
    return path.join(REPO_ROOT, "packages", "client", "README.md");
  }
  if (slug.length === 1 && slug[0] === "comparison") {
    return path.join(REPO_ROOT, "COMPARISON.md");
  }
  // Path traversal guard: setiap segmen harus alfanumerik-terselamat
  if (slug.some((s) => !SEGMENT_RE.test(s))) return null;
  const filePath = path.join(DOCS_DIR, ...slug) + ".md";
  if (!filePath.startsWith(DOCS_DIR)) return null;
  if (!fs.existsSync(filePath)) return null;
  return filePath;
}

/** Path file .md relatif-repo (POSIX) → route /docs/…; null bila bukan dokumen. */
function repoPathToRoute(repoPath: string): string | null {
  if (repoPath === "packages/client/README.md") return "/docs/sdk";
  if (repoPath === "COMPARISON.md") return "/docs/comparison";
  if (repoPath === "docs/README.md") return "/docs";
  const m = repoPath.match(/^docs\/((?:learnings\/)?[A-Za-z0-9][A-Za-z0-9_-]*)\.md$/);
  return m ? `/docs/${m[1]}` : null;
}

const EXTERNAL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * Href markdown → href halaman. Link relatif ke file .md di-resolve terhadap
 * direktori file sumber (sourceDir, relatif-repo) lalu dipetakan ke /docs/*.
 * Href lain dikembalikan apa adanya.
 */
function resolveDocHref(href: string, sourceDir: string): string {
  if (!href || href.startsWith("#") || href.startsWith("/") || EXTERNAL_RE.test(href)) {
    return href;
  }
  const hashAt = href.indexOf("#");
  const target = hashAt === -1 ? href : href.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : href.slice(hashAt);
  if (!target.endsWith(".md")) return href;
  const repoPath = path.posix.normalize(path.posix.join(sourceDir, target));
  const route = repoPathToRoute(repoPath);
  return route ? route + hash : href;
}

/** Slug heading: huruf kecil, tanpa tag/entitas, hanya [a-z0-9 -], spasi → '-'. */
function slugify(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&[a-z]+;|&#\d+;/gi, "")
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .trim()
    .replace(/ /g, "-");
}

function htmlToText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Baca + render satu dokumen. null bila tidak ditemukan. */
export function renderDoc(slug: string[]): RenderedDoc | null {
  const filePath = resolveDocPath(slug);
  if (!filePath) return null;

  const md = fs.readFileSync(filePath, "utf-8");
  const title = firstTitle(filePath, "Documentation");
  const sourceDir = path.relative(REPO_ROOT, path.dirname(filePath)).split(path.sep).join("/") || ".";

  // Instance per render: penghitung id heading (untuk duplikat) harus segar.
  const toc: TocEntry[] = [];
  const used = new Map<string, number>();
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const base = slugify(inner) || "section";
        const n = used.get(base) ?? 0;
        used.set(base, n + 1);
        const id = n === 0 ? base : `${base}-${n}`;
        if (depth === 2 || depth === 3) toc.push({ id, text: htmlToText(inner), depth });
        return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
      },
    },
  });

  // AUD-7a-D1: output marked dipakai di dangerouslySetInnerHTML, jadi WAJIB
  // disanitasi dengan allowlist: konten sah (heading/tabel/kode/link/gambar)
  // utuh, script/event-handler/scheme berbahaya dibuang. Href di-resolve di
  // transformTags; filter scheme sanitize-html tetap berlaku sesudahnya.
  const html = sanitizeHtml(marked.parse(md, { async: false }) as string, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat([
      "img", "h1", "h2", "h3", "h4", "h5", "h6", "details", "summary", "del", "ins", "mark", "kbd", "figure", "figcaption",
    ]),
    allowedAttributes: {
      "*": ["class", "id"],
      a: ["href", "name", "target", "rel", "title"],
      img: ["src", "srcset", "alt", "title", "width", "height", "loading"],
      code: ["class"],
      th: ["align"],
      td: ["align"],
    },
    // scheme berbahaya dibuang; URL relatif & http/https/mailto lolos
    allowedSchemes: ["http", "https", "mailto"],
    transformTags: {
      a: (tagName, attribs) => {
        if (attribs.href === undefined) return { tagName, attribs };
        const href = resolveDocHref(attribs.href, sourceDir);
        const external = /^https?:\/\//i.test(href);
        return {
          tagName,
          attribs: external
            ? // link eksternal dibuka di tab baru, tanpa akses window.opener
              { ...attribs, href, target: "_blank", rel: "noopener noreferrer" }
            : { ...attribs, href },
        };
      },
    },
  });

  // Tabel lebar di-scroll horizontal (layar kecil), bukan meluber ke luar halaman.
  const wrapped = html.replace(/<table>/g, '<div class="doc-table"><table>').replace(/<\/table>/g, "</table></div>");

  return { title, html: wrapped, toc };
}

"use client";

import { Suspense, memo, useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  listProjectsPage,
  createProject,
  getToken,
  getProjectsStatsBatch,
  type Project,
  type ProjectStatsSummary,
  type ProjectSort,
} from "@/lib/api";
import { Navbar } from "@/components/Navbar";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToasts, ToastHost } from "@/components/ui/toast";
import { errorMessage, LoadError } from "@/components/ui/load-error";
import {
  FolderKanban,
  Plus,
  Database,
  HardDrive,
  Code2,
  KeyRound,
  Calendar,
  Sparkles,
  ArrowRight,
  Loader2,
  Search,
  ArrowUpDown,
  Activity,
  ChevronLeft,
  ChevronRight,
  X,
} from "lucide-react";

interface ResourceIndicator {
  key: string;
  label: string;
  icon: typeof Database;
  getCount: (project: Project) => number;
  formatBadge: (count: number) => string;
}

const RESOURCE_INDICATORS: ResourceIndicator[] = [
  {
    key: "database",
    label: "Database",
    icon: Database,
    getCount: (p) => p.resources?.collections ?? 0,
    formatBadge: (count) => (count === 1 ? "1 collection" : `${count} collections`),
  },
  {
    key: "auth",
    label: "Auth",
    icon: KeyRound,
    getCount: (p) => p.resources?.authUsers ?? 0,
    formatBadge: (count) => (count === 1 ? "1 user" : `${count} users`),
  },
  {
    key: "storage",
    label: "Storage",
    icon: HardDrive,
    getCount: (p) => p.resources?.storageFiles ?? 0,
    formatBadge: (count) => (count === 1 ? "1 file" : `${count} files`),
  },
  {
    key: "functions",
    label: "Functions",
    icon: Code2,
    getCount: (p) => p.resources?.functions ?? 0,
    formatBadge: (count) => (count === 1 ? "1 function" : `${count} functions`),
  },
];

// Nama project bebas (server hanya menolak kosong) — tapi klien tetap
// memberi batas masuk akal agar nama rapi & aman dipakai di URL/label.
const MAX_PROJECT_NAME = 64;

// Ukuran halaman. Angka ini menentukan JUMLAH NODE DOM sekaligus jumlah id
// yang dikirim ke endpoint stats batch — 24 habis dibagi grid 1/2/3 kolom
// sehingga baris terakhir tidak pernah timpang.
const PER_PAGE = 24;

const SORT_OPTIONS: { value: ProjectSort; label: string }[] = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "name", label: "Name (A-Z)" },
];
const DEFAULT_SORT: ProjectSort = "newest";

function parseSort(value: string | null): ProjectSort {
  return SORT_OPTIONS.some((o) => o.value === value) ? (value as ProjectSort) : DEFAULT_SORT;
}

function parsePage(value: string | null): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

// ─── Tanggal relatif ─────────────────────────────────────────────────────────
// "3 days ago" lebih cepat dibaca daripada tanggal absolut; tanggal lengkap
// tetap tersedia di tooltip.
const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];
const relativeFormatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

function formatRelative(iso: string): string {
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  if (!Number.isFinite(seconds)) return "";
  for (const [unit, size] of RELATIVE_UNITS) {
    if (Math.abs(seconds) >= size) return relativeFormatter.format(Math.round(seconds / size), unit);
  }
  return "just now";
}

function formatFullDate(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

// ─── Kartu project ───────────────────────────────────────────────────────────
// Murni presentasional: stats DITERIMA dari parent, tidak di-fetch sendiri.
// Versi lama memanggil satu endpoint /stats per kartu — 400 kartu = 400
// request HTTP yang diantre browser 6-per-host, jadi kartu terakhir baru
// terisi belasan detik kemudian.
function ProjectCard({
  project,
  stats,
  statsPending,
  statsError,
}: {
  project: Project;
  stats: ProjectStatsSummary | null;
  statsPending: boolean;
  statsError?: string;
}) {
  const active = RESOURCE_INDICATORS.map((item) => ({ ...item, count: item.getCount(project) })).filter(
    (item) => item.count > 0,
  );

  return (
    <Link
      href={`/projects/${project.id}`}
      className="group min-w-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <Card className="p-5 hover:border-foreground/20 transition-colors flex flex-col justify-between h-full">
        <div>
          <div className="flex justify-between items-start gap-3 mb-4">
            <div className="w-10 h-10 shrink-0 rounded-md bg-secondary flex items-center justify-center border border-border">
              <FolderKanban className="w-5 h-5 text-muted-foreground group-hover:text-foreground transition-colors" />
            </div>
            <ArrowRight
              aria-hidden="true"
              className="w-4 h-4 shrink-0 opacity-0 group-hover:opacity-100 -translate-x-1 group-hover:translate-x-0 transition-all text-muted-foreground"
            />
          </div>

          {/* min-w-0 + truncate: nama sampai 64 karakter tidak boleh
              melebarkan kartu. Nama lengkap tetap ada di tooltip. */}
          <h3 className="text-base font-semibold text-foreground truncate min-w-0" title={project.name}>
            {project.name}
          </h3>
          {/* ID sekunder dibanding nama: teks mono kecil, bukan chip yang
              bersaing perhatian di pojok kartu. */}
          <p className="font-mono text-[11px] text-muted-foreground/80 truncate mb-3" title={project.id}>
            {project.id}
          </p>

          <div className="flex items-center gap-1.5 text-xs text-muted-foreground mb-4">
            <Calendar aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span>
              Created <time dateTime={project.created} title={formatFullDate(project.created)}>{formatRelative(project.created)}</time>
            </span>
          </div>

          {/* Statistik ringkas: requests hari ini + total 14 hari terakhir */}
          <div className="flex items-center gap-3 text-xs text-muted-foreground mb-4 min-h-[20px]">
            {stats ? (
              <>
                <span className="flex items-center gap-1.5" title="Requests today (all services)">
                  <Activity aria-hidden="true" className="w-3.5 h-3.5 text-brand" />
                  <span className="font-mono text-foreground font-medium">{stats.today.requests.toLocaleString()}</span>
                  <span>today</span>
                </span>
                <span aria-hidden="true" className="text-border">·</span>
                <span className="flex items-center gap-1.5" title="Total requests recorded over the monitoring window (14 days)">
                  <span className="font-mono text-foreground font-medium">{stats.totals.requests.toLocaleString()}</span>
                  <span>total requests</span>
                </span>
              </>
            ) : statsPending ? (
              <span className="flex items-center gap-2 text-muted-foreground/70">
                <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                <span className="text-[11px]">Loading stats…</span>
              </span>
            ) : (
              /* Sebab kegagalan tampil SEKALI di banner atas grid — bukan
                 diulang merah di 24 kartu. Kartu cukup penanda tenang. */
              <span className="text-[11px] text-muted-foreground/70" title={statsError || undefined}>
                Stats unavailable
              </span>
            )}
          </div>
        </div>

        {/* Resource indicators — hanya muncul jika data benar-benar ada.
            Badge statis (tanpa efek hover): yang bisa diklik adalah kartunya. */}
        <div className="flex flex-wrap gap-1.5 pt-3 border-t border-border items-center">
          {active.length === 0 ? (
            <span className="text-[11px] text-muted-foreground italic flex items-center gap-1.5 py-0.5">
              <Sparkles aria-hidden="true" className="w-3 h-3 text-muted-foreground/60" />
              <span>Empty project · Ready to build</span>
            </span>
          ) : (
            active.map((item) => {
              const Icon = item.icon;
              return (
                <Badge
                  key={item.key}
                  variant="secondary"
                  className="text-[11px] inline-flex items-center gap-1.5 font-medium py-1 px-2.5 bg-secondary/80 border border-border text-foreground hover:bg-secondary/80"
                  title={`${item.label}: ${item.formatBadge(item.count)}`}
                >
                  <Icon aria-hidden="true" className="w-3 h-3 text-muted-foreground shrink-0" />
                  <span className="leading-none">{item.label}</span>
                  <span className="inline-flex items-center justify-center h-4 min-w-4 px-1 rounded-full bg-background/80 border border-border/80 text-[10px] font-mono font-medium leading-none text-muted-foreground">
                    {item.count}
                  </span>
                </Badge>
              );
            })
          )}
        </div>
      </Card>
    </Link>
  );
}

// memo: mengetik di search tidak boleh me-render ulang kartu yang props-nya
// tidak berubah.
const MemoProjectCard = memo(ProjectCard);

// ─── Dialog create ───────────────────────────────────────────────────────────
// Isi form dirender DI DALAM DialogContent: Radix meng-unmount konten saat
// dialog ditutup, jadi state ketikan `name` otomatis bersih setiap dibuka.
function CreateProjectForm({
  onCreate,
  onEdit,
  onCancel,
  creating,
  error,
}: {
  /** Resolve `true` hanya jika project benar-benar dibuat. */
  onCreate: (name: string) => Promise<boolean>;
  /** Dipanggil saat user mengubah nama — untuk menghapus error lama. */
  onEdit: () => void;
  onCancel: () => void;
  creating: boolean;
  error: string;
}) {
  const [name, setName] = useState("");
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        // Nama TIDAK dikosongkan saat gagal: user cukup membetulkannya.
        await onCreate(name);
      }}
      className="grid gap-4"
    >
      <div className="grid gap-2">
        <Label htmlFor="create-project-name">Project name</Label>
        <Input
          id="create-project-name"
          autoFocus
          className="h-10"
          placeholder="e.g. ecommerce-api"
          value={name}
          maxLength={MAX_PROJECT_NAME}
          onChange={(e) => {
            setName(e.target.value);
            if (error) onEdit();
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "create-project-error" : "create-project-hint"}
        />
        {error ? (
          <p id="create-project-error" role="alert" className="text-destructive text-xs font-medium">
            {error}
          </p>
        ) : (
          <p id="create-project-hint" className="text-xs text-muted-foreground">
            Up to {MAX_PROJECT_NAME} characters. You can rename it later.
          </p>
        )}
      </div>
      <DialogFooter className="gap-2 sm:gap-0">
        <Button type="button" variant="outline" onClick={onCancel} disabled={creating}>
          Cancel
        </Button>
        <Button type="submit" disabled={creating || !name.trim()}>
          {creating ? (
            <>
              <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
              <span>Creating…</span>
            </>
          ) : (
            <span>Create project</span>
          )}
        </Button>
      </DialogFooter>
    </form>
  );
}

// ─── Skeleton ────────────────────────────────────────────────────────────────
// Meniru layout asli (header + toolbar + kartu) supaya konten tidak
// "melompat" ketika data datang.
function ProjectsSkeleton() {
  return (
    <>
      <Navbar />
      <div className="max-w-[1200px] mx-auto px-6 py-6" aria-busy="true" aria-label="Loading projects">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end gap-4 mb-6">
          <div className="space-y-2">
            <div className="h-8 w-56 bg-secondary rounded-md animate-pulse" />
            <div className="h-4 w-80 max-w-full bg-secondary/60 rounded animate-pulse" />
          </div>
          <div className="h-10 w-36 bg-secondary rounded-md animate-pulse" />
        </div>
        <div className="flex flex-col sm:flex-row gap-3 mb-4">
          <div className="h-10 flex-1 bg-secondary/60 rounded-md animate-pulse" />
          <div className="h-10 w-full sm:w-[180px] bg-secondary/60 rounded-md animate-pulse" />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="h-[230px] bg-secondary/40 rounded-xl border border-border animate-pulse" />
          ))}
        </div>
      </div>
    </>
  );
}

// useSearchParams() wajib di dalam Suspense di App Router (kalau tidak,
// `next build` gagal pada prerender halaman ini).
export default function ProjectsPage() {
  return (
    <Suspense fallback={<ProjectsSkeleton />}>
      <ProjectsView />
    </Suspense>
  );
}

function ProjectsView() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const [projects, setProjects] = useState<Project[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [creating, setCreating] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [listPending, setListPending] = useState(false);
  // Gagal memuat daftar TIDAK boleh jatuh ke empty state "No projects yet" —
  // itu terlihat seperti fakta. Simpan sebabnya dan tampilkan LoadError.
  const [listError, setListError] = useState("");
  const [listReloadKey, setListReloadKey] = useState(0);

  // Search / sort / page berasal dari URL: refresh atau kembali dari halaman
  // project tidak lagi melempar user ke halaman 1 tanpa filter.
  const [search, setSearch] = useState(() => searchParams.get("q") ?? "");
  // Debounce: setiap keystroke tidak boleh jadi satu request ke server
  const [searchDebounced, setSearchDebounced] = useState(() => searchParams.get("q") ?? "");
  const [sort, setSort] = useState<ProjectSort>(() => parseSort(searchParams.get("sort")));
  const [page, setPage] = useState(() => parsePage(searchParams.get("page")));

  const [stats, setStats] = useState<Record<string, ProjectStatsSummary>>({});
  const [statsPending, setStatsPending] = useState(false);
  const [statsError, setStatsError] = useState("");
  const [statsReloadKey, setStatsReloadKey] = useState(0);

  const { toasts, success: toastSuccess, dismiss } = useToasts();

  // Search berubah -> balik ke halaman 1 DI CALLBACK YANG SAMA dengan
  // pembaruan debounce. Versi lama memakai effect terpisah, sehingga di
  // halaman > 1 satu ketikan memicu dua request (halaman lama, lalu hal. 1).
  useEffect(() => {
    if (search === searchDebounced) return;
    const t = setTimeout(() => {
      setSearchDebounced(search);
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [search, searchDebounced]);

  // ─── Cerminkan state ke URL ───────────────────────────────────────────────
  // history.replaceState (bukan router.replace): tidak memicu fetch RSC dan
  // tidak menumpuk entri history di setiap ketikan. Next.js menyinkronkan
  // useSearchParams dengan pemanggilan native ini.
  useEffect(() => {
    const params = new URLSearchParams();
    if (searchDebounced) params.set("q", searchDebounced);
    if (sort !== DEFAULT_SORT) params.set("sort", sort);
    if (page > 1) params.set("page", String(page));
    const qs = params.toString();
    if (qs === window.location.search.replace(/^\?/, "")) return;
    window.history.replaceState(null, "", qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
  }, [searchDebounced, sort, page]);

  // ─── Muat satu halaman project ────────────────────────────────────────────
  // AbortController: ketikan cepat menghasilkan beberapa request; tanpa ini
  // respons yang datang terlambat bisa menimpa hasil yang lebih baru.
  useEffect(() => {
    if (!getToken()) {
      router.replace("/login");
      return;
    }
    const ac = new AbortController();
    let redirected = false;
    setListPending(true);
    listProjectsPage({ page, perPage: PER_PAGE, search: searchDebounced, sort, signal: ac.signal })
      .then((res) => {
        // ?page=9 dari URL lama/bookmark padahal hasilnya kini cuma 3
        // halaman: lompat ke halaman terakhir, jangan tampilkan "kosong".
        if (res.projects.length === 0 && page > 1 && res.totalPages >= 1 && page > res.totalPages) {
          redirected = true;
          setPage(res.totalPages);
          return;
        }
        setProjects(res.projects);
        setTotal(res.total);
        setTotalPages(res.totalPages);
        setListError("");
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setListError(errorMessage(err, "Failed to load projects"));
      })
      .finally(() => {
        // `redirected`: request berikutnya (halaman yang benar) sudah
        // dijadwalkan — jangan sempat menampilkan state kosong di antaranya.
        if (!ac.signal.aborted && !redirected) {
          setListPending(false);
          setLoaded(true);
        }
      });
    return () => ac.abort();
  }, [page, searchDebounced, sort, router, listReloadKey]);

  // ─── Stats untuk kartu yang TAMPIL — satu request untuk seluruh halaman ───
  const visibleIds = useMemo(() => projects.map((p) => p.id), [projects]);
  const visibleIdsKey = visibleIds.join(",");

  useEffect(() => {
    if (!visibleIdsKey) {
      setStatsPending(false);
      return;
    }
    const ids = visibleIdsKey.split(",");
    const ac = new AbortController();
    setStatsPending(true);
    getProjectsStatsBatch(ids, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        // Merge, bukan replace: stats halaman sebelumnya tetap hangat kalau
        // user bolak-balik antar halaman.
        setStats((prev) => ({ ...prev, ...res }));
        setStatsError("");
      })
      .catch((e) => {
        if (ac.signal.aborted) return;
        // Stats bersifat pelengkap — kegagalannya TIDAK boleh merusak daftar
        // project, tapi tetap harus terlihat (lihat banner di atas grid).
        setStatsError(errorMessage(e, "Usage stats unavailable"));
      })
      .finally(() => {
        if (!ac.signal.aborted) setStatsPending(false);
      });
    return () => ac.abort();
  }, [visibleIdsKey, statsReloadKey]);

  const resetToFirstPage = useCallback(() => {
    setPage(1);
    setSearch("");
    setSearchDebounced("");
  }, []);

  const clearCreateError = useCallback(() => setError(""), []);

  const handleCreateOpenChange = useCallback(
    (open: boolean) => {
      // Jangan tutup di tengah request: hasilnya (navigasi/toast) masih
      // bergantung pada dialog ini.
      if (!open && creating) return;
      setCreateOpen(open);
      if (!open) setError("");
    },
    [creating],
  );

  const handleSortChange = useCallback((value: string) => {
    setSort(parseSort(value));
    setPage(1);
  }, []);

  // Tombol paginasi ada di bawah grid — tanpa scroll, user mendarat di dasar
  // halaman baru dan harus menggulir naik sendiri untuk melihat kartu pertama.
  const goToPage = useCallback(
    (next: number) => {
      setPage(Math.min(Math.max(next, 1), totalPages));
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
    },
    [totalPages],
  );

  async function handleCreate(projectName: string): Promise<boolean> {
    const trimmed = projectName.trim();
    if (!trimmed) return false;
    if (trimmed.length > MAX_PROJECT_NAME) {
      setError(`Project name is too long (max ${MAX_PROJECT_NAME} characters).`);
      return false;
    }
    setCreating(true);
    setError("");
    try {
      const p = await createProject(trimmed);
      // Project pertama: langsung masuk ke studio (guided onboarding)
      if (total === 0) {
        router.push(`/projects/${p.id}`);
        return true;
      }
      setCreateOpen(false);
      toastSuccess(`Project "${p.name}" created.`);
      // Sumber kebenaran urutan & total ada di server. Kalau user sedang
      // berada di halaman 1 tanpa filter dengan sort "newest", project baru
      // memang seharusnya muncul paling atas — sisipkan langsung. Di kondisi
      // lain (terfilter / halaman N / sort lain) posisinya belum tentu di
      // sini, jadi minta server menghitung ulang.
      if (page === 1 && !searchDebounced && sort === DEFAULT_SORT) {
        setProjects((prev) => [p, ...prev].slice(0, PER_PAGE));
        setTotal((t) => t + 1);
      } else {
        setSort(DEFAULT_SORT);
        resetToFirstPage();
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to create project";
      // Satu pesan di satu tempat: inline di dialog, tanpa toast duplikat.
      setError(msg);
      return false;
    } finally {
      setCreating(false);
    }
  }

  if (!loaded) return <ProjectsSkeleton />;

  const isFiltering = Boolean(search.trim() || searchDebounced);
  // Registry benar-benar kosong: search/sort tidak ada gunanya, jadi toolbar
  // disembunyikan dan empty state jadi satu-satunya fokus.
  const showToolbar = total > 0 || isFiltering;

  return (
    <>
      <Navbar />

      <div className="max-w-[1200px] mx-auto px-6 py-6">
        {/* Header — aksi utama "New Project" sejajar judul, tidak lagi berupa
            card form yang memisahkan toolbar pencarian dari hasilnya. */}
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end gap-4 mb-6">
          <div className="min-w-0">
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-foreground">
              Platform Projects
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              {total > 0 ? (
                <>
                  <span className="text-foreground font-medium">{total}</span> {total === 1 ? "project" : "projects"} ·{" "}
                </>
              ) : null}
              Databases, file storage, and serverless functions for your applications.
            </p>
          </div>

          <Button className="h-10 px-4 w-full sm:w-auto shrink-0" onClick={() => setCreateOpen(true)}>
            <Plus aria-hidden="true" className="w-4 h-4" />
            <span>New Project</span>
          </Button>
        </div>

        {/* Search + sort — dikerjakan SERVER, jadi tetap akurat lintas halaman */}
        {showToolbar && (
          <div className="flex flex-col sm:flex-row gap-3 mb-4">
            <div className="relative flex-1">
              <span aria-hidden="true" className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground">
                <Search className="w-4 h-4" />
              </span>
              <Input
                type="search"
                className="pl-10 pr-9 h-10 [&::-webkit-search-cancel-button]:hidden"
                aria-label="Search projects by name or id"
                placeholder="Search projects by name or id..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && search) {
                    e.preventDefault();
                    setSearch("");
                  }
                }}
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  <X aria-hidden="true" className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <Select value={sort} onValueChange={handleSortChange}>
              <SelectTrigger
                aria-label="Sort projects"
                className="w-full sm:w-[180px] shrink-0 justify-start gap-2 bg-secondary border-border [&>svg:last-child]:ml-auto"
              >
                <ArrowUpDown aria-hidden="true" className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SORT_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Status hasil untuk screen reader — jumlah yang berubah tanpa
            pengumuman adalah kegagalan a11y umum di list terfilter */}
        <p aria-live="polite" className="sr-only">
          {listPending
            ? "Loading projects"
            : `${total} project${total === 1 ? "" : "s"} found${searchDebounced ? ` for ${searchDebounced}` : ""}`}
        </p>

        {/* Error dicek SEBELUM empty state — kegagalan tidak boleh menyamar
            jadi "No projects yet". Kalau daftar lama masih ada (mis. gagal
            pindah halaman), banner tampil di atasnya dan grid tetap terlihat. */}
        {listError && (
          <LoadError
            className="mb-4"
            message={listError}
            onRetry={() => setListReloadKey((k) => k + 1)}
            retrying={listPending}
          />
        )}

        {/* Project Grid / Empty State */}
        {listError && projects.length === 0 ? null : projects.length === 0 ? (
          isFiltering ? (
            /* Kasus A: User mencari kata tertentu, tetapi tidak ada hasil yang cocok */
            <Card className="p-12 text-center border-dashed">
              <div className="w-12 h-12 rounded-full bg-secondary border border-border flex items-center justify-center mx-auto mb-3 text-muted-foreground">
                <Search aria-hidden="true" className="w-5 h-5" />
              </div>
              <h3 className="text-sm font-semibold text-foreground mb-1">No matching projects</h3>
              <p className="text-xs text-muted-foreground max-w-sm mx-auto mb-4 break-words">
                No projects match <code className="font-mono text-foreground font-medium">&quot;{search.trim() || searchDebounced}&quot;</code>.
              </p>
              <Button variant="outline" size="sm" className="h-8 px-3 text-xs" onClick={() => setSearch("")}>
                Clear search
              </Button>
            </Card>
          ) : (
            /* Kasus B: Registry project memang kosong (0 project, bukan hasil search) */
            <Card className="p-12 text-center border-dashed">
              <div className="w-12 h-12 rounded-xl bg-secondary border border-border flex items-center justify-center mx-auto mb-3 text-muted-foreground">
                <FolderKanban aria-hidden="true" className="w-6 h-6" />
              </div>
              <h3 className="text-base font-semibold text-foreground mb-1">No projects yet</h3>
              <p className="text-sm text-muted-foreground max-w-md mx-auto mb-5">
                Projects are isolated environments for your SQLite database, user authentication, file storage, and
                serverless functions.
              </p>
              <Button className="h-9 px-4" onClick={() => setCreateOpen(true)}>
                <Plus aria-hidden="true" className="w-4 h-4" />
                <span>Create your first project</span>
              </Button>
            </Card>
          )
        ) : (
          <>
            {/* Stats bersifat pelengkap: kegagalannya diberi satu banner kecil
                dengan sebab + retry, daftar project tetap utuh di bawahnya. */}
            {statsError && !listError && (
              <LoadError
                variant="inline"
                className="mb-4"
                message={`Usage stats unavailable — ${statsError}`}
                onRetry={() => setStatsReloadKey((k) => k + 1)}
                retrying={statsPending}
              />
            )}
            <div
              className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 transition-opacity ${
                listPending ? "opacity-60" : "opacity-100"
              }`}
            >
              {projects.map((p) => (
                <MemoProjectCard
                  key={p.id}
                  project={p}
                  stats={stats[p.id] ?? null}
                  statsPending={statsPending}
                  statsError={statsError}
                />
              ))}
            </div>
          </>
        )}

        {/* ─── Paginasi ─── */}
        {totalPages > 1 && (
          <nav
            aria-label="Projects pagination"
            className="flex flex-col sm:flex-row items-center justify-between gap-3 mt-6"
          >
            <p className="text-xs text-muted-foreground">
              Showing{" "}
              <span className="text-foreground font-medium">
                {(page - 1) * PER_PAGE + 1}-{Math.min(page * PER_PAGE, total)}
              </span>{" "}
              of <span className="text-foreground font-medium">{total}</span>
            </p>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                className="h-9 px-3"
                disabled={page <= 1 || listPending}
                onClick={() => goToPage(page - 1)}
              >
                <ChevronLeft aria-hidden="true" className="w-4 h-4" />
                <span>Previous</span>
              </Button>
              <span className="text-xs text-muted-foreground tabular-nums px-1">
                Page {page} of {totalPages}
              </span>
              <Button
                variant="outline"
                className="h-9 px-3"
                disabled={page >= totalPages || listPending}
                onClick={() => goToPage(page + 1)}
              >
                <span>Next</span>
                <ChevronRight aria-hidden="true" className="w-4 h-4" />
              </Button>
            </div>
          </nav>
        )}
      </div>

      <Dialog open={createOpen} onOpenChange={handleCreateOpenChange}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>New project</DialogTitle>
            <DialogDescription>
              Each project gets its own database, auth users, file storage, and functions.
            </DialogDescription>
          </DialogHeader>
          <CreateProjectForm
            onCreate={handleCreate}
            onEdit={clearCreateError}
            onCancel={() => handleCreateOpenChange(false)}
            creating={creating}
            error={error}
          />
        </DialogContent>
      </Dialog>

      <ToastHost toasts={toasts} onDismiss={dismiss} />
    </>
  );
}

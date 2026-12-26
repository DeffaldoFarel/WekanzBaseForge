// ============================================================================
// @wekanz/baseforge — Core Type Definitions
// ============================================================================

export interface AuthUser {
  id: string;
  email: string;
  name?: string | null;
  avatarUrl?: string | null;
  verified: boolean;
  mfaEnabled?: boolean;
  created: string;
  /**
   * Ops-16: custom profile field yang didefinisikan admin untuk project ini.
   * TIDAK ADA (undefined) bila project belum mendefinisikan field apa pun —
   * jadi kode lama yang tidak mengenalnya tetap berjalan apa adanya.
   */
  profile?: Record<string, unknown>;
}

/**
 * Ops-16: payload untuk memperbarui profil sendiri via `updateProfile()`.
 * Field yang TIDAK disertakan tidak akan disentuh (partial update);
 * `null` berarti mengosongkan.
 */
export interface UpdateProfilePayload {
  name?: string | null;
  avatarUrl?: string | null;
  profile?: Record<string, unknown>;
}

/** M27: respons login saat MFA aktif — password benar, kode TOTP diminta. */
export interface MfaRequired {
  mfaRequired: true;
  mfaToken: string;
  message?: string;
}

/** Provider OAuth2 yang didukung BaseForge (M10). */
export type OAuthProvider = 'google' | 'github';

/** Hasil parsing fragment URL callback OAuth. */
export interface OAuthCallbackResult {
  accessToken: string;
  refreshToken: string;
  error?: string;
}

export interface AuthResponse {
  user: AuthUser;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: BodyInit | Record<string, unknown> | null;
  params?: Record<string, unknown>;
  /**
   * Ops-17: setel `false` untuk endpoint ANONIM (login, register, reset
   * password, verifikasi email, MFA challenge). Pada endpoint itu, 401
   * berarti kredensialnya ditolak — BUKAN sesi kedaluwarsa — sehingga kode
   * error asli server (mis. `INVALID_CREDENTIALS`) harus sampai ke pemanggil
   * apa adanya, dan SDK tidak boleh diam-diam me-refresh sesi lama yang
   * kebetulan masih ada di authStore.
   *
   * Default `true`: request terautentikasi yang 401 tetap auto-refresh +
   * retry sekali (M37).
   */
  allowAutoRefresh?: boolean;
}

export interface RecordModel {
  id: string;
  created: string;
  updated: string;
  expand?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ListResult<T = RecordModel> {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: T[];
}

export interface ListOptions {
  page?: number;
  perPage?: number;
  sort?: string;
  filter?: string;
  search?: string;
  expand?: string;
  /** Hanya field ini yang dikirim, misalnya `title,updated`; `id` selalu ikut. */
  fields?: string;
  headers?: Record<string, string>;
}

export interface GetOneOptions {
  expand?: string;
  headers?: Record<string, string>;
}

export interface EmailLinkOptions {
  /**
   * Halaman aplikasi yang dibuka setelah link di email diklik. Server hanya
   * menerima origin-nya sendiri atau yang ada di `AUTH_REDIRECT_ORIGINS`;
   * selain itu diabaikan dan halaman bawaan server yang tampil.
   */
  redirectTo?: string;
}

/** Satu operasi dalam `bf.batch()`. */
export type BatchRequest =
  | { action: 'create'; collection: string; id?: string; data: Record<string, unknown> }
  | {
      action: 'update';
      collection: string;
      id: string;
      data: Record<string, unknown>;
      /** Sama seperti `UpdateOptions.expectedUpdated`. */
      expectedUpdated?: string;
    }
  | { action: 'delete'; collection: string; id: string };

/** Hasil per operasi, urutannya sama dengan permintaan. */
export type BatchResult = { record: RecordModel } | { success: true };

export interface UpdateOptions {
  /**
   * Ops-21: nilai `updated` dari record yang terakhir dibaca. Bila record sudah
   * berubah sejak itu, server menolak dengan 412 `VERSION_CONFLICT` alih-alih
   * menimpa perubahan yang lebih baru. Tanpa opsi ini, penulis terakhir menang.
   */
  expectedUpdated?: string;
  headers?: Record<string, string>;
}

export interface FileOptions {
  thumb?: string; // Format PocketBase: '100x100', '300x0', '0x200', '200x200f'
}

export interface ClientOptions {
  baseUrl?: string;
  projectId?: string;
  authStore?: AuthStore;
}

export interface RealtimeEvent<T = RecordModel> {
  action: 'create' | 'update' | 'delete';
  record: T;
}

export type RealtimeListener<T = RecordModel> = (e: RealtimeEvent<T>) => void;

// ─── Custom Error Class ──────────────────────────────────────────────────────

export class ClientResponseError extends Error {
  status: number;
  data: unknown;
  code?: string;

  constructor(status: number, message: string, data?: unknown, code?: string) {
    super(message);
    this.name = 'ClientResponseError';
    this.status = status;
    this.data = data;
    this.code = code;
  }
}

// ─── Auth Store Interface ────────────────────────────────────────────────────

export interface AuthStore {
  token: string;
  refreshToken: string;
  user: AuthUser | null;
  readonly isValid: boolean;
  save(token: string, refreshToken: string, user: AuthUser | null): void;
  clear(): void;
  onChange(callback: (token: string, user: AuthUser | null) => void): () => void;
  /** Opsional: baca ulang sesi dari penyimpanan bersama (mis. diubah tab lain). */
  sync?(): void;
  /** Opsional: jalankan `work` tanpa tab lain yang me-refresh sesi bersamaan. */
  lock?<T>(work: () => Promise<T>): Promise<T>;
}

/** Ops-24: kunci API pribadi, tanpa isi kuncinya. */
export interface ApiKeyInfo {
  id: string;
  name: string;
  scope: 'read' | 'write';
  /** Potongan untuk mengenalinya, misalnya `bfp_1234567…89ab`. */
  hint: string;
  created: string;
  lastUsed: string | null;
  requests: number;
}

import { BaseService } from './baseService.js';
import { ClientResponseError } from '../types.js';
import type {
  ApiKeyInfo,
  AuthResponse,
  AuthStore,
  AuthUser,
  EmailLinkOptions,
  MfaRequired,
  OAuthCallbackResult,
  OAuthProvider,
  UpdateProfilePayload,
} from '../types.js';

/** Sisa umur JWT dalam detik; 0 bila tidak terbaca. */
function secondsLeft(token: string): number {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return Math.max(0, Math.floor(JSON.parse(atob(payload)).exp - Date.now() / 1000)) || 0;
  } catch {
    return 0;
  }
}

export class AuthService extends BaseService {
  // Refresh tokens rotate. Coordinate requests for the same session, including
  // clients that deliberately share an AuthStore, without blocking other sessions.
  private static readonly pendingRefreshes = new WeakMap<AuthStore, Map<string, Promise<AuthResponse>>>();

  /** Pengguna yang sedang aktif login */
  get user(): AuthUser | null {
    return this.client.authStore.user;
  }

  /** Access token yang sedang aktif */
  get token(): string {
    return this.client.authStore.token;
  }

  /** Apakah status autentikasi valid */
  get isValid(): boolean {
    return this.client.authStore.isValid;
  }

  /**
   * Mendaftar akun baru (otomatis menyimpan token & login)
   */
  async register(
    email: string,
    password: string,
    name?: string,
    /**
     * Ops-16: nilai untuk custom profile field yang didefinisikan admin.
     * Field yang ditandai `required` WAJIB diisi di sini — server menolak
     * register (400) bila kosong. Parameter opsional, jadi pemanggil lama
     * tidak perlu diubah.
     */
    profile?: Record<string, unknown>,
    /** Halaman aplikasi yang dibuka setelah link verifikasi di email diklik. */
    options?: EmailLinkOptions
  ): Promise<AuthResponse> {
    const res = await this.request<AuthResponse>(
      `api/p/${this.client.projectId}/auth/register`,
      {
        method: 'POST',
        // `profile` dihilangkan bila undefined agar body tetap identik
        // dengan sebelum Ops-16 untuk pemanggil lama.
        body: {
          email, password, name,
          ...(profile !== undefined ? { profile } : {}),
          ...(options?.redirectTo ? { redirectTo: options.redirectTo } : {}),
        },
        allowAutoRefresh: false, // Ops-17: endpoint anonim
      }
    );

    this.client.authStore.save(res.accessToken, res.refreshToken, res.user);
    return res;
  }

  /**
   * Masuk menggunakan email & kata sandi.
   * Bila MFA aktif, respons berupa { mfaRequired, mfaToken } — selesaikan
   * via `mfaChallenge(mfaToken, code)`.
   */
  async login(email: string, password: string): Promise<AuthResponse | MfaRequired> {
    const res = await this.request<AuthResponse | MfaRequired>(
      `api/p/${this.client.projectId}/auth/login`,
      {
        method: 'POST',
        body: { email, password },
        // Ops-17: 401 di sini = kredensial salah → teruskan INVALID_CREDENTIALS
        // apa adanya; jangan me-refresh sesi lama yang kebetulan tersimpan.
        allowAutoRefresh: false,
      }
    );

    if ('mfaRequired' in res && res.mfaRequired) return res; // gerbang MFA
    this.client.authStore.save((res as AuthResponse).accessToken, (res as AuthResponse).refreshToken, (res as AuthResponse).user);
    return res as AuthResponse;
  }

  /** Type guard: respons login yang meminta kode MFA. */
  isMfaRequired(res: AuthResponse | MfaRequired): res is MfaRequired {
    return (res as MfaRequired).mfaRequired === true;
  }

  /**
   * Memperbarui access token menggunakan refresh token yang tersimpan
   */
  async refresh(): Promise<AuthResponse> {
    const { authStore, baseUrl, projectId } = this.client;
    const refreshToken = authStore.refreshToken;
    if (!refreshToken) {
      throw new Error('No refresh token available in authStore');
    }

    let pending = AuthService.pendingRefreshes.get(authStore);
    if (!pending) {
      pending = new Map();
      AuthService.pendingRefreshes.set(authStore, pending);
    }
    const scope = JSON.stringify([baseUrl.replace(/\/$/, ''), projectId, refreshToken]);
    const current = pending.get(scope);
    if (current) return current;

    const userId = authStore.user?.id;
    const sameConnection = () => this.client.authStore === authStore &&
      this.client.baseUrl === baseUrl && this.client.projectId === projectId;
    const changed = () =>
      new ClientResponseError(401, 'Session changed during token refresh.', null, 'SESSION_EXPIRED');
    // Refresh token hanya sekali pakai. Bila tab lain sudah memutarnya untuk
    // user yang sama, hasilnya dipakai — mengirim token lama pasti ditolak.
    const rotatedElsewhere = (): AuthResponse | null => {
      authStore.sync?.();
      const { token, refreshToken: latest, user } = authStore;
      if (!sameConnection() || !latest || latest === refreshToken || !userId || user?.id !== userId) {
        return null;
      }
      return { user, accessToken: token, refreshToken: latest, expiresIn: secondsLeft(token) };
    };

    const rotate = async (): Promise<AuthResponse> => {
      const done = rotatedElsewhere();
      if (done) return done;
      if (authStore.refreshToken !== refreshToken) throw changed();
      let res: AuthResponse;
      try {
        res = await this.request<AuthResponse>(`api/p/${projectId}/auth/refresh`, {
          method: 'POST', body: { refreshToken }, allowAutoRefresh: false,
        });
      } catch (err) {
        // Tanpa Web Locks dua tab bisa mengirim token yang sama bersamaan.
        const other = rotatedElsewhere();
        if (other) return other;
        throw err;
      }
      if (!sameConnection() || authStore.refreshToken !== refreshToken) throw changed();
      authStore.save(res.accessToken, res.refreshToken, res.user ?? authStore.user);
      return res;
    };
    const refresh = authStore.lock ? authStore.lock(rotate) : rotate();

    pending.set(scope, refresh);
    try {
      return await refresh;
    } finally {
      pending.delete(scope);
    }
  }

  /**
   * Mengambil data profil pengguna yang sedang login
   */
  async me(): Promise<{ user: AuthUser }> {
    const res = await this.request<{ user: AuthUser }>(
      `api/p/${this.client.projectId}/auth/me`,
      {
        method: 'GET',
      }
    );

    if (res.user && this.client.authStore.token) {
      this.client.authStore.save(
        this.client.authStore.token,
        this.client.authStore.refreshToken,
        res.user
      );
    }
    return res;
  }

  /**
   * Memperbarui profil user yang sedang login.
   *
   * Endpoint `PATCH /auth/me` ada sejak Ops-9 tetapi tidak pernah punya
   * pembungkus di SDK — konsumen harus menulis `fetch` manual. Ops-16
   * menutup celah itu sekaligus mengekspos custom profile field.
   *
   * Partial update: field yang tidak disertakan TIDAK disentuh; `null`
   * mengosongkan. `email`, `password`, `verified`, `disabled`, dan `id`
   * ditolak server (400) karena punya jalur terverifikasi sendiri; custom
   * field yang ditandai admin sebagai tidak-boleh-diubah-user → 403.
   *
   * ```ts
   * await bf.auth.updateProfile({ name: 'Budi', profile: { bio: 'halo' } });
   * ```
   */
  async updateProfile(payload: UpdateProfilePayload): Promise<{ user: AuthUser }> {
    const res = await this.request<{ user: AuthUser }>(
      `api/p/${this.client.projectId}/auth/me`,
      {
        method: 'PATCH',
        body: payload as Record<string, unknown>,
      }
    );

    // authStore disegarkan agar `bf.auth.user` langsung mencerminkan
    // perubahan tanpa perlu memanggil me() lagi.
    if (res.user && this.client.authStore.token) {
      this.client.authStore.save(
        this.client.authStore.token,
        this.client.authStore.refreshToken,
        res.user
      );
    }
    return res;
  }

  /**
   * Keluar dan mencabut refresh token
   */
  async logout(): Promise<void> {
    const refreshToken = this.client.authStore.refreshToken;
    try {
      if (refreshToken) {
        await this.request(`api/p/${this.client.projectId}/auth/logout`, {
          method: 'POST',
          body: { refreshToken },
        });
      }
    } finally {
      this.client.authStore.clear();
    }
  }

  // ─── M10: OAuth2 (Google / GitHub) ──────────────────────────────────────────

  /**
   * URL authorize untuk memulai login OAuth.
   * Arahkan browser (redirect penuh / window.location.href / popup) ke URL ini.
   *
   * @param provider 'google' | 'github'
   * @param redirectTo URL halaman aplikasi Anda — setelah consent sukses,
   *                   user dikirim ke sini dengan token di fragment:
   *                   `#access_token=…&refresh_token=…`
   */
  oauthAuthorizeUrl(provider: OAuthProvider, redirectTo?: string): string {
    const base = `${this.client.baseUrl}/api/p/${this.client.projectId}/auth/oauth/${provider}/authorize`;
    return redirectTo ? `${base}?redirect_to=${encodeURIComponent(redirectTo)}` : base;
  }

  /**
   * Login via OAuth: redirect browser penuh ke provider (khusus lingkungan browser).
   * Setelah sukses, user mendarat di `redirectTo` — panggil `handleOAuthCallback()`
   * di halaman tersebut untuk menyimpan token.
   */
  loginWithOAuth(provider: OAuthProvider, redirectTo: string): void {
    if (typeof window === 'undefined') {
      throw new Error('loginWithOAuth hanya bisa dipanggil di browser');
    }
    window.location.href = this.oauthAuthorizeUrl(provider, redirectTo);
  }

  /**
   * Panggil di halaman redirect target untuk mem-parse token dari URL fragment
   * (mis. `yoursite.com/callback#access_token=…&refresh_token=…`).
   * Token disimpan ke authStore lalu profil user diambil via /me.
   *
   * Fragment dibersihkan dari address bar setelah parsing (mengurangi jejak
   * token di history browser).
   *
   * @returns null bila tidak ada token/error di URL (bukan halaman callback),
   *          object bila callback terdeteksi.
   */
  async handleOAuthCallback(): Promise<OAuthCallbackResult | null> {
    if (typeof window === 'undefined') return null;

    const hash = window.location.hash.startsWith('#')
      ? window.location.hash.slice(1)
      : '';
    if (!hash) return null;

    const params = new URLSearchParams(hash);
    const accessToken = params.get('access_token');
    const refreshToken = params.get('refresh_token');
    const error = params.get('error') ?? undefined;

    if (!accessToken && !error) return null; // fragment lain (router SPA, dll.)

    // Bersihkan fragment dari address bar tanpa reload
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }

    if (accessToken && refreshToken) {
      // Simpan token dulu (user null sementara) → /me mengisi profil
      this.client.authStore.save(accessToken, refreshToken, null);
      try {
        await this.me();
      } catch {
        // token bisa jadi valid tapi /me gagal sementara — tetap kembalikan hasil
      }
      return { accessToken, refreshToken };
    }

    return { accessToken: '', refreshToken: '', error: error ?? 'unknown_error' };
  }

  // ─── M23: Email Verification & Password Reset ───────────────────────────────

  /**
   * Minta email verifikasi dikirim (bisa dengan email, atau user login saat ini).
   * Respons selalu sukses (anti user-enumeration).
   */
  async requestVerification(email?: string, options?: EmailLinkOptions): Promise<{ message: string }> {
    return this.request<{ message: string }>(
      `api/p/${this.client.projectId}/auth/request-verification`,
      { method: 'POST', body: { email, redirectTo: options?.redirectTo }, allowAutoRefresh: false }
    );
  }

  /** Verifikasi email dengan token dari link (via POST — alternatif GET link). */
  async verifyEmail(token: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      `api/p/${this.client.projectId}/auth/verify-email`,
      { method: 'POST', body: { token }, allowAutoRefresh: false }
    );
  }

  /**
   * Minta email reset password dikirim.
   * Respons selalu sukses (anti user-enumeration).
   */
  async requestPasswordReset(email: string, options?: EmailLinkOptions): Promise<{ message: string }> {
    return this.request<{ message: string }>(
      `api/p/${this.client.projectId}/auth/request-password-reset`,
      { method: 'POST', body: { email, redirectTo: options?.redirectTo }, allowAutoRefresh: false }
    );
  }

  /**
   * Ops-22: ganti kata sandi pengguna yang sedang login. Semua sesi lain
   * dicabut; sesi ini diganti dengan yang baru sehingga tetap login.
   * Kata sandi sekarang salah → 400 `INVALID_PASSWORD`.
   */
  async changePassword(currentPassword: string, newPassword: string): Promise<AuthResponse> {
    const res = await this.request<AuthResponse>(
      `api/p/${this.client.projectId}/auth/change-password`,
      { method: 'POST', body: { currentPassword, newPassword } }
    );
    this.client.authStore.save(res.accessToken, res.refreshToken, res.user);
    return res;
  }

  /**
   * Ops-22: hapus akun pengguna yang sedang login, lalu kosongkan sesinya.
   * Record miliknya TIDAK ikut terhapus — hapus lebih dulu dari aplikasi.
   */
  async deleteAccount(password: string): Promise<void> {
    await this.request(`api/p/${this.client.projectId}/auth/delete-account`, {
      method: 'POST',
      body: { password },
    });
    this.client.authStore.clear();
  }

  // ─── Ops-24: kunci API pribadi ───────────────────────────────────────────────

  /**
   * Buat kunci yang bertindak sebagai pengguna ini; API Rules tetap berlaku.
   * `key` hanya dikembalikan sekali. Semua kunci dicabut bila password diganti.
   */
  async createApiKey(options: {
    name: string;
    scope: 'read' | 'write';
    password: string;
  }): Promise<{ apiKey: ApiKeyInfo; key: string }> {
    return this.request(`api/p/${this.client.projectId}/auth/api-keys`, {
      method: 'POST',
      body: options,
    });
  }

  async listApiKeys(): Promise<ApiKeyInfo[]> {
    const { keys } = await this.request<{ keys: ApiKeyInfo[] }>(
      `api/p/${this.client.projectId}/auth/api-keys`,
      { method: 'GET' }
    );
    return keys;
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.request(`api/p/${this.client.projectId}/auth/api-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  /** Pakai kunci pribadi sebagai sesi, misalnya di skrip atau server. */
  async useApiKey(key: string): Promise<AuthUser> {
    this.client.authStore.save(key, '', null);
    try {
      return (await this.me()).user;
    } catch (err) {
      this.client.authStore.clear();
      throw err;
    }
  }

  /**
   * Set password baru dengan token dari email reset.
   * Semua sesi login lain otomatis di-revoke (logout semua device).
   */
  async confirmPasswordReset(
    token: string,
    newPassword: string
  ): Promise<{ ok: boolean; message: string; revokedSessions: number }> {
    return this.request<{ ok: boolean; message: string; revokedSessions: number }>(
      `api/p/${this.client.projectId}/auth/confirm-password-reset`,
      { method: 'POST', body: { token, password: newPassword }, allowAutoRefresh: false }
    );
  }

  // ─── M27: MFA / TOTP ─────────────────────────────────────────────────────────

  /**
   * Mulai enrollment MFA (butuh login aktif — token Bearer).
   * Scan `otpauthUrl` dengan app authenticator, lalu konfirmasi via mfaVerify.
   */
  async mfaEnroll(): Promise<{ secret: string; otpauthUrl: string; message: string }> {
    return this.request<{ secret: string; otpauthUrl: string; message: string }>(
      `api/p/${this.client.projectId}/auth/mfa/enroll`,
      { method: 'POST' }
    );
  }

  /**
   * Konfirmasi enrollment dengan kode 6-digit pertama.
   * Mengembalikan 10 recovery codes — SIMPAN, hanya muncul sekali.
   */
  async mfaVerify(token: string): Promise<{ mfaEnabled: boolean; recoveryCodes: string[] }> {
    return this.request<{ mfaEnabled: boolean; recoveryCodes: string[] }>(
      `api/p/${this.client.projectId}/auth/mfa/verify`,
      { method: 'POST', body: { token } }
    );
  }

  /**
   * Selesaikan login MFA: mfaToken (dari login) + kode TOTP ATAU recoveryCode.
   * Sukses → token tersimpan di authStore (login tuntas).
   */
  async mfaChallenge(
    mfaToken: string,
    code: string,
    recoveryCode?: string
  ): Promise<AuthResponse> {
    const res = await this.request<AuthResponse>(
      `api/p/${this.client.projectId}/auth/mfa/challenge`,
      {
        method: 'POST',
        body: recoveryCode
          ? { mfaToken, recoveryCode }
          : { mfaToken, token: code },
        // Ops-17: mfaToken yang salah/kedaluwarsa ≠ sesi kedaluwarsa.
        allowAutoRefresh: false,
      }
    );
    this.client.authStore.save(res.accessToken, res.refreshToken, res.user);
    return res;
  }

  /**
   * Matikan MFA (butuh login aktif + kode TOTP atau recoveryCode sebagai bukti).
   */
  async mfaDisable(code?: string, recoveryCode?: string): Promise<{ ok: boolean; mfaEnabled: boolean }> {
    return this.request<{ ok: boolean; mfaEnabled: boolean }>(
      `api/p/${this.client.projectId}/auth/mfa/disable`,
      { method: 'POST', body: { token: code, recoveryCode } }
    );
  }
}

import type { BaseForge } from '../client.js';
import { ClientResponseError, type RequestOptions } from '../types.js';

export abstract class BaseService {
  protected client: BaseForge;

  constructor(client: BaseForge) {
    this.client = client;
  }

  /**
   * M37: Auto-refresh access token saat 401, lalu retry original request.
   *
   * Flow:
   *   1. Request → 401 (token expired)
   *   2. Kalau ada refreshToken → satu refresh POST untuk sesi ini
   *   3. Token baru tersimpan di authStore
   *   4. Retry original request dengan token baru
   *   5. Kalau server MENOLAK refresh → clear authStore → throw SESSION_EXPIRED
   *   6. Kalau refresh gagal karena jaringan/429/5xx → sesi dibiarkan utuh dan
   *      error aslinya diteruskan, supaya bisa dicoba lagi
   *
   * Kalau request INI adalah refresh endpoint → jangan auto-refresh
   * (mencegah infinite loop).
   */
  private async tryRefreshToken(): Promise<boolean> {
    const { authStore, baseUrl, projectId } = this.client;
    const refreshToken = authStore.refreshToken;
    if (!refreshToken) return false;

    const isCurrentConnection = () => this.client.authStore === authStore &&
      this.client.baseUrl === baseUrl && this.client.projectId === projectId;
    try {
      const res = await this.client.auth.refresh();
      return isCurrentConnection() && !!res?.accessToken && authStore.token === res.accessToken;
    } catch (err) {
      const rejected = err instanceof ClientResponseError && [400, 401, 403].includes(err.status);
      if (!rejected) throw err;
      if (isCurrentConnection() && authStore.refreshToken === refreshToken) {
        authStore.clear();
      }
      return false;
    }
  }

  /**
   * Helper request HTTP terpusat dengan penanganan auth, auto-refresh (M37), & error
   */
  protected async request<T = unknown>(
    path: string,
    options: RequestOptions = {}
  ): Promise<T> {
    const result = await this.requestWithRetry<T>(path, options);
    return result;
  }

  private async requestWithRetry<T>(
    path: string,
    options: RequestOptions,
    isRetry = false
  ): Promise<T> {
    const { params, headers: customHeaders, body, allowAutoRefresh, ...fetchOpts } = options;

    // 1. Susun URL dengan query parameters jika ada
    let url = `${this.client.baseUrl.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;
    if (params) {
      const searchParams = new URLSearchParams();
      for (const [key, val] of Object.entries(params)) {
        if (val !== undefined && val !== null && val !== '') {
          searchParams.set(key, String(val));
        }
      }
      const qs = searchParams.toString();
      if (qs) {
        url += (url.includes('?') ? '&' : '?') + qs;
      }
    }

    // 2. Susun Headers
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...((customHeaders as Record<string, string>) || {}),
    };

    // Tambahkan bearer token jika ada di AuthStore dan belum di-set manual
    // M37: selalu baca ULANG dari authStore (token mungkin sudah di-refresh)
    if (this.client.authStore.token && !headers['Authorization']) {
      headers['Authorization'] = `Bearer ${this.client.authStore.token}`;
    }

    // Jika body adalah object biasa (bukan FormData atau string), set Content-Type JSON
    let finalBody: BodyInit | undefined = body as BodyInit | undefined;
    if (body && typeof body === 'object' && !(body instanceof FormData) && !(body instanceof URLSearchParams)) {
      headers['Content-Type'] = 'application/json';
      finalBody = JSON.stringify(body);
    }

    // 3. Eksekusi Request
    let res: Response;
    try {
      res = await fetch(url, {
        ...fetchOpts,
        headers,
        body: finalBody,
      });
    } catch (networkErr) {
      throw new ClientResponseError(
        0,
        (networkErr as Error).message || 'Network request failed',
        null,
        'NETWORK_ERROR'
      );
    }

    // 4. M37: Auto-refresh on 401 → retry ONCE
    //
    // Ops-17: HANYA untuk request yang boleh membawa sesi (allowAutoRefresh
    // !== false). Pada endpoint anonim (login/register/reset/verify/MFA
    // challenge), 401 berarti kredensialnya ditolak: meneruskannya sebagai
    // SESSION_EXPIRED menyembunyikan INVALID_CREDENTIALS dari layar login,
    // dan — bila authStore masih menyimpan sesi LAMA — diam-diam menembak
    // /auth/refresh milik user lain saat login gagal.
    if (res.status === 401 && !isRetry && allowAutoRefresh !== false) {
      // Skip auto-refresh kalau request INI adalah refresh endpoint
      // (biarkan error asli dari server diteruskan — bukan SESSION_EXPIRED)
      const isRefreshEndpoint = path.includes('/auth/refresh');
      if (!isRefreshEndpoint) {
        const refreshed = await this.tryRefreshToken();
        if (refreshed) {
          // Token baru tersimpan → retry original request (dengan token baru)
          return this.requestWithRetry<T>(path, options, true);
        }
        // Refresh gagal / tidak ada refreshToken → throw SESSION_EXPIRED
        throw new ClientResponseError(
          401,
          'Session expired. Please sign in again.',
          null,
          'SESSION_EXPIRED'
        );
      }
      // Refresh endpoint → fall through ke normal error handling di bawah
    }

    // 5. Handle Status Non-2xx
    if (!res.ok) {
      let errorData: unknown = null;
      let errorMessage = `HTTP Error ${res.status}: ${res.statusText}`;
      let errorCode: string | undefined;

      try {
        errorData = await res.json();
        if (errorData && typeof errorData === 'object') {
          const errObj = (errorData as { error?: { message?: string; code?: string } }).error;
          if (errObj?.message) errorMessage = errObj.message;
          if (errObj?.code) errorCode = errObj.code;
        }
      } catch {
        // Response bukan JSON
      }

      throw new ClientResponseError(res.status, errorMessage, errorData, errorCode);
    }

    // 6. Handle Status 204 No Content
    if (res.status === 204) {
      return null as unknown as T;
    }

    // 7. Return JSON data
    try {
      return (await res.json()) as T;
    } catch {
      return null as unknown as T;
    }
  }
}

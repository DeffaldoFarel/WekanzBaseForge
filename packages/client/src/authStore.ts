import type { AuthStore, AuthUser } from './types.js';

type Listener = (token: string, user: AuthUser | null) => void;

/**
 * In-Memory AuthStore (Default untuk Node.js / Server-Side Rendering)
 */
export class MemoryAuthStore implements AuthStore {
  protected _token = '';
  protected _refreshToken = '';
  protected _user: AuthUser | null = null;
  protected listeners: Set<Listener> = new Set();

  get token(): string {
    return this._token;
  }

  get refreshToken(): string {
    return this._refreshToken;
  }

  get user(): AuthUser | null {
    return this._user;
  }

  get isValid(): boolean {
    return !!this._token && !!this._user;
  }

  save(token: string, refreshToken: string, user: AuthUser | null): void {
    this._token = token;
    this._refreshToken = refreshToken;
    this._user = user;
    this.notify();
  }

  clear(): void {
    this._token = '';
    this._refreshToken = '';
    this._user = null;
    this.notify();
  }

  onChange(callback: Listener): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  protected notify(): void {
    for (const listener of this.listeners) {
      try {
        listener(this._token, this._user);
      } catch (err) {
        console.error('AuthStore listener error:', err);
      }
    }
  }
}

/**
 * LocalStorage AuthStore (Untuk Browser / Client-Side Persistence)
 */
export class LocalStorageAuthStore extends MemoryAuthStore {
  protected storageKey: string;
  /** false setelah penulisan gagal: isi storage tidak lagi bisa dipercaya. */
  private writable = true;

  constructor(storageKey = 'baseforge_auth') {
    super();
    this.storageKey = storageKey;
    this.load();
    // Tab lain yang masuk, keluar, atau me-refresh sesi ikut berlaku di sini.
    if (typeof window !== 'undefined') {
      window.addEventListener?.('storage', (event) => {
        if (event.key === this.storageKey || event.key === null) this.sync();
      });
    }
  }

  /** Samakan sesi di memori dengan yang tersimpan. */
  sync(): void {
    if (!this.writable || typeof window === 'undefined' || !window.localStorage) return;
    let next: { token?: string; refreshToken?: string; user?: AuthUser | null } = {};
    try {
      const raw = window.localStorage.getItem(this.storageKey);
      if (raw) next = JSON.parse(raw);
    } catch {
      return; // Tidak terbaca: pertahankan sesi yang ada
    }
    const { token = '', refreshToken = '', user = null } = next;
    if (
      token === this._token &&
      refreshToken === this._refreshToken &&
      JSON.stringify(user) === JSON.stringify(this._user)
    ) {
      return;
    }
    this._token = token;
    this._refreshToken = refreshToken;
    this._user = user;
    this.notify();
  }

  /** Antar-tab lewat Web Locks; tanpa itu (mis. http non-localhost) langsung jalan. */
  lock<T>(work: () => Promise<T>): Promise<T> {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks) return work();
    return locks.request(`baseforge-refresh:${this.storageKey}`, work) as Promise<T>;
  }

  protected load(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const raw = window.localStorage.getItem(this.storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        this._token = parsed.token ?? '';
        this._refreshToken = parsed.refreshToken ?? '';
        this._user = parsed.user ?? null;
      }
    } catch {
      // Abaikan jika data corrupted
    }
  }

  // Storage ditulis SEBELUM listener dipanggil, supaya listener yang memicu
  // sync() tidak membaca sesi lama.
  override save(token: string, refreshToken: string, user: AuthUser | null): void {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.setItem(
          this.storageKey,
          JSON.stringify({ token, refreshToken, user })
        );
        this.writable = true;
      } catch {
        this.writable = false; // Storage quota or disabled
      }
    }
    super.save(token, refreshToken, user);
  }

  override clear(): void {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.removeItem(this.storageKey);
      } catch {
        this.writable = false; // Storage disabled
      }
    }
    super.clear();
  }
}

/**
 * Auto-detect the best AuthStore for the current runtime
 */
export function createDefaultAuthStore(): AuthStore {
  if (typeof window !== 'undefined' && window.localStorage) {
    return new LocalStorageAuthStore();
  }
  return new MemoryAuthStore();
}

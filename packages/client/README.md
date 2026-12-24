# @wekanz/baseforge

The official lightweight, zero-dependency TypeScript and JavaScript SDK for the **WekanzBaseForge** BaaS platform.

Its ergonomics are similar to PocketBase's, which makes it straightforward to integrate with modern frontend apps (React, Next.js, Vue, Svelte, React Native).

---

## Installation

```bash
npm install @wekanz/baseforge
```

---

## Quick Start

```typescript
import { BaseForge, ClientResponseError } from '@wekanz/baseforge';

// 1. Initialize the client
const bf = new BaseForge({
  baseUrl: 'https://baseforge.example.com', // your BaseForge server URL
  projectId: 'your_project_id'               // target project ID
});

// 2. Authentication (end user)
await bf.auth.login('user@example.com', 'password123');

console.log('Signed-in user:', bf.auth.user);
console.log('Is signed in:', bf.auth.isValid);

// 3. CRUD on records
interface Post {
  id: string;
  title: string;
  content: string;
  tags?: string[];
}

const posts = await bf.collection<Post>('posts').getList(1, 20, {
  filter: 'status = "published"',
  sort: '-created',
  search: 'backend'
});

const newPost = await bf.collection<Post>('posts').create({
  title: 'Hello BaseForge',
  content: 'Building a backend can be pleasant!',
  tags: ['baas', 'sqlite']
});

const post = await bf.collection<Post>('posts').getOne(newPost.id);

await bf.collection<Post>('posts').update(post.id, {
  title: 'Hello BaseForge (Updated)'
});

// Do not overwrite changes made in another tab or on another device:
try {
  await bf.collection<Post>('posts').update(post.id, { title: 'Safe edit' }, {
    expectedUpdated: post.updated
  });
} catch (err) {
  if (err instanceof ClientResponseError && err.code === 'VERSION_CONFLICT') {
    // Someone saved a newer version: load it again before saving
  }
}

await bf.collection('posts').delete(post.id);
```

---

## Custom Document IDs (migrating from Appwrite or PocketBase)

Create a record with an ID of your choice, for example to keep the existing IDs from
a previous backend, or a composite ID such as `userId_theme`:

```typescript
const pref = await bf.collection('preferences').createWithId(
  `${userId}_theme`,
  { colorTheme: 'dark' }
);
// Alternative: bf.collection('preferences').create({ id: 'my-id', ... })
// Duplicate ID → ClientResponseError with status 409 (DOCUMENT_ID_TAKEN)
```

---

## Auth & Sessions (ready for long-running SPAs)

Access tokens (15 minutes) plus refresh tokens. **Automatic refresh on 401 works
out of the box** in every service: an expired request triggers a single refresh
(singleton lock, so N concurrent requests cause only 1 refresh POST), then the
original request is retried without any code on your side.

```typescript
await bf.auth.register('user@example.com', 'password123', 'Name');
await bf.auth.login('user@example.com', 'password123');

const me = await bf.auth.me();        // validate / fetch the active profile
await bf.auth.refresh();              // manual refresh when needed
await bf.auth.logout();               // revoke the session on the server and clear the store
```

Auth stores: `LocalStorageAuthStore` (browser, default) and
`MemoryAuthStore` (SSR/Node). Choose one with `new BaseForge({ authStore })`.

The session is cleared only when the server **rejects** the refresh token. If the
refresh fails because the device is offline, the server is down, or the request is
rate limited, the session is kept and the original error is thrown (`status` 0,
429 or 5xx), so the app can retry later.

With `LocalStorageAuthStore`, tabs share one session: signing in or out in one tab
applies to the others (listen with `authStore.onChange`), and only one tab
refreshes at a time (Web Locks, available on HTTPS and localhost).

Links in emails can return to your app. The server accepts its own origin and
those in `AUTH_REDIRECT_ORIGINS`:

```typescript
const back = { redirectTo: location.origin };
await bf.auth.register(email, password, name, undefined, back);
await bf.auth.requestVerification(email, back);
await bf.auth.requestPasswordReset(email, back);
```

## Batch (several changes, one transaction)

```typescript
await bf.batch([
  { action: 'create', collection: 'folders', id: folderId, data: { userId, title: 'Plans' } },
  { action: 'update', collection: 'notes', id: noteId, data: { folder: folderId } },
  { action: 'delete', collection: 'notes', id: oldId },
]);
```

Either everything is saved or nothing is. Collection rules apply to each
operation. At most 200 per call. Requires a server with `POST /api/p/:pid/batch`.

### Security: token storage (read before going to production)

In the browser, the default `LocalStorageAuthStore` **persists the `refreshToken` to
`localStorage`**. Access tokens are short-lived (about 15 minutes), but the refresh token
is the long-lived session key, so **any XSS in your application means account
takeover** (server-side refresh rotation limits this but does not prevent it: a stolen
token stays valid until the next legitimate rotation).

Choose according to your threat model:

| Store | Persisted? | Suitable for |
|---|---|---|
| `LocalStorageAuthStore` (browser default) | Yes: sign-in survives reloads | Typical SPAs. **Keep the XSS surface minimal** (a modern framework and no `dangerouslySetInnerHTML` on user data). |
| `MemoryAuthStore` | No: lost on reload | High-risk applications or per-tab sessions. Users sign in again after a reload, and the refresh token never touches storage that scripts can read. |

```typescript
import { BaseForge, MemoryAuthStore } from '@wekanz/baseforge';

// Opt in to non-persistent sessions (refresh token kept in memory only):
const bf = new BaseForge({
  baseUrl: 'https://baseforge.example.com',
  projectId: 'PROJECT_ID',
  authStore: new MemoryAuthStore(),
});
```

Note: the server does not support `httpOnly` cookies yet; localStorage and memory
are the two options available today.

---

## File Uploads & Thumbnails

```typescript
const formData = new FormData();
formData.append('title', 'Holiday Photo');
formData.append('image', fileInput.files[0]);

const record = await bf.collection('photos').create(formData);

// File URL + thumbnail
const rawUrl = bf.files.getUrl('photos', record.id, record.image);
const thumbUrl = bf.files.getUrl('photos', record.id, record.image, {
  thumb: '100x100' // '100x100', '300x0', '0x200', '200x200f'
});
```

### Bucket storage (files decoupled from records)

Upload a file without a record. The result is a `fileId` you can embed anywhere
(rich text editors, attachments). With a `fileId` of your own choosing, uploading again
overwrites the same file (useful when migrating from Appwrite or Firebase).

```typescript
const file = await bf.files.uploadToBucket(blob, 'notes.pdf'); // { fileId, url, ... }
const url = bf.files.getBucketUrl(file.fileId);   // public URL for embedding
const files = await bf.files.listBucketFiles();     // files owned by the active user
await bf.files.deleteBucketFile(file.fileId);      // file owner only

// Deterministic fileId (for example during a migration): uploading again with the same ID overwrites the file
await bf.files.uploadToBucket(blob, 'notes.pdf', { fileId: 'legacy-123' });
```

---

## Realtime Subscriptions (SSE, auto-reconnect)

A dropped SSE connection (network glitch, proxy timeout, server restart)
**reconnects automatically** with exponential backoff (1s up to a 30s cap), re-syncs
every active subscription to the new clientId, and fires the `onReconnect` hook
so you can re-fetch your initial data.

```typescript
bf.realtime.onReconnect(() => {
  console.log('Reconnected: time to re-fetch the initial data');
});

const unsubscribe = await bf.realtime.subscribe('messages/*', (event) => {
  console.log('Action:', event.action); // 'create' | 'update' | 'delete'
  console.log('Record:', event.record); // delete: full snapshot
});

await unsubscribe(); // unsubscribing is not the same as a dropped connection
```

---

## Callable Functions

```typescript
const response = await bf.functions.execute('calculateDiscount', {
  code: 'SAVE10',
  total: 50000
});

console.log('Result:', response.result);
console.log('Logs:', response.logs);
```

---

## License

MIT

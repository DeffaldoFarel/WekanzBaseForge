# Realtime Subscriptions (SSE)

BaseForge streams data changes live over **Server-Sent Events (SSE)**. SSE runs over plain HTTP, is supported by every browser through `EventSource`, works well behind proxies and reconnects automatically when the connection drops.

---

## How It Works

1. The client opens the stream `GET /api/p/:pid/realtime`.
2. The server sends a `PB_CONNECT` event containing a `clientId`.
3. The client registers topics with `POST /api/p/:pid/realtime`.
4. Every create, update or delete on a watched collection is sent to the client as an event.

**Security:** the server evaluates the collection's `listRule` **when each event is published**. Subscribers only receive events for records they are allowed to see, including delete events, which are evaluated against the snapshot of the record before deletion.

---

## Endpoints

### Opening the stream

`GET /api/p/:pid/realtime`

* The token is optional and can be sent in the `Authorization: Bearer <accessToken>` header or as the `?token=<accessToken>` query parameter (the browser `EventSource` API cannot send headers).
* Without a token, the connection is anonymous and only receives events from collections whose rules allow anonymous access.
* An invalid or expired token, or one that belongs to a disabled account, is rejected with `401`.
* When the access token expires, the server closes the stream. The client must refresh the token and reconnect (the SDK does this automatically).
* The server sends a `: ping` comment every 30 seconds so proxies do not drop the connection.

### Setting subscriptions

`POST /api/p/:pid/realtime`

```json
{
  "clientId": "cl_xyz123",
  "subscriptions": ["posts/*", "chats/rec_456"]
}
```

* **Replace semantics:** the client's subscriptions are replaced by the list you send. It is safe to call again after reconnecting; an empty array unsubscribes from everything.
* The `Authorization` header is optional. If present and valid, it upgrades the SSE connection's authentication to that user; an invalid token is rejected with `401`.
* At most 100 topics. A `clientId` that is not connected returns `404`.

Topic format:

| Topic | Meaning |
|---|---|
| `<collection>` or `<collection>/*` | Every change in the collection. |
| `<collection>/<recordId>` | Changes to a single record only. |

### Additional endpoints

| Endpoint | Description |
|---|---|
| `POST /api/p/:pid/realtime/subscribe` | Adds one subscription incrementally: `{ clientId, collection, filter? }`. Returns a `subId` and triggers a `PB_SUBSCRIBE` event. |
| `POST /api/p/:pid/realtime/unsubscribe` | Removes one subscription: `{ clientId, subId }`. |
| `GET /api/p/:pid/realtime/stats` | Connection statistics for the project. Requires an admin token. |

---

## Events

| Event | Data |
|---|---|
| `PB_CONNECT` | `{ "clientId": "cl_..." }` |
| `PB_SUBSCRIBE` | `{ "tokenId": "...", "collection": "..." }`, only for the `/subscribe` endpoint. |
| `PB_CREATE` | `{ "collection": "posts", "action": "create", "record": { ... } }` |
| `PB_UPDATE` | `{ "collection": "posts", "action": "update", "record": { ... } }` |
| `PB_DELETE` | `{ "collection": "posts", "action": "delete", "record": { ... } }`, where `record` is the full snapshot before deletion. |

---

## Example (JavaScript, without the SDK)

```javascript
const PID = 'q9tylwaruigffwr';
const BASE_URL = 'http://localhost:5100';

// The token goes in the query string because EventSource does not support headers.
const sse = new EventSource(`${BASE_URL}/api/p/${PID}/realtime?token=${accessToken}`);

sse.addEventListener('PB_CONNECT', async (e) => {
  const { clientId } = JSON.parse(e.data);

  await fetch(`${BASE_URL}/api/p/${PID}/realtime`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + accessToken,
    },
    body: JSON.stringify({ clientId, subscriptions: ['messages/*'] }),
  });
});

for (const type of ['PB_CREATE', 'PB_UPDATE', 'PB_DELETE']) {
  sse.addEventListener(type, (e) => {
    const { collection, action, record } = JSON.parse(e.data);
    console.log(collection, action, record.id);
  });
}

sse.onerror = () => {
  // EventSource reconnects automatically. Once reconnected, PB_CONNECT is sent
  // again with a new clientId, and the handler above registers the topics again.
};
```

With the SDK, reconnection, topic re-registration and token refresh are handled automatically:

```ts
const unsubscribe = await bf.realtime.subscribe('messages/*', (event) => {
  console.log(event.action, event.record);
});
```

# Bruno WebSocket walkthrough

1. Start the backend with `pnpm docker:up --wait`. Use a dedicated development administrator. See [administrator setup](../README.md#авторизация).
2. In the Bruno desktop app, choose **Open Collection** and select `bruno-websocket`.
3. Copy `environments/Local.bru` to `environments/Private.bru`, fill in `email` and `password`, and select **Private** in Bruno. Set both `baseUrl` and `wsBaseUrl` if you use a different gateway address. Git ignores `Private.bru`.
4. Send **01 Login**. Its script saves the access token in a runtime variable.
5. Open **02 Watch WebSocket** and select the **Authenticate** message. Click **Connect** and then **Send** within 5 seconds. Expect `{"type":"ready","data":{}}`, followed by a `heartbeat` about every 15 seconds.
6. Keep the socket open and run **03–11** in order in other tabs. These requests clear the current cart, create a test product, place and cancel an order, and delete the test product.
7. Run **12 Logout**. The socket should close with code `1008`. To reconnect, log in again, connect, and resend **Authenticate**.
8. For a separate rejection check, open **13 Reject unauthenticated WebSocket**, connect, and send **Invalid token**. Expect close code `1008` without a `ready` message.

| Request | Expected message |
| --- | --- |
| Clear cart, add item, or update quantity | `cart.updated` with `data: {}` |
| Create order | `order.created` with `data: { "orderId": "..." }` and a separate `cart.updated` when the cart clears. Either may arrive first. |
| Cancel order | `order.cancelled` with `data: { "orderId": "..." }` |

Use **Get order** and **Get cart** to inspect the current state. The E2E suite also checks `order.paid` and `order.status-changed` using Kafka fixtures.

Open **02 Watch WebSocket** and **13 Reject unauthenticated WebSocket** in the
desktop app. For an HTTP-only check in the Collection Runner or CLI, select
**01 Login** and **03–12** in order.

[Bruno WebSocket collection examples](https://github.com/bruno-collections/web-sockets)

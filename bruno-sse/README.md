# Bruno SSE walkthrough

1. Start the backend from the repository root with `pnpm docker:up --wait`.
2. In Bruno, choose **Open Collection** and select this `bruno-sse` folder.
3. Create a dedicated test administrator using `pnpm admin:create` from the repository root with `ADMIN_EMAIL`, `ADMIN_NAME`, and `ADMIN_PASSWORD` set. For Docker, follow the [project instructions](../README.md#авторизация). No default administrator is created automatically.
4. Copy `environments/Local.bru` to `environments/Private.bru`. Set `email` and `password` in the copy to your administrator credentials, adjust `baseUrl` if needed, and select **Private** in Bruno. `Private.bru` is ignored by Git; `Local.bru` is a credential-free template. Do not commit passwords.
5. Send **01 Login**. Its script keeps the access token in a runtime variable.
6. Send **02 Watch SSE** and leave it running. Expect `ready`, then `heartbeat` about every 15 seconds.
7. In other request tabs, send **03–11** in order. These requests clear the current cart, create test data, place and cancel an order, and delete the test product. Product/order IDs are captured automatically.
8. Send **12 Logout** last to verify that the stream closes. **13 Reject unauthenticated SSE** independently checks HTTP 401.

The stream uses `Accept: text/event-stream` and disables its request timeout.
Bruno displays notifications in the response panel; use **Cancel** to stop it.
After expiry or logout, log in again and resend **Watch SSE** manually.

Expected events:

| Request | SSE event |
| --- | --- |
| Clear/add/update cart | `cart.updated` with `{}` |
| Create order | `order.created` with `{ "orderId": "..." }` and a separate `cart.updated` when the cart clears. Either may arrive first. |
| Cancel order | `order.cancelled` with `{ "orderId": "..." }` |

SSE notifications contain refresh hints, not full resources. Use **Get order** and
**Get cart** to inspect current data. Repeated events are harmless. Product CRUD
has no SSE feed in this release. Payment/shipping tests require a real captured
PayPal sandbox payment and are outside this walkthrough.

Run **02 Watch SSE** from its request tab to observe the open stream. For an HTTP-only
check in the Collection Runner or CLI, select **01 Login** and **03–13** in order.
Bruno CLI 4.4.0 waits on the open stream if **02 Watch SSE** is included. Use a
development account because the walkthrough clears its cart.

To verify user isolation, open a second copy of Watch SSE with a different user's
bearer token entered directly in its Authorization header. Changes made by your
first user should not appear in that stream.

References: [Bruno SSE](https://docs.usebruno.com/send-requests/REST/sse),
[script variables](https://docs.usebruno.com/testing/script/javascript-reference).

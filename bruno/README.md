# API testing with Bruno

| Collection | What it covers |
| --- | --- |
| `bruno` | 185 sequential HTTP requests that run without PayPal |
| `bruno-sse` | Manual SSE walkthrough with 13 requests |
| [bruno-websocket](../bruno-websocket/README.md) | Manual WebSocket walkthrough for carts and orders with 13 requests |
| `bruno-paypal` | 21 manual requests for payment, shipping, and refunds |

## Run the collection

1. From the repository root, run `pnpm docker:up --wait`. Compose waits for services and migrations to finish starting.
2. Create a dedicated test administrator. Set `ADMIN_EMAIL`, `ADMIN_NAME`, and `ADMIN_PASSWORD`, then run `pnpm admin:create` from the repository root. Create the account explicitly before running the collection. For Docker, see the [administrator setup instructions](../README.md#авторизация).
3. Copy `environments/Local.bru` to `environments/Private.bru`. Fill in the administrator's `email` and `password` and adjust `baseUrl` if needed. Git ignores `Private.bru`. Keep `Local.bru` as the credential-free template.
4. In Bruno, choose **Open Collection**, select the `bruno` folder, and choose the **Private** environment.
5. Run the full collection sequentially in the Collection Runner. Requests pass IDs and tokens to later steps.

To run the same collection from a terminal, use the [Bruno CLI](https://github.com/usebruno/bruno/blob/main/packages/bruno-cli/readme.md).

```sh
cd bruno
npx @usebruno/cli run --env Private
```

Include `/api/v1` in the base URL. Keep administrator credentials in the Git-ignored **Private** environment. Requests use `bru.setVar` to keep IDs, email addresses, and tokens in runtime variables. Keep real passwords out of Git.

## Coverage

| Folder | Checks |
| --- | --- |
| 01 Setup | Health check, administrator login, and registration of two separate users |
| 02 Authentication | Duplicate email, registration and login validation, rejected role assignment, email case handling, password-free profile responses, refresh token rotation, and rejected refresh token reuse |
| 03 Access control | Every protected HTTP route with a missing or malformed JWT, plus denied administrator operations for regular users |
| 04 Products | Public reads, CRUD, cache invalidation after updates, missing products, field types and bounds, excess decimal precision, zero prices, and defaults |
| 05 Cart | New and persisted carts, merged quantities, totals and rounding, stock checks, missing products, removal by setting quantity to zero, item deletion, and user isolation |
| 06 Orders | Empty carts, address validation, stock changes, order creation and stock reservation, order ownership, two cursor-based pages, status transitions, capture before payment, repeat cancellation, stock restoration, and public callbacks |
| 07 Cleanup | Cart clearing, product deletion and cache checks, logout for all created sessions, and rejection of revoked access and refresh tokens |

Every request checks the HTTP status. Error tests check `statusCode` and `message`. Key success cases also check the response body.

`pnpm test:e2e` verifies authorization, request validation, and order ownership
through the Gateway. It also checks stock reservation under contention, SSE,
and WebSocket. The main Bruno collection walks through authentication, products,
carts, and orders, with additional checks for refresh token rotation, product
cache invalidation, and pagination. The SSE and WebSocket collections let you
watch events on a live connection. The PayPal collection walks through Sandbox
buyer approval, payment, shipping, and refunds.

The main collection creates unique users, products, and orders. Cleanup clears the test cart, deletes products, and closes sessions. Order requests cancel the test orders. The API has no endpoints for deleting users or order history, so both remain after the run. If a run stops early, run **07 Cleanup** while the runtime variables are still available. The administrator's cart stays untouched.

## Order pagination

In **06 Orders**, steps 40–44 create a second order, fetch both pages, and cancel the second order. Run them after steps 1–39 so the first order and the runtime variables are available.

1. **List first orders page** sends `GET /orders/page?limit=1` and saves `nextCursor`.
2. **List next orders page** sends the saved cursor in the `cursor` query parameter. The response contains the older order and `nextCursor: null`.

## Limitations

The main collection covers HTTP routes and core business logic. Run the SSE walkthrough separately to observe the stream. Successful PayPal payment, capture, refund, and shipping scenarios require Sandbox and buyer approval. Testing JWT and refresh token expiry, infrastructure failures, concurrent transitions that return HTTP 409, and external PayPal errors requires a controlled environment or fault injection.

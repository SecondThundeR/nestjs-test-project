# Bruno PayPal Sandbox walkthrough

Start the backend and configure `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET` with your Sandbox credentials. By default, PayPal redirects the browser to the local Gateway at `/api/v1/orders/payment/return` or `/api/v1/orders/payment/cancel`. If your Gateway uses a different address, set the full URLs in `PAYPAL_RETURN_URL` and `PAYPAL_CANCEL_URL`. Update any existing callback URLs that omit `/v1`.

Create a dedicated test administrator. Set `ADMIN_EMAIL`, `ADMIN_NAME`, and `ADMIN_PASSWORD`, then run `pnpm admin:create` from the repository root. Create the account explicitly before starting the walkthrough. For Docker, see the [administrator setup instructions](../README.md#авторизация).

Copy `environments/Local.bru` to `environments/Private.bru`. Fill in the test administrator's `email` and `password` and adjust `baseUrl` if needed. Open `bruno-paypal` as a separate collection and select **Private**. Git ignores `Private.bru`. Keep passwords out of tracked files and use `Local.bru` as the credential-free template.

Run the requests in stages. Buyer approval happens in the browser, and shipping and refund are separate paths.

1. Run **01 Prepare** in order. Use the dedicated test account because this clears its cart.
2. Run **02 Payment / Start payment**. Open the `approveUrl` from the response and approve the purchase with a Sandbox buyer account.
3. Run the remaining **02 Payment** requests. If the return callback has already captured the payment, the capture request should still return the same order in `PAID`.
4. Choose **03 Shipping** to move the order from `PAID` to `SHIPPED` to `DELIVERED`, or **04 Refund alternative** to cancel and refund a paid order. To try both paths, repeat **01 Prepare** and **02 Payment** to create and pay for a fresh order for the refund.
5. Run **05 Cleanup** after the selected path. Cleanup deletes the test product. Stock used by a delivered order stays deducted.

Before releasing payment flow changes, run the refund path after buyer approval. After capture, expect `PAID` and a populated `captureId`. Repeating capture should return the same order in `PAID`. After cancellation, expect `CANCELLED` and restored stock. In the Sandbox merchant dashboard, confirm that exactly one refund exists for the capture after both cancellation attempts. Record the refund status, including `PENDING` if PayPal is still processing it.

`pnpm run test:paypal:sandbox` checks adapter authentication and order creation against Sandbox. Set `PAYPAL_SANDBOX_CLIENT_ID` and `PAYPAL_SANDBOX_CLIENT_SECRET` in the environment before running it. Vitest skips the check if credentials are missing. With credentials set, authentication or request failures fail the test. Use the manual walkthrough above to verify buyer approval, capture, and refund.

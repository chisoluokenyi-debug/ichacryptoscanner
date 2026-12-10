# ICHA Crypto Scanner

A read-only spot-market arbitrage comparison dashboard for Binance, Bybit and OKX. It compares public best bid/ask and visible order-book depth, estimates two-sided trading fees, and displays opportunities for manual review.

## Safety and scope
- No exchange API keys are required.
- No orders are placed and no withdrawals/transfers are initiated.
- Estimates exclude withdrawal/network fees, taxes, latency, changing prices and exchange-specific fee discounts.
- Fee input is a user-supplied estimate. Verify fees in each exchange account.
- A visible spread is not guaranteed profit. Paper-test before risking funds.

## Run locally
Requires Node.js 18+.

```bash
npm install
npm start
```
Open http://localhost:3000

## Deploy on Render
Create a Render Web Service connected to this repository:
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Region: Singapore
- Plan: Free for initial testing

The first version does not require a database. It fetches public market data on demand, so it does not need persistent background scanning. A free Render service may sleep when idle.

## Supported symbols
Enter a USDT spot pair such as `BTCUSDT`, `ETHUSDT`, or `SOLUSDT`.

## Customer exchange connections
- Customers connect their own Bybit account from the signed-in dashboard.
- The server verifies Bybit API-key metadata using the authenticated V5 API endpoint; it does not place orders or transfer funds.
- API key and secret are encrypted server-side with AES-256-GCM before storage in Supabase. The encryption key must be a 32-byte hexadecimal `EXCHANGE_ENCRYPTION_KEY` Render secret.
- Use a dedicated system-generated HMAC API key. Keep withdrawal and all transfer permissions disabled. Enable only the minimum trading permission needed later.
- Exchange credentials are scoped to the authenticated customer. Never return decrypted credentials to the browser or log them.
- This connection feature is not live trading. Real order execution remains unimplemented and must be separately designed, tested, and explicitly enabled.

## Database
A separate Render Postgres instance was provisioned for this project, but this MVP does not yet write to it. Do not put database credentials in source control. Add the Render `DATABASE_URL` as a secret environment variable only when persistent scan history or user accounts are implemented.
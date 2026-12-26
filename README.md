<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://app.obibajk.com/brand/obiba-logo-light.png">
  <img src="https://app.obibajk.com/brand/obiba-logo.png" alt="Obiba" width="176">
</picture>

**One dollar account for Africa. Public when you want it, confidential when you need it.**

Obiba gives people and businesses a USDC account they control. Add money from any major network, pay anyone by @tag, run payroll, and cash out where you live. Payments can be confidential, so a salary, a balance or a supplier price is not published to the world.

Obiba runs on three networks, and the customer never has to choose one: **NEAR** for accounts, everyday payments and swaps, and **Stellar** and **Starknet** for confidential balances and payments.

This repository is the Obiba backend. The web app is at [app.obibajk.com](https://app.obibajk.com).

```mermaid
flowchart LR
    A["USDC, USDT, SOL, XLM<br/>from other networks"] --> I["Swap and route"]
    I --> O["Obiba account"]
    O --> P["Public balance<br/>NEAR"]
    O --> V["Confidential balance<br/>Stellar and Starknet"]
    P --> T["Transfers, checkout,<br/>bills and cash out"]
    V --> S["Confidential transfers<br/>and requests"]
    B["Business treasury"] --> R["Payroll"]
    R --> P
    R --> V
    classDef brand fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class I,V brand;
```

## Capabilities

| Capability | Description |
| --- | --- |
| Deposits | USDC on NEAR, Stellar and Starknet, or USDT, USDC, SOL and XLM from Tron, BNB Chain, Base, Arbitrum, Solana and Stellar, swapped to USDC on arrival |
| Confidential | Hold, send, request and receive with the amount hidden from public explorers |
| Payroll | Pay a team once or on a schedule, publicly or confidentially, with approvals built in |
| Swaps | Tokens are converted on the way in and on the way out. The customer always sees dollars |
| Transfers | To any Obiba customer by name or phone number, or to any NEAR account, with network fees sponsored |
| Requests | Ask anyone for money. The person asking chooses confidential or public, or leaves it to the payer |
| Remittance | To mobile money and bank accounts in Ghana, Kenya and Nigeria, and to bank accounts in South Africa |
| Mobile money | Cash out to MTN, Telecel and AT |
| Bank payouts | Cash out to GCB, Ecobank, Stanbic, Absa and Fidelity |
| Airtime and data | MTN, Telecel and AT |
| Bills | ECG prepaid electricity, Ghana Water, DStv and GOtv |
| Checkout | Pay a business by QR code, payment link or 6-character code. Prices are set in cedis, the rate is locked for 10 minutes, and the customer pays no fee |
| Business accounts | Payment links, QR codes, refunds, daily settlement statements, API keys and signed webhooks |
| Withdrawals | To wallets on NEAR, Stellar, Starknet, Base, Arbitrum, Ethereum and Solana, combining several balances into one payment |

Mobile money, bank, remittance and bill payments currently run on a pilot rail pending provider integrations. Business checkout settlement is being integrated on NEAR testnet.

## Confidential payments

Public blockchains publish every balance and every payment. Obiba Confidential keeps them out of view while the network still proves that every payment is valid.

| | Stellar | Starknet |
| --- | --- | --- |
| How it works | Encrypted balances in a Soroban contract | Private notes in a STRK20 pool |
| Proof | Zero-knowledge proof made on the customer's device and verified on Stellar | Proof generated for the transfer and verified by Starknet |
| Hidden on explorers | Balance and amount sent | Balance, amount, sender and receiver inside the pool |
| Visible on explorers | Money entering and leaving | Money entering and leaving |
| Who can spend | Only the customer | Only the customer's passkey |
| Fees | Paid by Obiba | Paid by Obiba |

Both networks sit behind one balance. Obiba picks the route; the customer sees an amount, a person and a button.

**Paying someone who has no confidential account yet.** The sender does not have to wait or explain anything:

```mermaid
sequenceDiagram
    participant S as Sender
    participant O as Obiba
    participant R as Receiver
    participant N as Network
    S->>O: Send $20 to @kofi
    Note over S: Nothing leaves the balance yet
    O->>R: You have money waiting
    R->>N: Accept with one passkey tap
    Note over R: Their own account and keys, never the sender's
    O->>S: They are ready
    S->>N: Approve, and the money moves
    N-->>R: Received
```

The account is opened by the receiver, with keys only the receiver holds. The sender cannot open it for them, reach into it, or pay a different person or amount than the one promised.

## Payroll

Payroll runs from the business treasury and pays people into the Obiba account they already use.

```mermaid
flowchart LR
    D["Draft"] --> C["Prepare"]
    C --> A["Approvers sign<br/>with a passkey"]
    A --> F["Funds checked"]
    F --> P["Paid publicly"]
    F --> V["Paid confidentially"]
    P --> E["Payslip in the<br/>employee's account"]
    V --> E
    classDef brand fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class A,V brand;
```

| Feature | Description |
| --- | --- |
| Approvals | The business sets how many people must approve. An approval is tied to the exact list of people and amounts, so any edit needs a new one |
| Schedules | Approve once, then pay on every pay date. Changing the team or an amount stops the schedule until it is approved again |
| Confidential pay | Salaries reach each employee without appearing on a public explorer. A payment is never switched to public silently |
| Employee view | Each person sees their own pay, and nobody else's |

## Swaps and routing

Customers bring what they have and receive what they need. Conversion happens inside the deposit or withdrawal, with the price shown first.

| Route | How it settles |
| --- | --- |
| Deposit another token | USDT, SOL or XLM is swapped to USDC through intent-based routes and credited once USDC arrives |
| Withdraw to another network | One balance or several are combined into a single payment to the chosen wallet |
| Move USDC between networks | Native USDC is burned and minted across networks, with no wrapped tokens |

Every quote is signature-checked and has a minimum output. If a swap cannot be completed, the money is returned instead of being left in between.

## Pay and checkout

A customer can pay a business from their Obiba balance, or from any NEAR wallet without an Obiba account. Before approving, the customer sees the verified business, the order, the price in cedis, the rate, the USDC amount and how long the quote is held.

```mermaid
sequenceDiagram
    participant C as Customer
    participant P as Obiba checkout
    participant A as Obiba API
    participant R as Checkout relay
    participant S as Payment settlement
    participant B as Business account
    C->>P: Scan QR, open link or enter code
    P->>A: Load checkout and quote
    A-->>P: Business, order, rate, USDC total
    C->>P: Approve on device
    P->>A: Signed transfer to relay
    A->>R: Transfer confirmed on NEAR
    R->>S: Pay with signed payment terms
    S->>B: Business share, same transaction
    S-->>A: Signed webhook
    A->>A: Verify payment independently
    A-->>C: Receipt
```

| Step | Guarantee |
| --- | --- |
| Quote | Rate held for 10 minutes. An expired quote must be refreshed and confirmed again |
| Payment terms | Business, payout account, amount, fee and payer are signed and checked on chain |
| Duplicate protection | Each order reference can be paid once, and each signed payment settles once |
| Failure | If settlement is rejected or the quote lapses, the relay returns the funds to the customer |
| Confirmation | A webhook is never trusted alone. The API confirms the payment before marking it paid |

Customers paying from another NEAR wallet approve one transfer in their wallet, and it settles through the same contract.

## Businesses

Any Obiba customer can open a business account. Payments settle to the business's own Obiba account in the same transaction the customer pays, with no payout delay.

Payment links can be open to anyone or restricted to one Obiba customer. Pass the selected customer's `payerAccount` to `createInvoice` to create a restricted link. The API resolves that account to an active Obiba user and keeps the user and account binding immutable. The customer must sign in with the matching account; external-wallet and cross-chain payments are unavailable for that link. Omitting `payerAccount` preserves an open link.

Restricted invoices use the `obiba-invoice/v2` signature format, which includes the payer account. The payment contract refunds transfers from other accounts, and the account contract checks the payer before sending funds. Existing open invoices retain the v1 format. Both contracts must advertise payer-binding support before the API issues a restricted invoice. Business payment links, checkouts, payments, refunds and settlement records are served by the commerce API (`publicCheckout`, `createPaymentLink`, `payCheckout`, `refundCheckoutPayment`).

```mermaid
flowchart LR
    S["Sign up on Obiba"] --> E["Enable business payments<br/>verified business profile"]
    E --> B["Business payout setup<br/>payout account = Obiba account"]
    B --> L["Payment link, QR or code"]
    B --> X["Checkout from the<br/>business's own server"]
    L --> P["Customer pays<br/>Obiba balance or NEAR wallet"]
    X --> P
    P --> T["Settled to the business<br/>in the same transaction"]
    T --> D["Payments, refunds<br/>and daily statements"]
    T --> H["Signed webhook<br/>to the business"]
    classDef settle fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class B,T settle;
```

| Feature | Description |
| --- | --- |
| Payment links | Fixed amount in cedis, order reference, expiry, branded QR code and 6-character code |
| Payments | Searchable history with status, rate, fee and settlement for every payment |
| Refunds | Full or partial, returned to the customer's balance or wallet and shown on their receipt |
| Settlements | Daily totals of gross, fees, refunds and net, with CSV export |
| Developers | Publishable and secret API keys, checkout sessions from the business's server, signed webhooks |

| Fees | |
| --- | --- |
| Customer | None |
| Business | 1% of each payment, deducted at settlement. Not returned on refunds |

## NEAR Intents

Most cross-chain swaps use NEAR Intents through the 1Click API. Obiba verifies each step independently, and a customer's balance changes only when the transfer is confirmed on NEAR. 1Click operates on NEAR mainnet; the hosted app currently runs on NEAR testnet.

```mermaid
sequenceDiagram
    participant C as Customer
    participant A as Obiba API
    participant I as NEAR Intents
    participant N as NEAR
    participant L as Ledger
    C->>A: Start deposit
    A->>I: Request quote
    I-->>A: Signed quote
    A->>A: Verify signature and quoted terms
    A-->>C: Deposit address
    C->>I: Transfer on origin chain
    I->>N: Deliver USDC to customer account
    N-->>L: Finalized transfer indexed
    L-->>C: Balance credited
```

| Stage | Verification |
| --- | --- |
| Quote | The quote signature is checked, and every signed field must match the request |
| Deposit | Credited only when the indexer reads a matching transfer on NEAR |
| Withdrawal | Completed only after the transfer is verified on the destination chain, with 10 confirmations |
| Exceptions | Short deliveries and unmatched transfers are held for review |

## Architecture

```mermaid
flowchart TB
    App["Web app<br/>keys and passkeys"] --> API["API"]
    API --> DB[("PostgreSQL<br/>ledger and outbox")]
    API --> G["Guardian"]
    DB --> W["Worker"]
    W --> N["NEAR"]
    W <--> I["Swaps and routing"]
    API --> C["Confidential service"]
    C --> S["Stellar"]
    C --> K["Starknet"]
    G -.-> N
    N --> X["Indexers"]
    S --> X
    K --> X
    X --> DB
    classDef brand fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class C,I brand;
```

| Service | Responsibility |
| --- | --- |
| `api` | GraphQL API, restricted to allow-listed operations. Prepares payments for signing on the customer's device, serves checkout sessions to businesses and receives settlement webhooks |
| `worker` | Relays signed transactions, provisions accounts, tracks deposits, swaps and withdrawals, runs the checkout relay, sends customer email |
| `indexer` | Streams finalized NEAR blocks into the double-entry ledger |
| `guardian` | Independent service that co-signs payments above the account limit |
| `confidential` | Relays confidential payments and payroll on Stellar, follows contract events and watches for anything out of line |
| `starknet` | Prepares, checks and submits confidential payments on Starknet, sponsors gas and recovers interrupted submissions |
| `admin`, `ops` | Staff API and operations console |

## Networks

| Network | What Obiba uses it for |
| --- | --- |
| NEAR | Named accounts, everyday payments, checkout settlement, spending limits and intent-based swaps |
| Stellar | Confidential token on Soroban with proofs verified on chain, confidential payroll, USDC deposits and withdrawals |
| Starknet | STRK20 confidential balances and transfers, passkey accounts, short-lived session keys, USDC deposits and withdrawals |

A new network is added behind the same interface: provision, add, send, withdraw, read. Product code, balances and history do not change.

## NEAR integration

| Feature | Use in Obiba |
| --- | --- |
| NEAR Intents | Cross-chain deposits and withdrawals |
| Global contracts | One `obiba-account` deployment shared by every customer, at about 0.009 NEAR per new account |
| Delegate actions | Customers sign payments, and Obiba pays the network fees |
| Function-call keys | Device keys can only call the customer's own account |
| Named accounts | Readable account names under the Obiba namespace |

## Security

Obiba is built so that no single key, service or person can move a customer's money.

**Only you can spend**

| Protection | What it means |
| --- | --- |
| Passkeys | Outgoing payments are approved with a fingerprint, face or screen lock. A stolen password alone cannot move money |
| Keys stay with the customer | Signing keys are created on the device. Backups are encrypted with a secret only the customer's passkey can produce |
| What you see is what you sign | The device rebuilds each confidential Starknet transaction and checks the account, the amount and the action before it signs. A mismatch is refused |
| Session keys expire in minutes | One tap can cover a multi-step payment. The temporary key is bound to one action, one amount limit and one recipient, and the chain rejects anything else |
| Reading is not spending | The key that reads a confidential balance cannot move it |

**Money cannot go missing**

| Protection | What it means |
| --- | --- |
| Double-entry ledger | Every movement has two sides, and the database refuses entries that do not balance |
| Proof before credit | A deposit counts only after it is read from the chain. Webhooks and partner messages are never trusted alone |
| Continuous reconciliation | The ledger is compared with the chain. An account that does not match has outgoing payments paused |
| Exactly once | Every payment carries a unique key, so a retry, a crash or a double tap cannot pay twice |
| Stuck money comes back | An interrupted swap, deposit or transfer is finished or returned, and the customer sees which |

**Contained by design**

| Protection | What it means |
| --- | --- |
| Limits in the contract | Spending limits are enforced on chain. Larger payments need the guardian's co-signature, and the guardian cannot move money alone |
| Checked twice before broadcast | Confidential transactions are decoded and compared with a strict policy. An unexpected action, token, recipient or amount stops the payment |
| Independent sources | Critical Starknet chain state must agree across separate nodes before Obiba acts on it |
| Least privilege | Each service has its own database role, with row-level security between customers |
| Two people for sensitive actions | One member of staff cannot approve a sensitive change alone |
| Slow recovery, fast cancel | Account recovery waits 48 hours, and an existing device can cancel it at any time |

**Private from the world, accountable where it matters.** Confidential balances are hidden from public view, not from the rules. Deposits into Starknet confidential balances are screened, each confidential account has an auditor, and money entering or leaving stays visible on chain.

To report a vulnerability, email [hello@obibajk.com](mailto:hello@obibajk.com). Please do not open a public issue.

<details>
<summary>Repository structure</summary>

| Path | Contents |
| --- | --- |
| `apps/api` | NestJS and GraphQL API |
| `apps/worker` | Background jobs, relayer and email |
| `apps/indexer` | Block stream and ledger settlement |
| `apps/guardian` | Co-signing service |
| `apps/admin`, `apps/ops` | Staff API and console |
| `packages/domain` | Encodings, state machines and shared types |
| `packages/db` | Migrations and ledger |
| `packages/near` | RPC, signing and event extraction |
| `packages/intents` | Swaps, routing, withdrawals, consolidation and the confidential provider interface |
| `packages/confidential` | Confidential payments and payroll on Stellar |
| `packages/starknet` | Starknet accounts, STRK20 confidential payments and transaction policy |

</details>

<details>
<summary>Build</summary>

Requires Node 22 and pnpm 10.

```bash
pnpm install
pnpm build
```

</details>

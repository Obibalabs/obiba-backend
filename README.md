<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://app.obibajk.com/brand/obiba-logo-light.png">
  <img src="https://app.obibajk.com/brand/obiba-logo.png" alt="Obiba" width="176">
</picture>

**One dollar account for the world. Public when you want it, private when you need it.**

Obiba gives people and businesses anywhere a USDC account they control. Save privately, pay anyone by @tag, and run payroll for a team in any country. A salary, a balance or a supplier price does not have to be published to the world.

Obiba is chain agnostic. Networks such as Starknet, Stellar, NEAR and the major EVM chains sit behind one account, and the customer never has to choose one.

This repository is the Obiba backend. The web app is at [app.obibajk.com](https://app.obibajk.com) and runs on test networks today, with private savings on Starknet Sepolia.

```mermaid
flowchart LR
    A["USDC, USDT, SOL, XLM<br/>from any supported network"] --> I["Swap and route"]
    I --> O["One Obiba account<br/>one @tag"]
    O --> V["Private savings"]
    O --> P["Everyday balance"]
    V --> S["Private transfers<br/>and requests"]
    P --> T["Transfers, checkout<br/>and withdrawals"]
    B["Business treasury"] --> R["Global payroll"]
    R --> V
    R --> P
    classDef brand fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class V,R brand;
```

## At a glance

| | |
| --- | --- |
| **Private savings** | Hold, send, request and receive USDC with the balance and amount hidden from public explorers |
| **Global payroll** | Pay a team in any country, once or on a schedule, publicly or confidentially, with approvals built in |
| **Payment identity** | One @tag to be paid on any network. The account, not a wallet address, is who you are |
| **Viewing keys** | Reading and spending are separate, so a balance can be reviewed without anyone gaining control of it |
| **Passkeys** | Approve with a fingerprint, face or screen lock. No seed phrase, and no gas to buy |
| **Any token in, any network out** | Deposits become USDC on arrival. Withdrawals combine several balances into one payment |

## Private savings on Starknet

Savings are held as private notes in a [STRK20](https://github.com/starkware-libs/starknet-privacy) pool on Starknet Sepolia. Money entering and leaving is public. What a customer holds, and how much they send to another Obiba customer, is not. The sending account's address is public, and so is the receiving account's address when a private channel is first opened to it.

```mermaid
sequenceDiagram
    participant C as Customer
    participant O as Obiba
    participant P as STRK20 pool
    participant E as Public explorer
    C->>O: Save $2
    O->>P: Shield, approved by passkey
    P-->>E: $2 in, visible
    C->>O: Send $0.50 to @kofi
    O->>P: Private transfer, approved by passkey
    P-->>E: Proof and account addresses. No amount
    C->>O: Withdraw $1
    O->>P: Unshield, approved by passkey
    P-->>E: $1 out, visible
```

### What works on Sepolia

| Step | What the customer does | Status |
| --- | --- | --- |
| Open an account | Adds a passkey. Obiba deploys the account and pays the gas | Working |
| Save | Sends USDC from a Starknet wallet or from another network | Working |
| Send privately | Enters a @tag and an amount | Working |
| Receive with no private account yet | Taps Accept once | Working |
| Request money | Chooses private or public, or leaves it to the payer | Working |
| Withdraw | Sends to a wallet on Starknet or another network | Working |

### Check it yourself

These transactions were made through the Obiba app flow and are accepted on L1.

| Step | Transaction | Public USDC movement |
| --- | --- | --- |
| Save $2.00 | [`0x7a23729b…6c1901`](https://sepolia.voyager.online/tx/0x7a23729b9a1b9c574505f20c39f4d5da9f1b14a969bc792ad86e68d996c1901) | Into the pool |
| Save $1.00 | [`0x39ddef85…364304`](https://sepolia.voyager.online/tx/0x39ddef851e4f7fd85e6c7e070b2780dfc685c9e9d18aa8e49034ce6de364304) | Into the pool |
| Receiver accepts with one tap | [`0x65740085…18a77b`](https://sepolia.voyager.online/tx/0x657400853433e9157b8b3be24ce630473e64e7b55412c386abbfea08d18a77b) | None |
| Send $0.50 privately (made before the amount was removed from the approval, so it can still be read there) | [`0x709de2be…30c6b5`](https://sepolia.voyager.online/tx/0x709de2be1c67c561c0c731fd2ba34d075a99849b23fe996aecc2edd6430c6b5) | None |

An earlier run of the same pool covers withdrawal: [`0x63aad079…f9860e`](https://sepolia.voyager.online/tx/0x63aad07982a38bc59dd5d7d9a847b87471adf501f392c2fa167933cd1f9860e).

| Contract | Address |
| --- | --- |
| Obiba STRK20 pool | [`0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd`](https://sepolia.voyager.online/contract/0x15f6ee7675ebdcc3fec295d44497733dadd3b98f93b17a056d2d363c286f4dd) |
| Pool class, the official STRK20 class | [`0x6d163f2b27df0f53c5b0d019366261ba8034af1bef949dee920a60fe58bcf83`](https://sepolia.voyager.online/class/0x6d163f2b27df0f53c5b0d019366261ba8034af1bef949dee920a60fe58bcf83) |
| Asset | Circle native USDC |

The pool contract is StarkWare's. Obiba built what surrounds it: passkey accounts, session keys, note discovery, transaction policy, gas sponsorship, recovery and the ledger. The Cairo contracts for accounts and admission are in [obiba-starknet-confidential_v2](https://github.com/Obibalabs/obiba-starknet-confidential_v2).

### Viewing keys and compliance

Private does not mean unaccountable. Each part of the system sees only what it needs.

| Who | Can see | Can spend |
| --- | --- | --- |
| The public | Money entering and leaving the pool, and the addresses of accounts that use it | No |
| Customer | Their own balance and history | Yes, with their passkey |
| Obiba | Balances of customers whose viewing key is shared to run the service | No |
| Pool auditor | Accounts in the pool, through a viewing key encrypted to the auditor at registration | No |

- **Created on the device.** The viewing key is generated there and backed up under a secret only the customer's passkey can produce.
- **Shared by choice.** The key is held in memory for a limited time. It is stored, encrypted, only if the customer turns on background updates.
- **Screened at the door.** The pool accepts a deposit only with a signed screening approval for that depositor.
- **Checked before signing.** Every transaction is decoded and compared with the approved action, account and amount. The device checks it again.

**Tested on Sepolia.** Starting with only the auditor key and public chain data, the audit command opened the two accounts from the transactions above:

| Account | Balance read by the auditor | Expected | Spend approval signed by the auditor |
| --- | --- | --- | --- |
| Receiver [`0x2a69e830…9a9214`](https://sepolia.voyager.online/contract/0x2a69e83024ed3fa051f15bfc34304287e54f38185879d7395c4cee0929a9214) | $0.50 | $0.50 received | Refused by the account |
| Sender [`0x75215c40…951c9a`](https://sepolia.voyager.online/contract/0x75215c40bc005d3ff0ff99bc3fc9775b71a1e58e9143e8b31955cc916951c9a) | $2.50 | $3.00 saved, $0.50 sent | Refused by the account |

The command is `packages/starknet/strk20-runtime/audit.mjs`.

## Payment identity

A wallet address says nothing about a person and changes on every network. Obiba makes the account the identity.

| | |
| --- | --- |
| One @tag | Pay, request or run payroll to `@kofi`. Obiba finds the right account on the right network |
| Same person everywhere | Public and private accounts on every network belong to one customer, with one history |
| The payer chooses privacy | A private payment is never switched to public silently |
| No account needed first | Money waits with the sender until the receiver opens an account with their own keys |

**Next:** customers share proof of their payment history, such as steady income or on-time payments, with a lender or landlord they choose, for a limited time and without revealing every transaction.

## Private payments between people

Paying someone who has no private account yet takes one tap from them:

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

Payroll is global. A business funds one treasury in USDC and pays people in any country into the Obiba account they already use, with no local bank needed on either side.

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
| Deposit another token | USDT, SOL or XLM is swapped to USDC and credited once the USDC arrives |
| Withdraw to another network | One balance or several are combined into a single payment to the chosen wallet |
| Move USDC between networks | Native USDC is burned and minted across networks, with no wrapped tokens |

| Check | Rule |
| --- | --- |
| Quote | The signature and every quoted term are verified, and each quote has a minimum output |
| Deposit | Credited only after the transfer is read from the destination network |
| Withdrawal | Completed only after the payment is verified on the network it was sent to |
| Exceptions | Money that cannot be swapped is returned. Unmatched transfers are held for review |

## Networks

No network is the backbone. Each one is a provider behind the same interface: provision, add, send, withdraw, read.

| Network | What Obiba uses it for |
| --- | --- |
| Starknet | STRK20 private savings and transfers, passkey accounts, short-lived session keys, sponsored gas |
| Stellar | Confidential balances and payroll, with zero-knowledge proofs made on the device and verified on chain |
| NEAR | Everyday balance, checkout settlement and intent-based swaps |
| EVM networks and Solana | Deposits and withdrawals |

Adding a network does not change the product, the balance or the history a customer sees.

## Checkout and business accounts

Any customer can open a business account and take payments by link, QR code, 6-character code or API.

| Feature | Description |
| --- | --- |
| Pay | From an Obiba balance or a supported external wallet. The customer sees the business, the order, the rate and the total first, and pays no fee |
| Quote | The rate is held for 10 minutes. An expired quote must be confirmed again |
| Settle | The business is paid in the same transaction, with no payout delay |
| Refund | Full or partial, back to the customer's balance or wallet |
| Restrict | A link can be open to anyone or bound to one Obiba customer, enforced on chain |
| Report | Payment history, daily totals and CSV export |
| Integrate | Publishable and secret API keys, checkout sessions and signed webhooks. A webhook is never trusted alone |

Businesses pay 1% of each payment, deducted at settlement.

## Local rails

The account works worldwide. Local ways to cash out and spend are added market by market on top of it, starting with mobile money, bank payouts, airtime and bills in Ghana, and remittance to Kenya, Nigeria and South Africa. These run on a pilot rail pending provider integrations.

## Architecture

```mermaid
flowchart TB
    App["Web app<br/>keys and passkeys"] --> API["API"]
    API --> DB[("PostgreSQL<br/>ledger and outbox")]
    API --> G["Guardian"]
    DB --> W["Worker"]
    API --> C["Private payment services"]
    C --> K["Starknet"]
    C --> S["Stellar"]
    W --> N["Other networks"]
    W <--> I["Swaps and routing"]
    K --> X["Indexers"]
    S --> X
    N --> X
    X --> DB
    classDef brand fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class C,I brand;
```

| Service | Responsibility |
| --- | --- |
| `api` | GraphQL API, restricted to allow-listed operations. Prepares payments for approval on the customer's device |
| `starknet` | Prepares, proves, checks and submits private payments on Starknet, sponsors gas and recovers interrupted submissions |
| `confidential` | Relays confidential payments and payroll on Stellar, and watches contract events |
| `worker` | Submits signed transactions, opens accounts, tracks deposits, swaps and withdrawals, and sends email |
| `indexer` | Reads finalized blocks into the double-entry ledger |
| `guardian` | Independent service that co-signs payments above the account limit |
| `admin`, `ops` | Staff API and operations console |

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

**Private from the world, accountable where it matters.** Confidential balances are hidden from public view, not from the rules. Deposits into Starknet confidential balances are screened, each private account registers with the pool auditor, and money entering or leaving stays visible on chain.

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

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/ops/public/brand/obiba-logo-light.png">
  <img src="apps/ops/public/brand/obiba-logo.png" alt="Obiba" width="176">
</picture>

**The private dollar account for people and businesses. Get paid by @tag, run payroll in private, and earn on what you keep. Built on NEAR mainnet with Confidential Intents and BNB Chain.**

On a public chain, a salary, a payroll and a savings balance are open to anyone who knows the address. Earning yield makes it worse: the position shows how much you hold, when you add to it and when you take it out.

Obiba is one dollar account where that stays private. People are paid to a @tag, businesses pay whole teams confidentially, and savings earn without a public balance.

With Obiba Earn, a customer adds USDT or USDC from BNB Chain, holds it in a confidential balance that earns yield, and withdraws to BNB Chain when they want. They approve with a fingerprint or face. There is no bridge to use, no vault to choose and no new wallet to install.

**BNB Chain Privacy Hackathon.** NEAR Intents track: confidential DeFi, inside a complete account for payments, payroll and business. Web app: [app.obibajk.com](https://app.obibajk.com)

```mermaid
flowchart LR
    A["USDT or USDC<br/>on BNB Chain"] -->|"one intent"| B["Confidential balance<br/>earning yield"]
    B -->|"one signed intent"| C["USDT or USDC<br/>on BNB Chain"]
    K["Customer's passkey"] -.->|"unlocks the signing key"| B
    classDef brand fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class B brand;
```

## Live on NEAR mainnet

Obiba's contracts are deployed on NEAR mainnet and hold no access keys, so their code changes only through governance.

| Contract | What it does |
| --- | --- |
| [`pay.obibajk.near`](https://nearblocks.io/address/pay.obibajk.near) | Settles checkout payments against a signed invoice |
| [`treasury.obibajk.near`](https://nearblocks.io/address/treasury.obibajk.near) | Holds business funds and releases payroll only after the required approvals |
| [`governance.obibajk.near`](https://nearblocks.io/address/governance.obibajk.near) | Needs two of three signers for any change to the contracts |

Each customer has their own account on NEAR, controlled by their passkey. The source is in [obiba-near-contracts](https://github.com/Obibalabs/obiba-near-contracts).

## Why it matters

| Today | With Obiba Earn |
| --- | --- |
| Earning yield exposes the balance behind it | The position is held in NEAR's confidential shard, not in the customer's public wallet |
| Swap, bridge, deposit and stake are separate steps | One intent goes from BNB Chain straight into the earning balance |
| Private accounts depend on a seed phrase and a new wallet | A passkey approves, and recovery words bring the same account back |
| Private money is another app to manage | It is part of the savings account the customer already has |

It is for people whose savings are nobody else's business: a freelancer paid in stablecoins, a family putting money aside, a trader whose customers know their wallet address.

## One account: get paid, pay a team, earn

```mermaid
flowchart LR
    B["Business treasury"] -->|"confidential payroll"| T["@ama<br/>one Obiba account"]
    F["Friends and customers"] -->|"pay @ama"| T
    X["USDT or USDC<br/>on BNB Chain"] --> E["Confidential Earn"]
    T --- E
    E --> W["Withdraw to<br/>BNB Chain"]
    classDef brand fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class T,E brand;
```

| | What the customer does | What stays private |
| --- | --- | --- |
| **@tag** | Pays or requests money from `@ama`. No address and no network to choose | A confidential payment keeps its amount off public explorers |
| **Payroll** | Pays a team in any country, once or on a schedule, after the right people approve | Each employee sees only their own pay |
| **Confidential payroll** | Chooses confidential for the whole run. It is never switched to public silently | Salary amounts do not appear on a public explorer |
| **Earn** | Adds USDT or USDC from BNB Chain and withdraws there | The balance and the yield while it earns |

A salary is the most sensitive payment most people receive, and savings are where it ends up. Protecting one and publishing the other protects neither.

**Next:** move a confidential salary into Earn without leaving the account, let a business treasury earn between pay days and redeem for payroll, and offer more NEAR Intents Earn assets beside the first vault.

## How Earn works

```mermaid
sequenceDiagram
    participant C as Customer's device
    participant O as Obiba
    participant N as NEAR Intents
    participant B as BNB Chain
    C->>O: Add $20 USDT
    O->>N: Quote into a confidential balance
    N-->>O: Signed quote
    Note over O: Verify the signature and every term
    C->>B: Send USDT to the quoted address
    B-->>N: Deposit seen, swapped to the earning asset
    O->>N: Read the confidential balance
    Note over O: Complete only when the balance shows it
    C->>O: Withdraw to a BNB Chain address
    O->>N: Quote and generate the intent
    Note over O: Decode the intent. Refuse anything unexpected
    C->>C: Passkey unlocks the key, device signs
    O->>N: Submit the signed intent
    N->>B: Pay USDT
    Note over O: Complete only when the BNB Chain receipt matches
```

Yield comes from the Gauntlet USDC Prime vault on Base, held as `gtUSDCp`. NEAR Intents moves the money in and out, so the customer never touches Base.

## How Obiba uses Confidential Intents

| NEAR Intents call | What Obiba does with it |
| --- | --- |
| `POST /v0/quote` | Uses `CONFIDENTIAL_INTENTS` as the recipient when adding, and as the source and refund destination when withdrawing |
| `POST /v0/auth/authenticate` | Opens a short session with the customer's own key. The access token stays in server memory |
| `GET /v0/account/balances` | Reads the confidential balance, and proves that a deposit arrived |
| `POST /v0/generate-intent` | Produces the withdrawal intent for the device to sign as `raw_ed25519` |
| `POST /v0/submit-intent` | Sends the exact bytes that were checked and signed |
| `GET /v0/status` | Tracks progress. It is never accepted as proof of payment |

Confidentiality is not an option bolted onto a swap. The balance, the yield and the withdrawal all depend on it.

## What the design adds

**A confidential account you can recover**

Each customer has a separate Ed25519 key for NEAR Intents, created on their device. Their passkey locks it, and an encrypted copy is sealed to their Recovery Kit of 24 words.

```mermaid
flowchart LR
    K["Intents key<br/>created on the device"] --> P["Copy locked by<br/>the passkey"]
    K --> R["Copy sealed to<br/>the Recovery Kit"]
    P --> U["Daily use<br/>fingerprint or face"]
    R --> L["Lost phone<br/>24 words"]
    L --> S["Same key, same account,<br/>same balance"]
    classDef brand fill:#006ee6,stroke:#005bb5,color:#ffffff;
    class K,S brand;
```

- Obiba stores only encrypted copies and has no key that opens them. Either a passkey or the 24 words restores the account.
- The first deposit is refused until both copies are saved.
- The last working copy cannot be deleted while there is money or an unfinished operation.

**An intent is read before it is signed**

A generated intent is untrusted input. Obiba decodes it and refuses to pass it to the customer unless all of these hold:

| Checked | Must be |
| --- | --- |
| Contract and signer | The confidential contract, and the key registered to this customer |
| Action | Exactly one transfer, with no extra fields or intents |
| Token, amount and receiver | Identical to the verified quote |
| Deadline and nonce | Matching each other and the quote, within a fixed maximum |

The approval window is 5 minutes, even when the network's own deadline is days away. A signature over anything other than the stored payload is rejected.

**A balance measured, not guessed**

An earning balance is a number of vault shares, not dollars. Obiba converts it through both vault contracts on Base, at the same block, on two separate nodes. If they disagree, the balance shows as unavailable. It never shows zero or an estimate.

**Every step ends in proof**

| Event | What counts as done |
| --- | --- |
| Money added | The confidential balance has grown by at least the quoted minimum |
| Money withdrawn | A BNB Chain receipt with the right token, recipient and amount |
| Lost connection while submitting | Obiba looks up the first attempt before allowing another |
| Repeated request | The original operation is returned, never a second quote |

## What stays private

| | |
| --- | --- |
| **Balance** | Public explorers do not show what a customer holds in Earn |
| **Yield** | The vault shows one public total, not which customer holds which share |
| **Reading** | Obiba can read the balance only during a session the customer opens |
| **Spending** | Only the customer's key can sign a withdrawal, and their passkey unlocks it |

## Live mainnet quotes

Obiba runs against the live NEAR Intents service with real prices. It returned these quotes on 27 December 2026:

| Route | In | Quoted out | Estimated time |
| --- | --- | --- | --- |
| BNB Chain USDT to confidential Earn | $19.99 | $19.89 | 50 s |
| BNB Chain USDC to confidential Earn | $19.99 | $19.90 | 50 s |
| Confidential Earn to BNB Chain USDT | $19.89 | $19.80 | 28 s |

The vault's yield was 4.37% a year after fees on that day, and it varies. The full cost is in the quote the customer sees before approving.

<details>
<summary>Verify it: BNB Chain transactions, contracts and code</summary>

**NEAR Intents swaps on BNB Chain mainnet.** These public swaps funded the test wallet through the same API.

| Swap | Sent | Received |
| --- | --- | --- |
| 0.030 BNB to 14.02 USDT | [`0xa32d537d…5bf9e02`](https://bscscan.com/tx/0xa32d537d34221ef6ec7220ae5fe11c062446c3956daa60a7697a90f9d5bf9e02) | [`0xad54a36e…b7caa4b`](https://bscscan.com/tx/0xad54a36ee882c27c1514a5472b2d3b1d883b082423ad5d05757b0c800b7caa4b) |
| 0.015 BNB to 7.00 USDC | [`0x0fe0bb4a…2dfc96d`](https://bscscan.com/tx/0x0fe0bb4aa086b3e53446e795d2a4c3e3ac035f9d6dad7f727ca2eb5242dfc96d) | [`0x15923d75…1b86b3`](https://bscscan.com/tx/0x15923d75192f6db6b2092668f2556021a9f78fa89cfccd35c680a692561b86b3) |

**Contracts**

| Contract | Address |
| --- | --- |
| USDT on BNB Chain | [`0x55d398326f99059ff775485246999027b3197955`](https://bscscan.com/token/0x55d398326f99059ff775485246999027b3197955) |
| USDC on BNB Chain | [`0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d`](https://bscscan.com/token/0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d) |
| `gtUSDCp` on Base | [`0x0bb69b79bc829e1cfcc34a740110886d98d2bd14`](https://basescan.org/address/0x0bb69b79bc829e1cfcc34a740110886d98d2bd14) |
| Gauntlet USDC Prime vault on Base | [`0xee8f4ec5672f09119b96ab6fb59c27e1b7e44b61`](https://basescan.org/address/0xee8f4ec5672f09119b96ab6fb59c27e1b7e44b61) |
| Confidential Intents contract | `intents.far` |

**Code**

| Part | File |
| --- | --- |
| Intent decoding, signature checks and share valuation | [`packages/intents/src/confidential.ts`](packages/intents/src/confidential.ts) |
| Quote verification and the NEAR Intents client | [`packages/intents/src/index.ts`](packages/intents/src/index.ts) |
| Earn provider: keys, deposits, withdrawals and reconciliation | [`apps/api/src/modules/savings/near-confidential.provider.ts`](apps/api/src/modules/savings/near-confidential.provider.ts) |
| Encrypted key copies and operations, isolated per customer | [`packages/db/migrations/0130_near_confidential_earn.sql`](packages/db/migrations/0130_near_confidential_earn.sql) |
| The interface every savings provider implements | [`packages/intents/src/savings/types.ts`](packages/intents/src/savings/types.ts) |

</details>

## Pay anyone by @tag

A wallet address says nothing about a person and changes on every network. Obiba makes the account the identity.

| | |
| --- | --- |
| One @tag | Pay, request or run payroll to `@kofi`. Obiba finds the right account on the right network |
| Same person everywhere | Public and private accounts on every network belong to one customer, with one history |
| The payer chooses privacy | A private payment is never switched to public silently |
| No account needed first | Money waits with the sender until the receiver opens an account with their own keys |

**Next:** customers share proof of their payment history, such as steady income or on-time payments, with a lender or landlord they choose, for a limited time and without revealing every transaction.

### Paying someone privately for the first time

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

## Payroll, public or confidential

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
| Any network | A public payroll can be paid from any treasury balance, on the network each person uses |
| Employee view | Each person sees their own pay, and nobody else's |

Confidential payroll, savings and sends to a @tag are built on Confidential Intents on NEAR mainnet. The same interface also drives zero-knowledge confidential balances on Stellar and STRK20 private notes on Starknet: three privacy systems behind one product.

## One complete product

Earn plugs into a full financial product. Obiba gives people and businesses anywhere a dollar account they control, paid by @tag, with payroll for teams in any country.

### At a glance

| | |
| --- | --- |
| **Confidential Earn** | Add USDT or USDC from BNB Chain, earn yield in a confidential balance and withdraw to BNB Chain |
| **Private savings** | Hold, send, request and receive USDC with the balance and amount hidden from public explorers |
| **Payroll** | Pay a team in any country, once or on a schedule, publicly or confidentially, with approvals built in |
| **Payment identity** | One @tag to be paid on any network. The account, not a wallet address, is who you are |
| **Viewing keys** | Reading and spending are separate, so a balance can be reviewed without anyone gaining control of it |
| **Passkeys** | Approve with a fingerprint, face or screen lock. No seed phrase, and no gas to buy |
| **Any token in, any network out** | Deposits become USDC on arrival. Withdrawals combine several balances into one payment |

<details>
<summary>Private savings on Starknet: flow, transactions and viewing keys</summary>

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

### What customers can do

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

</details>

## Swaps and routing

Customers bring what they have and receive what they need. Conversion happens inside the deposit or withdrawal, with the price shown first.

| Route | How it settles |
| --- | --- |
| Deposit another token | USDT, SOL, XLM or STRK is swapped to USDC and credited once the USDC arrives |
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
| NEAR | Confidential Intents and Earn, everyday balance, business treasury and payroll, checkout settlement and intent-based swaps |
| BNB Chain | Adding to and withdrawing from Earn in USDT and USDC |
| Other EVM networks and Solana | Deposits and withdrawals |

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

Businesses pay 1% of each payment, deducted at settlement. Withdrawals to an outside wallet cost 1%. Deposits, sends, payroll and moves between accounts have no Obiba fee.

## Local rails

The account works worldwide. Local ways to cash out and spend are added market by market on top of it, starting with mobile money, bank payouts, airtime and bills in Ghana, and remittance to Kenya, Nigeria and South Africa. The rail is built into the product, so each new partner plugs into the same account.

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
    C --> E["NEAR Confidential<br/>Intents and Earn"]
    E <--> Z["BNB Chain"]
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
| Slow recovery, fast cancel | Account recovery waits 24 hours, and an existing device can cancel it at any time |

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
| `packages/intents` | NEAR Intents client, Confidential Intents, Earn, swaps, routing, withdrawals, consolidation and the confidential provider interface |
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

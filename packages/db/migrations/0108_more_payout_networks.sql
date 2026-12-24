create or replace function ops.is_valid_payout_network(p_network text)
returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select p_network in (
    'stellar-testnet', 'stellar-mainnet',
    'starknet-sepolia', 'starknet',
    'base-sepolia', 'ethereum-sepolia', 'arbitrum-sepolia', 'bsc-testnet', 'aurora-testnet',
    'solana-devnet', 'near-testnet', 'sui-testnet', 'xrp-testnet', 'bitcoin-testnet',
    'base', 'ethereum', 'arbitrum', 'bsc', 'solana', 'near'
  );
$$;

create or replace function ops.is_valid_payout_destination(p_network text, p_destination text)
returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_network in ('stellar-testnet', 'stellar-mainnet') then p_destination ~ '^G[A-Z2-7]{55}$'
    when p_network in ('starknet-sepolia', 'starknet') then p_destination ~ '^0x[0-9a-f]{64}$' and p_destination <> '0x0000000000000000000000000000000000000000000000000000000000000000'
    when p_network in ('base-sepolia', 'ethereum-sepolia', 'arbitrum-sepolia', 'bsc-testnet', 'aurora-testnet', 'base', 'ethereum', 'arbitrum', 'bsc') then p_destination ~ '^0x[0-9a-fA-F]{40}$' and lower(p_destination) <> '0x0000000000000000000000000000000000000000'
    when p_network in ('solana-devnet', 'solana') then p_destination ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    when p_network in ('near-testnet', 'near') then p_destination ~ '^[a-z0-9._-]{2,64}$'
    when p_network = 'sui-testnet' then p_destination ~ '^0x[0-9a-fA-F]{64}$' and p_destination !~ '^0x0{64}$'
    when p_network = 'xrp-testnet' then p_destination ~ '^r[1-9A-HJ-NP-Za-km-z]{24,34}$'
    when p_network = 'bitcoin-testnet' then p_destination ~ '^(tb1[0-9a-z]{25,87}|[mn2][1-9A-HJ-NP-Za-km-z]{25,34})$'
    else false
  end;
$$;

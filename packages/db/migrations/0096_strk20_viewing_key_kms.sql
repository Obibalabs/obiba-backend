alter table starknet.strk20_viewing_keys drop constraint viewing_keys_sealed_check;

alter table starknet.strk20_viewing_keys
  add constraint viewing_keys_sealed_check check (octet_length(sealed) between 60 and 4096);

drop function ops.my_passkey_opens_private_money(text);

alter table ops.savings_earn_operations drop constraint savings_earn_operations_verb_check;
alter table ops.savings_earn_operations add constraint savings_earn_operations_verb_check
  check (verb in ('ADD', 'WITHDRAW'));

alter table ops.savings_earn_signers drop column empty_at, drop column earn_on;

drop trigger checkout_payments_fee on ops.checkout_payments;
drop trigger invoices_fee on ops.invoices;
drop trigger savings_earn_operations_fee on ops.savings_earn_operations;
drop trigger withdrawals_fee on ops.withdrawals;
drop function ops.follow_checkout_fee(), ops.follow_invoice_fee(), ops.follow_confidential_fee(), ops.follow_withdrawal_fee(),
  ops.settle_fee(text, text, boolean), ops.open_intents_fee(text, text, text, numeric, jsonb),
  ops.decide_fee_change(uuid, boolean, text), ops.propose_fee_change(text, integer, text, text), ops.fee_bps(text);
drop table ops.fee_checks, ops.fee_charges, ops.fee_policy_changes, ops.fee_policies;
drop function ops.refuse_fee_policy_edit();

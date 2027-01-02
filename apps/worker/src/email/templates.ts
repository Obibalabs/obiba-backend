import type { EmailKind, EmailPayloads, MoneyRequestFacts, WithdrawalFacts } from '@obiba/domain';
import type { Block, Brand, Category, EmailDoc, RenderedEmail, Row } from './design';
import { render } from './design';
import { formatDecimal, formatTime, formatUnits, maskAddress, reference } from './format';

export interface TemplateContext {
  brand: Brand;
  name: string | null;
  link?: string;
}

type Builders = { [K in EmailKind]: (data: EmailPayloads[K], ctx: TemplateContext) => EmailDoc };

function tokenOf(origin: string): string {
  return origin.split(' on ')[0] ?? origin;
}

function doc(subject: string, preheader: string, category: Category, blocks: Block[]): EmailDoc {
  return { subject, preheader, category, blocks };
}

function open(ctx: TemplateContext, path = '/home'): string {
  return `${ctx.brand.appOrigin}${path}`;
}

function defined(rows: Array<Row | null>): Row[] {
  return rows.filter((r): r is Row => r !== null);
}

function depositAmount(d: { amount: string | null; origin: string }): string {
  return d.amount ? `${formatDecimal(d.amount)} ${tokenOf(d.origin)}` : tokenOf(d.origin);
}

function depositHero(d: { amount: string | null; origin: string }): { amount: string; unit: string } {
  return d.amount ? { amount: formatDecimal(d.amount), unit: tokenOf(d.origin) } : { amount: tokenOf(d.origin), unit: '' };
}

function depositRows(d: EmailPayloads['DEPOSIT_PENDING'], status: Row): Row[] {
  return [status, { label: 'Payment method', value: d.origin }, { label: 'Reference', value: reference(d.depositId) }, { label: 'Date', value: formatTime(d.at) }];
}

function withdrawalRows(w: WithdrawalFacts, status: Row, received: boolean): Row[] {
  return defined([
    status,
    { label: 'Destination', value: w.destination },
    { label: 'Recipient', value: maskAddress(w.recipient) },
    received && w.received ? { label: 'Quoted to arrive', value: `${formatDecimal(w.received)} ${tokenOf(w.destination)}` } : null,
    { label: 'Reference', value: reference(w.withdrawalId) },
    { label: 'Date', value: formatTime(w.at) },
  ]);
}

function hero(w: WithdrawalFacts, style: 'soft' | 'plain', eyebrow: string, sub: string): Block {
  return { t: 'hero', style, eyebrow, amount: formatUnits(w.units, w.decimals), unit: w.currency, sub };
}

function who(r: MoneyRequestFacts): string {
  return r.handle ? `${r.name} (@${r.handle})` : r.name;
}

function requestRows(r: MoneyRequestFacts, label: string, status: Row): Row[] {
  return defined([
    status,
    { label, value: who(r) },
    r.note ? { label: 'For', value: r.note } : null,
    { label: 'Reference', value: reference(r.requestId) },
    { label: 'Date', value: formatTime(r.at) },
  ]);
}

const VIEW = 'View in Obiba';

const FAILED_DEPOSIT: Record<EmailPayloads['DEPOSIT_FAILED']['reason'], { subject: string; title: string; body: string; status: string }> = {
  EXPIRED: { subject: 'Your Obiba deposit window has closed', title: 'This deposit window has closed.', body: 'We did not receive funds before the deposit window ended, so nothing was added to your account. If you still want to add money, start a new deposit and use the new details.', status: 'Expired' },
  REFUNDING: { subject: 'Your Obiba deposit is being refunded', title: 'Your deposit is being refunded.', body: 'The deposit could not be completed, so nothing was added to your Obiba account. We are returning the funds to the refund address you provided.', status: 'Refund in progress' },
  REFUNDED: { subject: 'Your Obiba deposit has been refunded', title: 'Your deposit has been refunded.', body: 'The deposit could not be completed, and the funds were returned to the refund address you provided. Nothing was added to your Obiba account.', status: 'Refunded' },
  FAILED: { subject: 'Your Obiba deposit could not be completed', title: 'Your deposit could not be completed.', body: 'Nothing was added to your Obiba account. If funds left your wallet, write to us with the reference below and we will trace them with you.', status: 'Failed' },
};

export const BUILDERS: Builders = {
  WELCOME: (_d, ctx) =>
    doc("Welcome to Obiba. Let's get started.", 'Your global USDC account, ready when you are.', 'Account', [
      { t: 'banner', eyebrow: ctx.name ? `Welcome, ${ctx.name}` : 'Welcome', title: 'Your money, in your own account.', body: 'Obiba lets you hold USDC, send it to anyone and manage it from one secure place.' },
      { t: 'p', text: 'Three things will have you up and running.' },
      {
        t: 'list',
        items: [
          { title: 'Finish your secure setup', body: 'Link your device key or passkey so that only you can approve what happens on your account.' },
          { title: 'Add money', body: 'Receive USDC directly, or bring funds across from another network.' },
          { title: 'Send with confidence', body: 'Pay other Obiba customers by name and see every transaction as it settles.' },
        ],
      },
      { t: 'cta', label: 'Open your dashboard', href: open(ctx) },
    ]),

  VERIFY_EMAIL: (_d, ctx) =>
    doc('Confirm your email for Obiba', 'One tap to confirm this address and continue your setup.', 'Security', [
      { t: 'title', eyebrow: 'Confirm your email', text: 'One quick step before we continue.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: 'Confirm that this address belongs to you. We use it to keep you informed about your money and your security.' },
      { t: 'cta', label: 'Confirm my email', href: ctx.link! },
      { t: 'link', lead: 'If the button does not work, open this link in your browser:', href: ctx.link! },
      { t: 'notice', title: 'Did not create an Obiba account?', body: 'You can safely ignore this message. Nothing will happen without this confirmation.' },
    ]),

  PASSWORD_RESET: (d, ctx) =>
    doc('Reset your Obiba password', 'Use this secure link within 1 hour to choose a new password.', 'Security', [
      { t: 'title', eyebrow: 'Password reset', text: 'Choose a new password.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: 'We received a request to reset the password for your Obiba account. This secure link works once and expires in 1 hour.' },
      { t: 'cta', label: 'Reset my password', href: ctx.link!, tone: 'ink' },
      { t: 'link', lead: 'If the button does not work, open this link in your browser:', href: ctx.link! },
      {
        t: 'rows',
        rows: defined([
          { label: 'Requested', value: formatTime(d.at) },
          d.device ? { label: 'Device', value: d.device } : null,
          d.browser ? { label: 'Browser', value: d.browser } : null,
        ]),
      },
      { t: 'notice', title: 'Did not ask for this?', body: 'You can safely ignore this message. Your password stays the same, and nothing on your account has changed.' },
    ]),

  PASSWORD_CHANGED: (d, ctx) =>
    doc('Your Obiba password was changed', 'If you made this change, no action is needed.', 'Security', [
      { t: 'title', eyebrow: 'Security', text: 'Your password was changed.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: 'The password for your Obiba account has just been updated, and other sessions have been signed out.' },
      { t: 'rows', rows: [{ label: 'Date and time', value: formatTime(d.at) }] },
      { t: 'notice', title: 'If this was not you', body: 'Reset your password now, then write to us so that we can help you review your account.' },
      { t: 'cta', label: 'Secure my account', href: open(ctx, '/forgot-password'), tone: 'ink' },
    ]),

  NEW_DEVICE: (d, ctx) =>
    doc('A new device accessed your Obiba account', "We noticed a sign-in from a device we haven't seen before.", 'Security', [
      { t: 'title', eyebrow: 'Security alert', text: 'A new device accessed your Obiba account.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: "We noticed a sign-in from a device we haven't seen before. If this was you, no action is needed. If it wasn't, secure your account immediately." },
      {
        t: 'rows',
        rows: defined([
          d.device ? { label: 'Device', value: d.device } : null,
          d.browser ? { label: 'Browser', value: d.browser } : null,
          d.ip ? { label: 'IP address', value: d.ip } : null,
          { label: 'Date and time', value: formatTime(d.at) },
        ]),
      },
      { t: 'cta', label: 'Secure my account', href: open(ctx, '/settings'), tone: 'ink' },
      { t: 'notice', title: 'If this was not you', body: 'Sign out of every session in Settings and reset your password. Your money cannot move without approval from a device you have already set up.' },
    ]),

  DEPOSIT_INITIATED: (d, ctx) =>
    doc('Your Obiba deposit has started', `We are ready to receive your ${tokenOf(d.origin)}.`, 'Update', [
      { t: 'hero', style: 'plain', eyebrow: 'Deposit started', ...depositHero(d), sub: 'We are ready to receive your transfer.' },
      { t: 'steps', steps: [{ label: 'Started', state: 'now' }, { label: 'Received', state: 'next' }, { label: 'Credited', state: 'next' }] },
      { t: 'rows', rows: depositRows(d, { label: 'Status', value: 'Waiting for your transfer', tone: 'progress' }) },
      { t: 'p', text: 'Use only the deposit details shown in your Obiba app. We will write again as soon as your transfer arrives.' },
      { t: 'cta', label: VIEW, href: open(ctx, '/add') },
    ]),

  DEPOSIT_PENDING: (d, ctx) =>
    doc('We have detected your Obiba deposit', 'Your transfer is on its way and has not been credited yet.', 'Update', [
      { t: 'hero', style: 'plain', eyebrow: 'Deposit in progress', ...depositHero(d), sub: 'Your transfer has been detected. It has not been credited yet.' },
      { t: 'steps', steps: [{ label: 'Started', state: 'done' }, { label: 'Received', state: 'now' }, { label: 'Credited', state: 'next' }] },
      { t: 'rows', rows: depositRows(d, { label: 'Status', value: 'Pending', tone: 'progress' }) },
      { t: 'p', text: 'There is nothing you need to do. We will confirm as soon as the funds reach your Obiba account.' },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]),

  DEPOSIT_CONFIRMED: (d, ctx) =>
    doc(`Deposit confirmed: ${formatUnits(d.units, d.decimals)} ${d.currency}`, 'The funds have been credited to your Obiba account.', 'Receipt', [
      { t: 'hero', style: 'solid', eyebrow: 'Deposit confirmed', amount: `+${formatUnits(d.units, d.decimals)}`, unit: d.currency, sub: 'Credited to your Obiba account' },
      { t: 'p', text: 'Your deposit is confirmed. The funds have been credited to your Obiba account and are ready to use.' },
      {
        t: 'rows',
        rows: defined([
          { label: 'Status', value: 'Credited', tone: 'positive' },
          { label: 'Currency', value: d.currency },
          { label: 'Payment method', value: d.method },
          d.from ? { label: 'From', value: maskAddress(d.from) } : null,
          { label: 'Reference', value: maskAddress(d.reference) },
          { label: 'Date', value: formatTime(d.at) },
        ]),
      },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]),

  DEPOSIT_REVIEW: (d, ctx) =>
    doc('We are reviewing your Obiba deposit', 'Our team is confirming this deposit. It has not been credited yet.', 'Update', [
      { t: 'title', eyebrow: 'Deposit under review', text: 'We are reviewing your deposit.' },
      { t: 'p', text: `We could not automatically confirm your deposit of ${depositAmount(d)}, so our team is checking it. It has not been credited yet, and you do not need to send it again.` },
      { t: 'rows', rows: depositRows(d, { label: 'Status', value: 'Under review', tone: 'caution' }) },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]),

  DEPOSIT_FAILED: (d, ctx) => {
    const copy = FAILED_DEPOSIT[d.reason];
    return doc(copy.subject, copy.body, 'Update', [
      { t: 'title', eyebrow: 'Deposit update', text: copy.title },
      { t: 'p', text: copy.body },
      { t: 'rows', rows: depositRows(d, { label: 'Status', value: copy.status, tone: d.reason === 'REFUNDED' ? 'neutral' : 'critical' }) },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]);
  },

  WITHDRAWAL_REQUESTED: (w, ctx) =>
    doc('We have received your Obiba withdrawal', 'Your request is being prepared for sending.', 'Update', [
      hero(w, 'plain', 'Withdrawal requested', 'We have received your request and are preparing to send it.'),
      { t: 'steps', steps: [{ label: 'Requested', state: 'now' }, { label: 'On its way', state: 'next' }, { label: 'Completed', state: 'next' }] },
      { t: 'rows', rows: withdrawalRows(w, { label: 'Status', value: 'Requested', tone: 'progress' }, false) },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]),

  WITHDRAWAL_PROCESSING: (w, ctx) =>
    doc('Your Obiba withdrawal is on its way', 'The funds have left your Obiba account and have not yet been confirmed at the destination.', 'Update', [
      hero(w, 'plain', 'Withdrawal in progress', 'The funds have left your Obiba account. Arrival has not been confirmed yet.'),
      { t: 'steps', steps: [{ label: 'Requested', state: 'done' }, { label: 'On its way', state: 'now' }, { label: 'Completed', state: 'next' }] },
      { t: 'rows', rows: withdrawalRows(w, { label: 'Status', value: 'Processing', tone: 'progress' }, true) },
      { t: 'p', text: 'We will write again once the transfer has been verified at the destination.' },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]),

  WITHDRAWAL_COMPLETED: (w, ctx) =>
    doc(`Withdrawal completed: ${formatUnits(w.units, w.decimals)} ${w.currency}`, 'Your withdrawal has been completed and verified at the destination.', 'Receipt', [
      hero(w, 'soft', 'Withdrawal completed', `Verified at ${maskAddress(w.recipient)}`),
      { t: 'p', text: 'Your withdrawal has been completed. Your transaction details are available below.' },
      { t: 'rows', rows: withdrawalRows(w, { label: 'Status', value: 'Completed', tone: 'positive' }, false) },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
      { t: 'notice', title: 'Did not make this withdrawal?', body: 'Write to us straight away and include the reference above.' },
    ]),

  WITHDRAWAL_REVIEW: (w, ctx) =>
    doc('We are reviewing your Obiba withdrawal', 'Our team is confirming this withdrawal. You do not need to submit it again.', 'Update', [
      { t: 'title', eyebrow: 'Withdrawal under review', text: 'We are reviewing your withdrawal.' },
      { t: 'p', text: `We could not automatically confirm the outcome of your withdrawal of ${formatUnits(w.units, w.decimals)} ${w.currency}, so our team is checking it. Please do not submit it again.` },
      { t: 'rows', rows: withdrawalRows(w, { label: 'Status', value: 'Under review', tone: 'caution' }, false) },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]),

  WITHDRAWAL_FAILED: (w, ctx) =>
    doc(w.refunded ? 'Your Obiba withdrawal was refunded' : 'Your Obiba withdrawal could not be completed', w.refunded ? 'The funds have been returned to your Obiba account.' : 'This withdrawal did not go through.', 'Update', [
      { t: 'title', eyebrow: 'Withdrawal update', text: w.refunded ? 'Your withdrawal was refunded.' : 'Your withdrawal could not be completed.' },
      { t: 'p', text: w.refunded ? `Your withdrawal of ${formatUnits(w.units, w.decimals)} ${w.currency} could not be delivered, so it was returned to your Obiba account.` : `Your withdrawal of ${formatUnits(w.units, w.decimals)} ${w.currency} did not go through. The amount was not sent to the destination, and any hold on your balance has been released.` },
      { t: 'rows', rows: withdrawalRows(w, { label: 'Status', value: w.refunded ? 'Refunded' : 'Failed', tone: w.refunded ? 'neutral' : 'critical' }, false) },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]),

  MONEY_REQUESTED: (r, ctx) =>
    r.firstTime
      ? doc(`${r.name} wants to request money from you`, 'Allowing a request does not pay it.', 'Update', [
          { t: 'hero', style: 'soft', eyebrow: 'First request', amount: formatUnits(r.units, r.decimals), unit: r.currency, sub: `From ${who(r)}` },
          { t: 'p', text: `${who(r)} has not requested money from you before. Open Obiba to allow this request, allow it once, or block them.` },
          { t: 'p', text: 'Allowing a request only lets you review it. It does not pay anything. You decide whether to pay as a separate step.' },
          { t: 'rows', rows: requestRows(r, 'From', { label: 'Status', value: 'Waiting for your permission', tone: 'caution' }) },
          { t: 'cta', label: 'Review request', href: open(ctx, `/requests/pay?id=${r.requestId}`) },
          { t: 'notice', title: 'Only pay people you know', body: 'Obiba will never ask you to pay a request. If you do not know this person, block them.' },
        ])
      : doc(`${r.name} requested ${formatUnits(r.units, r.decimals)} ${r.currency}`, 'Review it in Obiba, then pay or decline.', 'Update', [
      { t: 'hero', style: 'soft', eyebrow: 'Money request', amount: formatUnits(r.units, r.decimals), unit: r.currency, sub: `Requested by ${who(r)}` },
      { t: 'p', text: `${who(r)} asked you for ${formatUnits(r.units, r.decimals)} ${r.currency}${r.note ? ` for "${r.note}"` : ''}. Nothing is paid until you approve it in Obiba.` },
      { t: 'rows', rows: requestRows(r, 'From', { label: 'Status', value: 'Waiting for you', tone: 'caution' }) },
      { t: 'cta', label: 'Review and pay', href: open(ctx, `/requests/pay?id=${r.requestId}`) },
      { t: 'notice', title: 'Do not know this person?', body: 'Decline the request in Obiba. You can also block them so they cannot request money from you again.' },
    ]),

  MONEY_REQUEST_PAID: (r, ctx) =>
    doc(`${r.name} paid your request: ${formatUnits(r.units, r.decimals)} ${r.currency}`, 'The money is in your Obiba account.', 'Receipt', [
      { t: 'hero', style: 'solid', eyebrow: 'Request paid', amount: `+${formatUnits(r.units, r.decimals)}`, unit: r.currency, sub: `Paid by ${who(r)}` },
      { t: 'p', text: `${who(r)} paid your request. The money is in your Obiba account and ready to use.` },
      { t: 'rows', rows: requestRows(r, 'Paid by', { label: 'Status', value: 'Paid', tone: 'positive' }) },
      { t: 'cta', label: VIEW, href: open(ctx, '/requests') },
    ]),

  MONEY_REQUEST_DECLINED: (r, ctx) =>
    doc(`${r.name} declined your request`, `Your request for ${formatUnits(r.units, r.decimals)} ${r.currency} was declined.`, 'Update', [
      { t: 'title', eyebrow: 'Request declined', text: `${r.name} declined your request.` },
      { t: 'p', text: `Your request for ${formatUnits(r.units, r.decimals)} ${r.currency} was declined. No money moved.` },
      { t: 'rows', rows: requestRows(r, 'Asked', { label: 'Status', value: 'Declined', tone: 'neutral' }) },
      { t: 'cta', label: VIEW, href: open(ctx, '/requests') },
    ]),

  EMPLOYEE_INVITED: (d, ctx) =>
    doc(`${d.businessName} invited you to get paid with Obiba`, 'Accept with this email address to receive your pay in your Obiba account.', 'Update', [
      { t: 'title', eyebrow: 'Payroll invitation', text: `${d.businessName} wants to pay you through Obiba.` },
      { t: 'greeting', name: d.employeeName },
      { t: 'p', text: 'Accept the invitation and sign in with this email address. Your pay will go into your own Obiba account. If you do not have one yet, you can create it first.' },
      { t: 'rows', rows: [{ label: 'From', value: d.businessName }, { label: 'Expires', value: formatTime(d.expiresAt) }] },
      { t: 'cta', label: 'Accept invitation', href: open(ctx, `/invite?token=${d.token}`) },
      { t: 'notice', title: 'Not expecting this?', body: 'You can ignore this email. Nothing happens unless you accept it while signed in with this address.' },
    ]),

  EMPLOYEE_INVITATION_WITHDRAWN: (d, ctx) =>
    doc(`Your invitation from ${d.businessName} was withdrawn`, 'The earlier invitation link no longer works.', 'Update', [
      { t: 'title', eyebrow: 'Payroll invitation', text: 'This invitation is no longer active.' },
      { t: 'p', text: `${d.businessName} ${d.reason === 'REVOKED' ? 'revoked' : 'cancelled'} the invitation it sent you. The link in that email no longer works.` },
      { t: 'cta', label: 'Open Obiba', href: open(ctx) },
    ]),

  EMPLOYEE_LINKED: (d, ctx) =>
    doc(`Your Obiba account is now linked to ${d.businessName}`, 'Your pay from this business will go into your Obiba account.', 'Security', [
      { t: 'title', eyebrow: 'Payroll', text: `You are now set up to get paid by ${d.businessName}.` },
      { t: 'p', text: 'Your pay will arrive in your existing Obiba account. You keep full control of it. The business cannot see or move your money.' },
      { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Your tag', value: `@${d.handle}` }] },
      { t: 'cta', label: 'Open Obiba', href: open(ctx) },
      { t: 'notice', title: 'Did not accept this?', body: 'Write to us straight away. We will stop the link while we check it.' },
    ]),

  EMPLOYEE_ONBOARDED: (d, ctx) =>
    doc(`${d.employeeName} joined your team on Obiba`, 'Their account is linked and ready for payroll checks.', 'Update', [
      { t: 'title', eyebrow: 'Team', text: `${d.employeeName} accepted your invitation.` },
      { t: 'rows', rows: [{ label: 'Employee', value: d.employeeName }, { label: 'Obiba tag', value: `@${d.handle}` }, { label: 'Business', value: d.businessName }] },
      { t: 'cta', label: 'Open team directory', href: open(ctx, '/business/team') },
    ]),

  EMPLOYEE_ACTION_REQUIRED: (d, ctx) =>
    d.audience === 'ADMIN'
      ? doc(`${d.employeeName} needs one more step before payroll`, 'Their invitation is accepted but their account is not ready yet.', 'Update', [
          { t: 'title', eyebrow: 'Team', text: `${d.employeeName} is not ready for payroll yet.` },
          { t: 'p', text: d.reason === 'ACCOUNT_MISSING' ? 'They have linked their Obiba account but have not finished setting it up to receive pay. We have asked them to finish.' : 'Their Obiba account could not be linked yet. We have told them what to do next.' },
          { t: 'cta', label: 'Open team directory', href: open(ctx, '/business/team') },
        ])
      : doc(`Finish setting up your account to get paid by ${d.businessName}`, 'One more step before payroll can reach you.', 'Update', [
          { t: 'title', eyebrow: 'Payroll', text: 'One more step is needed.' },
          { t: 'p', text: d.reason === 'TAG_MISSING' ? 'Your Obiba account needs a tag before it can be linked. Open Obiba to choose one, then open the invitation again.' : d.reason === 'ACCOUNT_INACTIVE' ? 'Your Obiba account is not active right now, so it could not be linked. Write to us if you need help.' : 'Finish setting up your Obiba account to receive pay. Your link to the business is already in place.' },
          { t: 'cta', label: 'Open Obiba', href: open(ctx) },
        ]),

  EMPLOYEE_UNLINKED: (d, ctx) =>
    doc(`Your Obiba account is no longer linked to ${d.businessName}`, 'Future pay from this business will not reach this account until you are linked again.', 'Security', [
      { t: 'title', eyebrow: 'Payroll', text: `Your link to ${d.businessName} was removed.` },
      { t: 'p', text: 'Your Obiba account and your money are not affected. Future pay from this business will not arrive here unless you accept a new invitation.' },
      { t: 'notice', title: 'Did not expect this?', body: 'Contact the business, or write to us.' },
    ]),

  BUSINESS_ROLE_CHANGED: (d, ctx) => {
    const who = d.memberName ?? 'You';
    const role = ROLE_NAMES[d.role ?? ''] ?? 'updated';
    const text = d.change === 'REMOVED'
      ? `${who} no longer ${d.memberName ? 'has' : 'have'} access to ${d.businessName}.`
      : `${d.memberName ? `${d.memberName}'s` : 'Your'} role in ${d.businessName} is now ${role}.`;
    return doc(d.memberName ? `Access to ${d.businessName} changed` : `Your access to ${d.businessName} changed`, text, 'Security', [
      { t: 'title', eyebrow: 'Business access', text },
      { t: 'p', text: 'Business access never gives anyone control of a personal Obiba account.' },
      { t: 'cta', label: 'Open Obiba', href: open(ctx, '/business/team') },
      { t: 'notice', title: 'Did not expect this?', body: 'Contact an administrator of the business, or write to us.' },
    ]);
  },

  PAYROLL_APPROVAL_REQUIRED: (d, ctx) =>
    doc(`A ${d.businessName} payroll is waiting for your approval`, `${d.period} payroll for ${d.payees} ${d.payees === 1 ? 'person' : 'people'} needs a second approval.`, 'Update', [
      { t: 'title', eyebrow: 'Payroll approval', text: 'A payroll is waiting for you.' },
      { t: 'p', text: 'Nothing is paid until you check and approve it in Obiba.' },
      { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Period', value: d.period }, { label: 'People', value: String(d.payees) }, { label: 'Reference', value: reference(d.runId) }] },
      { t: 'cta', label: 'Review payroll', href: open(ctx, `/business/payroll?run=${d.runId}`) },
    ]),

  PAYROLL_DECIDED: (d, ctx) =>
    doc(`${d.period} payroll was ${d.decision === 'APPROVED' ? 'approved' : 'rejected'}`, d.decision === 'APPROVED' ? 'Payment is now being sent.' : 'Nothing was paid.', 'Update', [
      { t: 'title', eyebrow: 'Payroll', text: d.decision === 'APPROVED' ? 'The payroll was approved.' : 'The payroll was rejected.' },
      { t: 'p', text: d.decision === 'APPROVED' ? 'Payment is being sent. We will email you again when it has gone through.' : 'Nothing was paid. Prepare a corrected payroll if it is still needed.' },
      { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Period', value: d.period }, { label: 'Reference', value: reference(d.runId) }] },
      { t: 'cta', label: 'Open payroll', href: open(ctx, `/business/payroll?run=${d.runId}`) },
    ]),

  PAYROLL_PAID: (d, ctx) =>
    doc(`Your pay from ${d.businessName} has arrived`, `Your ${d.period} pay is in your Obiba account.`, 'Update', [
      { t: 'title', eyebrow: 'Pay received', text: `Your pay from ${d.businessName} has arrived.` },
      { t: 'p', text: 'Open Obiba to see the amount. We do not include it in email.' },
      { t: 'rows', rows: [{ label: 'From', value: d.businessName }, { label: 'Period', value: d.period }, { label: 'Status', value: 'Received', tone: 'positive' }] },
      { t: 'cta', label: VIEW, href: open(ctx, '/activity') },
    ]),

  PAYROLL_SETTLED: (d, ctx) =>
    doc(`${d.period} payroll has been paid`, `Everyone on this payroll has been paid.`, 'Update', [
      { t: 'title', eyebrow: 'Payroll', text: 'The payroll has been paid.' },
      { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Period', value: d.period }, { label: 'People', value: String(d.payees) }, { label: 'Status', value: 'Paid', tone: 'positive' }, { label: 'Reference', value: reference(d.runId) }] },
      { t: 'cta', label: 'Open payroll', href: open(ctx, `/business/payroll?run=${d.runId}`) },
    ]),

  PAYROLL_FAILED: (d, ctx) =>
    d.audience === 'ADMIN'
      ? doc(`${d.period} payroll could not be completed`, 'Nothing more will be sent until you review it.', 'Update', [
          { t: 'title', eyebrow: 'Payroll', text: 'The payroll could not be completed.' },
          { t: 'p', text: 'No money left the business account for the payments that failed. Open the payroll to see who was not paid.' },
          { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Period', value: d.period }, { label: 'Status', value: 'Failed', tone: 'critical' }, { label: 'Reference', value: reference(d.runId) }] },
          { t: 'cta', label: 'Open payroll', href: open(ctx, `/business/payroll?run=${d.runId}`) },
        ])
      : doc(`Your pay from ${d.businessName} is delayed`, 'The business has been told and will send it again.', 'Update', [
          { t: 'title', eyebrow: 'Pay update', text: 'Your pay is delayed.' },
          { t: 'p', text: `Your ${d.period} pay from ${d.businessName} did not go through. The business has been told. You do not need to do anything.` },
          { t: 'cta', label: 'Open Obiba', href: open(ctx) },
        ]),

  ACCOUNT_SECURITY_CHANGED: (d, ctx) =>
    doc('Your Obiba account security was updated', d.change === 'PAYOUT_SET_UP' ? 'Your account can now receive pay from businesses.' : 'The keys that protect your balance were replaced.', 'Security', [
      { t: 'title', eyebrow: 'Account security', text: d.change === 'PAYOUT_SET_UP' ? 'Your account is ready to receive pay.' : 'Your account protection was updated.' },
      { t: 'p', text: d.change === 'PAYOUT_SET_UP' ? 'Businesses that you have joined can now pay you into this account.' : 'Your balance is now protected by new keys from your device. Your money did not move.' },
      { t: 'rows', rows: [{ label: 'Date', value: formatTime(d.at) }] },
      { t: 'notice', title: 'Did not do this?', body: 'Write to us straight away. Do not share any codes with anyone.' },
    ]),

  COUNTRY_UPDATED: (d, ctx) =>
    doc('Your Obiba country settings were updated', `Display currency is now ${d.currency} (${d.toCountry}).`, 'Security', [
      { t: 'title', eyebrow: 'Profile update', text: 'Your country of residence was updated.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: `Your account region changed from ${d.fromCountry} to ${d.toCountry}. Your display currency is now ${d.currency}.` },
      { t: 'rows', rows: [{ label: 'Previous country', value: d.fromCountry }, { label: 'New country', value: d.toCountry }, { label: 'Display currency', value: d.currency }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: 'Review settings', href: open(ctx, '/settings') },
      { t: 'notice', title: 'Did not make this change?', body: 'Review your account settings or contact our support team immediately.' },
    ]),

  PERSONAL_ACCOUNT_CREATED: (d, ctx) =>
    doc(`New ${d.accountType === 'CONFIDENTIAL' ? 'confidential' : 'public'} account created`, `${d.label} is ready in Obiba.`, 'Account', [
      { t: 'title', eyebrow: 'Personal accounts', text: `${d.label} is ready.` },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: d.accountType === 'CONFIDENTIAL' ? 'Your new confidential personal account runs on Stellar so internal transfers stay encrypted.' : 'Your new public personal account is active and ready for USDC transfers.' },
      { t: 'rows', rows: [{ label: 'Account', value: d.label }, { label: 'Mode', value: d.accountType === 'CONFIDENTIAL' ? 'Confidential' : 'Public' }, { label: 'Network', value: d.networkName }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: 'Manage accounts', href: open(ctx, '/accounts') },
    ]),

  PERSONAL_ACCOUNT_STATUS_CHANGED: (d, ctx) => {
    const map: Record<EmailPayloads['PERSONAL_ACCOUNT_STATUS_CHANGED']['action'], { subject: string; title: string; body: string; status: string; tone?: 'positive' | 'critical' }> = {
      DEACTIVATED: { subject: `${d.label} was deactivated`, title: `${d.label} has been deactivated.`, body: 'You can reactivate this personal account anytime from your account settings.', status: 'Inactive' },
      REACTIVATED: { subject: `${d.label} was reactivated`, title: `${d.label} is active again.`, body: 'This personal account is active and ready to use.', status: 'Active', tone: 'positive' },
      DELETION_REQUESTED: { subject: `Deletion requested for ${d.label}`, title: `Deletion requested for ${d.label}.`, body: 'Your request to archive this personal account has been recorded.', status: 'Deletion pending' },
      ARCHIVED: { subject: `${d.label} was archived`, title: `${d.label} has been archived.`, body: 'This personal account was archived and its slot released. Historical records remain preserved for audit.', status: 'Archived' },
      DELETION_CANCELLED: { subject: `Deletion cancelled for ${d.label}`, title: `Deletion cancelled for ${d.label}.`, body: 'The deletion request was cancelled and the account remains inactive until you reactivate it.', status: 'Inactive' },
    };
    const m = map[d.action];
    return doc(m.subject, m.body, 'Security', [
      { t: 'title', eyebrow: 'Personal accounts', text: m.title },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: m.body },
      { t: 'rows', rows: [{ label: 'Account', value: d.label }, { label: 'Status', value: m.status, tone: m.tone }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: 'Manage accounts', href: open(ctx, '/accounts') },
      { t: 'notice', title: 'Did not make this change?', body: 'Write to us straight away so we can help protect your account.' },
    ]);
  },

  PERSONAL_TRANSFER_COMPLETED: (d, ctx) =>
    doc('Your Obiba account transfer is complete', `Transfer from ${d.sourceLabel} to ${d.destinationLabel} has settled.`, 'Receipt', [
      { t: 'title', eyebrow: 'Account transfer', text: 'Your transfer has settled.' },
      { t: 'greeting', name: ctx.name },
      ...(d.units ? [{ t: 'hero' as const, style: 'soft' as const, eyebrow: 'Transferred', amount: formatUnits(d.units, d.decimals), unit: d.asset, sub: `${d.sourceLabel} to ${d.destinationLabel}` }] : [{ t: 'p' as const, text: 'Your transfer involving a confidential account has settled. Open Obiba to view the amount; we do not include confidential transfer amounts in email.' }]),
      { t: 'rows', rows: [{ label: 'Status', value: 'Completed', tone: 'positive' }, { label: 'From', value: d.sourceLabel }, { label: 'To', value: d.destinationLabel }, { label: 'Reference', value: reference(d.transferId) }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: VIEW, href: open(ctx, '/transfer') },
    ]),

  PERSONAL_TRANSFER_FAILED: (d, ctx) =>
    doc(d.recoveryRequired ? 'Action needed on your Obiba transfer' : 'Your Obiba account transfer could not be completed', d.recoveryRequired ? 'Open Obiba to finish shielding your transfer.' : 'No funds were lost. Open Obiba to review the transfer.', 'Update', [
      { t: 'title', eyebrow: 'Account transfer', text: d.recoveryRequired ? 'One more step is needed to finish shielding.' : 'This transfer could not be completed.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: d.recoveryRequired ? 'The transfer reached the settlement boundary but shielding needs to be retried. Open Obiba to complete recovery.' : 'The transfer between your personal accounts did not complete. Open Obiba to see the details.' },
      { t: 'rows', rows: [{ label: 'Status', value: d.recoveryRequired ? 'Recovery required' : 'Failed', tone: 'critical' }, { label: 'From', value: d.sourceLabel }, { label: 'To', value: d.destinationLabel }, { label: 'Reference', value: reference(d.transferId) }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: 'Open transfers', href: open(ctx, '/transfer') },
    ]),

  BUSINESS_CREATED: (d, ctx) =>
    doc(`${d.businessName} is ready on Obiba`, `Your ${d.privacyMode === 'CONFIDENTIAL' ? 'confidential' : 'public'} business workspace has been created.`, 'Account', [
      { t: 'title', eyebrow: 'Business workspace', text: `${d.businessName} is live.` },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: 'Your business workspace is ready for treasury management, team roles, payment links, and payroll.' },
      { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Privacy mode', value: d.privacyMode === 'CONFIDENTIAL' ? 'Confidential' : 'Public' }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: 'Open workspace', href: open(ctx, '/business') },
    ]),

  BUSINESS_PRIVACY_CHANGED: (d, ctx) =>
    doc(
      d.status === 'COMPLETED' ? `${d.businessName} privacy mode updated` : `Action needed on ${d.businessName} privacy change`,
      d.status === 'COMPLETED' ? `${d.businessName} now operates in ${d.toMode.toLowerCase()} mode.` : `The privacy mode switch for ${d.businessName} needs review.`,
      'Security',
      [
        { t: 'title', eyebrow: 'Business privacy', text: d.status === 'COMPLETED' ? `${d.businessName} switched to ${d.toMode === 'CONFIDENTIAL' ? 'Confidential' : 'Public'} mode.` : 'Privacy mode switch needs attention.' },
        { t: 'greeting', name: ctx.name },
        { t: 'p', text: d.status === 'COMPLETED' ? `Your business workspace transitioned from ${d.fromMode === 'CONFIDENTIAL' ? 'Confidential' : 'Public'} to ${d.toMode === 'CONFIDENTIAL' ? 'Confidential' : 'Public'} mode.` : 'The privacy transition could not be finalized automatically. Open Business Settings to retry or review.' },
        { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'From', value: d.fromMode === 'CONFIDENTIAL' ? 'Confidential' : 'Public' }, { label: 'To', value: d.toMode === 'CONFIDENTIAL' ? 'Confidential' : 'Public' }, { label: 'Status', value: d.status === 'COMPLETED' ? 'Completed' : d.status === 'RECOVERY_REQUIRED' ? 'Recovery required' : 'Failed', tone: d.status === 'COMPLETED' ? 'positive' : 'critical' }, { label: 'Date', value: formatTime(d.at) }] },
        { t: 'cta', label: 'Open business settings', href: open(ctx, '/business/settings') },
      ],
    ),

  TREASURY_FUNDED: (d, ctx) =>
    doc(`${d.businessName} treasury funded`, `${formatUnits(d.units, d.decimals)} ${d.currency} was added to ${d.businessName} Treasury.`, 'Receipt', [
      { t: 'title', eyebrow: 'Business treasury', text: 'Treasury funded.' },
      { t: 'greeting', name: ctx.name },
      { t: 'hero', style: 'soft', eyebrow: 'Added to treasury', amount: formatUnits(d.units, d.decimals), unit: d.currency, sub: `${d.businessName} Treasury` },
      { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Status', value: 'Completed', tone: 'positive' }, { label: 'Reference', value: reference(d.transferId) }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: 'View treasury', href: open(ctx, '/business') },
    ]),

  TREASURY_APPROVAL_REQUIRED: (d, ctx) =>
    doc(`Treasury transfer awaiting your approval (${d.businessName})`, `${formatUnits(d.units, d.decimals)} ${d.currency} to ${d.destination} needs a second approval.`, 'Update', [
      { t: 'title', eyebrow: 'Treasury approval', text: 'A treasury transfer is waiting for you.' },
      { t: 'p', text: 'Nothing leaves the business treasury until a second authorised approver reviews and approves it in Obiba.' },
      { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Amount', value: `${formatUnits(d.units, d.decimals)} ${d.currency}` }, { label: 'Destination', value: d.destination }, { label: 'Reference', value: reference(d.transferId) }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: 'Review approval', href: open(ctx, '/business/approvals') },
    ]),

  TREASURY_TRANSFER_DECIDED: (d, ctx) =>
    doc(
      d.decision === 'REJECTED' ? `Treasury transfer rejected (${d.businessName})` : `Treasury transfer completed (${d.businessName})`,
      d.decision === 'REJECTED' ? 'No funds left the business treasury.' : `${formatUnits(d.units, d.decimals)} ${d.currency} sent to ${d.destination}.`,
      d.decision === 'REJECTED' ? 'Update' : 'Receipt',
      [
        { t: 'title', eyebrow: 'Business treasury', text: d.decision === 'REJECTED' ? 'The treasury transfer was rejected.' : 'The treasury transfer is complete.' },
        { t: 'p', text: d.decision === 'REJECTED' ? 'The reserved amount has been returned to the available treasury balance.' : `Funds from ${d.businessName} Treasury were transferred to ${d.destination}.` },
        { t: 'rows', rows: [{ label: 'Business', value: d.businessName }, { label: 'Amount', value: `${formatUnits(d.units, d.decimals)} ${d.currency}` }, { label: 'Destination', value: d.destination }, { label: 'Status', value: d.decision === 'REJECTED' ? 'Rejected' : 'Completed', tone: d.decision === 'REJECTED' ? 'critical' : 'positive' }, { label: 'Reference', value: reference(d.transferId) }, { label: 'Date', value: formatTime(d.at) }] },
        { t: 'cta', label: 'Open treasury', href: open(ctx, '/business') },
      ],
    ),

  OFFRAMP_SIMULATED: (d, ctx) =>
    doc('Simulated cash-out recorded (simulation only)', `Preview of ${formatUnits(d.usdcUnits, 6)} USDC via ${d.payoutMethod} in ${d.countryName}.`, 'Update', [
      { t: 'title', eyebrow: 'Cash-out simulation', text: 'Simulated payout recorded.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: 'Simulation only. No real funds were debited from your USDC balance and no real bank or mobile money payout occurred.' },
      { t: 'rows', rows: defined([{ label: 'Status', value: 'Simulation only' }, { label: 'Amount', value: `${formatUnits(d.usdcUnits, 6)} USDC` }, d.localAmount ? { label: 'Estimated local payout', value: `${formatDecimal(d.localAmount)} ${d.localCurrency}` } : null, { label: 'Country', value: d.countryName }, { label: 'Method', value: d.payoutMethod }, { label: 'Reference', value: reference(d.simulationId) }, { label: 'Date', value: formatTime(d.at) }]) },
      { t: 'cta', label: 'Open withdrawals', href: open(ctx, '/withdraw/simulate') },
    ]),

  PRIVATE_PAYMENT_WAITING: (d, ctx) =>
    doc(d.reminder ? 'Reminder: a payment is waiting for you on Obiba' : 'A payment is waiting for you on Obiba', 'Open Obiba to receive it.', 'Update', [
      { t: 'title', eyebrow: 'Confidential payment', text: 'Someone sent you a confidential payment.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: 'Sign in to Obiba with this email address. We set up your Confidential account for you.' },
      { t: 'rows', rows: [{ label: 'Status', value: 'Waiting for you' }, { label: 'Expires', value: formatTime(d.expiresAt) }] },
      { t: 'cta', label: 'Receive payment', href: open(ctx, `/claim?token=${d.token}`) },
      { t: 'notice', title: 'Not expecting this?', body: 'You can ignore this email. Nothing happens unless you sign in with this address. If it expires, the money stays with the sender.' },
    ]),

  PRIVATE_PAYMENT_READY: (d, ctx) =>
    doc('Your payment can now be sent', 'Open Obiba to finish sending it.', 'Update', [
      { t: 'title', eyebrow: 'Confidential payment', text: 'The person you paid is ready to receive it.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: 'Open Obiba on your device to finish sending. Nothing has left your balance yet.' },
      { t: 'rows', rows: [{ label: 'Status', value: 'Ready to send' }, { label: 'Finish before', value: formatTime(d.expiresAt) }] },
      { t: 'cta', label: 'Open Obiba', href: open(ctx, '/activity') },
    ]),

  PRIVATE_PAYMENT_RECEIVED: (d, ctx) =>
    doc('You received a confidential payment', 'It is in your Confidential balance.', 'Update', [
      { t: 'title', eyebrow: 'Confidential payment', text: 'Your money has arrived.' },
      { t: 'greeting', name: ctx.name },
      { t: 'p', text: 'It is in your Confidential balance and ready to use.' },
      { t: 'rows', rows: [{ label: 'Status', value: 'Received', tone: 'positive' }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'cta', label: 'Open Obiba', href: open(ctx, '/home') },
    ]),

  SECURITY_ALERT: (d) =>
    doc(`Security alert: ${d.title}`, d.summary, 'Security', [
      { t: 'title', eyebrow: d.severity === 'CRITICAL' ? 'Act now' : 'Security alert', text: `${d.title}.` },
      { t: 'p', text: d.summary },
      { t: 'rows', rows: [{ label: 'Severity', value: d.severity === 'CRITICAL' ? 'Critical' : d.severity === 'HIGH' ? 'High' : 'Medium', tone: 'critical' }, { label: 'Date', value: formatTime(d.at) }] },
      { t: 'p', text: 'An incident is open for this in the operations console.' },
    ]),

  PRIVATE_PAYMENT_CLOSED: (d, ctx) =>
    doc(
      d.outcome === 'COMPLETED' ? 'Your payment was received' : d.outcome === 'EXPIRED' ? 'Your payment expired' : 'Your payment could not be sent',
      d.outcome === 'COMPLETED' ? 'The person you paid has received it.' : 'Nothing left your balance.',
      'Update',
      [
        { t: 'title', eyebrow: 'Confidential payment', text: d.outcome === 'COMPLETED' ? 'Payment received.' : d.outcome === 'EXPIRED' ? 'The recipient did not set up in time.' : 'This payment did not go through.' },
        { t: 'greeting', name: ctx.name },
        { t: 'p', text: d.outcome === 'COMPLETED' ? 'Your confidential payment has been received.' : 'Nothing left your balance. You can send it again at any time.' },
        { t: 'rows', rows: [{ label: 'Status', value: d.outcome === 'COMPLETED' ? 'Received' : d.outcome === 'EXPIRED' ? 'Expired' : 'Not sent', tone: d.outcome === 'COMPLETED' ? 'positive' : 'critical' }, { label: 'Date', value: formatTime(d.at) }] },
        { t: 'cta', label: 'Open Obiba', href: open(ctx, '/activity') },
      ],
    ),
};

const ROLE_NAMES: Record<string, string> = {
  admin: 'administrator',
  payroll_maker: 'payroll preparer',
  payroll_checker: 'payroll approver',
  treasury_operator: 'treasury operator',
  viewer: 'viewer',
};

export function renderKind<K extends EmailKind>(kind: K, data: EmailPayloads[K], ctx: TemplateContext): RenderedEmail {
  return render(BUILDERS[kind](data, ctx), ctx.brand);
}

const URL_LINE = /^https?:\/\/\S+$/;

function ctaLabel(href: string): string {
  if (href.includes('/recover')) return 'Restore my account';
  if (href.includes('/sign-in')) return 'Sign in';
  return 'Open Obiba';
}

export function renderNotice(subject: string, body: string, brand: Brand, name: string | null): RenderedEmail {
  const heading = subject.replace(/^Obiba:\s*/, '');
  const blocks: Block[] = [{ t: 'title', eyebrow: 'Account security', text: `${heading.charAt(0).toUpperCase()}${heading.slice(1)}.` }, { t: 'greeting', name }];
  for (const line of body.split(/\n+/).map((l) => l.trim()).filter(Boolean)) {
    blocks.push(URL_LINE.test(line) ? { t: 'cta', label: ctaLabel(line), href: line, tone: 'ink' } : { t: 'p', text: line });
  }
  return render(doc(subject, heading, 'Security', blocks), brand);
}

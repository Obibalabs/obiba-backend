const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Obiba account recovery</title>
<link rel="stylesheet" href="/staff.css">
</head>
<body>
<main>
<p id="team"></p>
<h1 id="title">Account recovery</h1>
<p id="lead"></p>
<div id="body"></div>
<p id="error" role="alert"></p>
</main>
<script src="/staff.js"></script>
</body>
</html>`;

const CSS = `:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#f7f8fa;color:#0c1a36;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:560px;margin:0 auto;padding:40px 20px 64px}
h1{font-size:26px;line-height:1.2;margin:4px 0 8px;letter-spacing:-.01em}
#team{margin:0;color:#4d5b78;font-size:14px}
#lead{margin:0 0 24px;color:#33415f}
dl{margin:0 0 24px;border-top:1px solid #d8dde7}
dl div{display:grid;grid-template-columns:140px 1fr;gap:12px;padding:11px 0;border-bottom:1px solid #d8dde7}
dt{color:#4d5b78;font-size:14px}
dd{margin:0;overflow-wrap:anywhere}
label{display:flex;gap:10px;padding:10px 0;border-bottom:1px solid #d8dde7}
label.code,label.mail{display:block;border:0;font-weight:600}
input[type=text],input[type=email]{display:block;width:100%;margin-top:6px;padding:12px;font:inherit;border:1px solid #aab4c6;border-radius:8px;background:#fff}
.code input{font:600 22px/1.2 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase}
button{margin-top:20px;width:100%;padding:14px;font:600 16px/1.2 inherit;font-family:inherit;border:0;border-radius:8px;background:#0b2a6b;color:#fff;cursor:pointer}
button:disabled{opacity:.45;cursor:default}
button:focus-visible,input:focus-visible{outline:3px solid #7fa2ee;outline-offset:2px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#fff;border:1px solid #d8dde7;border-radius:8px;padding:12px;font-size:13px}
#error{color:#a51d1d;min-height:24px}`;

const JS = `(() => {
const el = (id) => document.getElementById(id);
const body = el('body');
const said = {
  wrong_code: 'That code does not match this request. Ask the customer to read it again.',
  blocked: 'This request was stopped. The security team must review it.',
  not_approved: 'That passkey is not on this team.',
  not_ready: 'This request is not ready yet.',
  account_changed: 'The account changed. The security team must review it.',
  same_person: 'You cleared this request, so someone else must approve it.',
  not_found: 'This request was not found.',
};
const checksText = {
  called_registered_phone: 'I called the phone number shown here, or confirmed it is lost and checked the person another way.',
  id_name_matches: 'The Ghana Card I saw on video has the name shown here.',
  knows_recent_activity: 'The person described recent activity on this account.',
};
const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const dec = (t) => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const add = (parent, tag, text, cls) => {
  const n = document.createElement(tag);
  if (text) n.textContent = text;
  if (cls) n.className = cls;
  parent.appendChild(n);
  return n;
};
const show = (team, title, lead) => {
  el('team').textContent = team;
  el('title').textContent = title;
  el('lead').textContent = lead;
  el('error').textContent = '';
  body.replaceChildren();
};
const post = async (path, data) => {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const out = await r.json();
  if (!r.ok) throw new Error(out.reason || 'error');
  return out;
};
const tap = async (challenge, rpId) => {
  const c = await navigator.credentials.get({ publicKey: { challenge: dec(challenge), rpId, userVerification: 'required', timeout: 120000 } });
  return { authenticatorData: enc(c.response.authenticatorData), clientDataJSON: enc(c.response.clientDataJSON), signature: enc(c.response.signature) };
};
const run = (button, work) => async () => {
  button.disabled = true;
  el('error').textContent = '';
  try {
    await work();
  } catch (e) {
    el('error').textContent = said[e.message] || (e instanceof DOMException ? 'The passkey was not used. Try again.' : 'Something went wrong. Try again.');
  }
  button.disabled = false;
};
const done = (text) => show('', text, 'You can close this page.');
const review = (id, v) => {
  const team = v.desk === 'support' ? 'Support team' : 'Security team';
  const lead = v.step === 'none' ? 'Nothing for you to approve right now.' : v.step === 'clear' ? 'This request was stopped. Clear it only if you confirmed it is genuine.' : v.desk === 'support' ? 'Check the person against these details, then approve.' : v.supportBy + ' checked this person and matched the code on their new phone.';
  show(team + ', ' + v.staff, v.name, lead);
  const list = add(body, 'dl');
  const rows = [['Email', v.email], ['Phone', v.phone || 'None saved'], ['Account', v.account], ['New device', v.newDevice], ['Requested', new Date(v.openedAt).toLocaleString()]];
  for (const [k, t] of rows) {
    const d = add(list, 'div');
    add(d, 'dt', k);
    add(d, 'dd', t);
  }
  if (v.step === 'none') return;
  const boxes = v.checks.map((c) => {
    const l = add(body, 'label');
    const i = add(l, 'input');
    i.type = 'checkbox';
    add(l, 'span', checksText[c] || c);
    return i;
  });
  let code = null;
  if (v.desk === 'support') {
    const l = add(body, 'label', 'Code on the customer\\'s new phone', 'code');
    code = add(l, 'input');
    code.type = 'text';
    code.autocomplete = 'off';
    code.maxLength = 12;
  }
  const b = add(body, 'button', v.step === 'clear' ? 'Clear this request' : 'Approve this move');
  const ready = () => { b.disabled = !boxes.every((x) => x.checked) || (code !== null && code.value.replace(/[^0-9a-z]/gi, '').length !== 8); };
  body.addEventListener('input', ready);
  ready();
  b.onclick = run(b, async () => {
    const d = await post('/staff/prepare', { token: v.token, code: code ? code.value : '' });
    const response = await tap(d.challenge, d.host);
    await post('/staff/decide', { token: v.token, decision: d.decision, response });
    done(v.step === 'clear' ? 'Request cleared' : 'Approved');
  });
};
const start = (id) => {
  show('', 'Account recovery', 'Use your staff passkey to see this request.');
  const b = add(body, 'button', 'Open request');
  b.onclick = run(b, async () => {
    const c = await post('/staff/challenge', { id });
    review(id, await post('/staff/open', { id, issuedAt: c.issuedAt, response: await tap(c.challenge, c.host) }));
  });
};
const enrol = () => {
  show('', 'Create your staff passkey', 'It works only on this team\\'s page.');
  const l = add(body, 'label', 'Work email', 'mail');
  const email = add(l, 'input');
  email.type = 'email';
  const b = add(body, 'button', 'Create passkey');
  b.onclick = run(b, async () => {
    const who = email.value.trim().toLowerCase();
    if (!who.includes('@')) return email.focus();
    const made = await navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { id: location.hostname, name: 'Obiba recovery' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: who, displayName: who },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, timeout: 120000 } });
    const spki = new Uint8Array(made.response.getPublicKey());
    const point = spki.slice(-65);
    const key = btoa(String.fromCharCode(2 + (point[64] & 1), ...point.slice(1, 33)));
    const { desk } = await (await fetch('/v1/identity')).json();
    show('', 'Passkey created', 'Send this line to whoever keeps the staff list, and confirm it with them in person or on a call.');
    add(body, 'pre', JSON.stringify({ email: who, desk, key }));
  });
};
const id = location.hash.slice(1);
if (/^[0-9a-f-]{36}$/.test(id)) start(id);
else enrol();
addEventListener('hashchange', () => location.reload());
})();`;

export const STAFF_FILES: Record<string, { type: string; body: string } | undefined> = {
  '/staff': { type: 'text/html; charset=utf-8', body: HTML },
  '/staff.css': { type: 'text/css; charset=utf-8', body: CSS },
  '/staff.js': { type: 'text/javascript; charset=utf-8', body: JS },
};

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
body{margin:0;background:#fff;color:#0b0b0c;font:15px/22px Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:520px;margin:0 auto;padding:36px 28px 48px}
h1{font-size:36px;line-height:40px;margin:2px 0 8px;letter-spacing:-.025em;font-weight:600}
#team{margin:0;color:#6b6b73;font-size:13px}
#lead{margin:0 0 24px;color:#2c2c30}
dl{margin:0 0 20px;border-top:2px solid #0b0b0c}
dl div{display:grid;grid-template-columns:112px 1fr;gap:12px;padding:10px 0;border-bottom:1px solid #e4e4e9;font-size:14px;line-height:20px}
dt{color:#6b6b73}
dd{margin:0;overflow-wrap:anywhere}
label{display:grid;grid-template-columns:20px 1fr;gap:12px;padding:13px 0;border-bottom:1px solid #ececf0;cursor:pointer}
label input[type=checkbox]{width:18px;height:18px;margin:2px 0 0;accent-color:#006ee6}
label.code,label.mail{display:block;border:0;padding-top:22px;font-weight:600;cursor:default}
input[type=text],input[type=email]{display:block;width:100%;margin-top:8px;padding:12px 14px;font:inherit;border:1px solid #d9d9e0;border-radius:5px;background:#fff}
.code input{font:600 28px/34px ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:.14em;text-transform:uppercase}
button{margin-top:22px;width:100%;padding:14px;font:600 15px/20px inherit;font-family:inherit;border:0;border-radius:5px;background:#006ee6;color:#fff;cursor:pointer}
button:hover{background:#0062cc}
button:disabled{background:#e4e4e9;color:#6b6b73;cursor:default}
button:focus-visible,input:focus-visible{outline:3px solid #cce3fa;outline-offset:1px;border-color:#0a84ff}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f7f8fa;border:1px solid #e4e4e9;border-radius:5px;padding:12px;font-size:12px;line-height:18px}
#error{color:#b4232a;min-height:22px}`;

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
  called_registered_phone: 'I spoke to them on the saved number, or made sure that number is lost.',
  id_name_matches: 'I saw their face and their Ghana Card on video. The name is the same as above.',
  knows_recent_activity: 'They knew a recent payment without my help.',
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
const done = (text) => {
  show('', text, 'You can go back to the console.');
  setTimeout(() => window.close(), 3000);
};
const review = (id, v) => {
  const team = v.desk === 'support' ? 'Support team' : 'Security team';
  const lead = v.step === 'none' ? 'Nothing for you to approve right now.' : v.step === 'clear' ? 'This request was stopped. Clear it only if you confirmed it is genuine.' : v.desk === 'support' ? 'Confirm what you saw on the call.' : v.supportBy + ' checked them on video and matched the code on the new phone.';
  show(team + ', ' + v.staff, v.name, lead);
  const list = add(body, 'dl');
  const rows = [['Email', v.email], ['Phone', v.phone || 'None saved'], ['Obiba account', v.account], ['Requested', new Date(v.openedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })]];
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
    const l = add(body, 'label', 'Code from their new phone', 'code');
    code = add(l, 'input');
    code.type = 'text';
    code.autocomplete = 'off';
    code.maxLength = 12;
  }
  const b = add(body, 'button', v.step === 'clear' ? 'Clear this request' : 'Approve with fingerprint or face');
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
  show('', 'Is it you?', 'Use your fingerprint or face to open this request.');
  const b = add(body, 'button', 'Open');
  b.onclick = run(b, async () => {
    const c = await post('/staff/challenge', { id });
    review(id, await post('/staff/open', { id, issuedAt: c.issuedAt, response: await tap(c.challenge, c.host) }));
  });
};
const enrol = () => {
  show('', 'Set up this computer', 'You will approve requests with your fingerprint or face.');
  const l = add(body, 'label', 'Work email', 'mail');
  const email = add(l, 'input');
  email.type = 'email';
  const b = add(body, 'button', 'Set up');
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
    show('', 'You are almost done', 'Copy your staff code and send it to your Obiba admin.');
    const line = JSON.stringify({ email: who, desk, key });
    add(body, 'pre', line);
    const copy = add(body, 'button', 'Copy my staff code');
    copy.onclick = run(copy, async () => {
      await navigator.clipboard.writeText(line);
      copy.textContent = 'Copied';
    });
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

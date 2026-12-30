export interface MailSender {
  send(to: string, message: { subject: string; text: string }): Promise<void>;
}

export class ResendSender implements MailSender {
  constructor(private readonly key: string, private readonly from: string) {}

  async send(to: string, message: { subject: string; text: string }): Promise<void> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [to], subject: message.subject, text: message.text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error('mail was not accepted');
  }
}

import type { OneClickClient, OneClickStatus } from '@obiba/intents';

export interface QuoteStatusReader {
  status(depositAddress: string, depositMemo?: string | null): Promise<OneClickStatus>;
}

export class LiveQuoteStatusReader implements QuoteStatusReader {
  constructor(private readonly client: OneClickClient) {}

  status(depositAddress: string, depositMemo?: string | null): Promise<OneClickStatus> {
    return this.client.status(depositAddress, depositMemo);
  }
}

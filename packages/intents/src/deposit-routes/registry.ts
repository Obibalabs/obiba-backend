import type { DepositAccountKind, DepositRouteAdapter } from './types';

export class DepositRouteRegistry {
  private readonly adapters = new Map<string, DepositRouteAdapter>();

  constructor(initial: DepositRouteAdapter[] = []) {
    for (const a of initial) this.register(a);
  }

  register(adapter: DepositRouteAdapter): void {
    if (this.adapters.has(adapter.spec.scanner)) {
      throw new Error(`deposit route adapter ${adapter.spec.scanner} is already registered`);
    }
    this.adapters.set(adapter.spec.scanner, adapter);
  }

  get(scanner: string): DepositRouteAdapter | undefined {
    return this.adapters.get(scanner);
  }

  list(): DepositRouteAdapter[] {
    return [...this.adapters.values()];
  }

  forAccount(kind: DepositAccountKind, privacy: 'public' | 'confidential'): DepositRouteAdapter[] {
    return this.list().filter((a) => a.spec.privacy === privacy && a.spec.accountKinds.includes(kind));
  }
}

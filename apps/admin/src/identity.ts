import { initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

export interface IdentityAdmin {
  replacePhoneFactor(uid: string, phoneNumber: string): Promise<void>;
  revokeSessions(uid: string): Promise<void>;
  credentialsChangedAt(uid: string): Promise<Date | null>;
}

export class FirebaseIdentityAdmin implements IdentityAdmin {
  private readonly app: App;

  constructor(projectId: string) {
    this.app = initializeApp({ projectId }, `admin-${process.pid}`);
  }

  async replacePhoneFactor(uid: string, phoneNumber: string): Promise<void> {
    await getAuth(this.app).updateUser(uid, { multiFactor: { enrolledFactors: [{ factorId: 'phone', phoneNumber, displayName: 'Mobile' }] } });
  }

  async revokeSessions(uid: string): Promise<void> {
    await getAuth(this.app).revokeRefreshTokens(uid);
  }

  async credentialsChangedAt(uid: string): Promise<Date | null> {
    const u = await getAuth(this.app).getUser(uid);
    const at = u.tokensValidAfterTime ? Date.parse(u.tokensValidAfterTime) : NaN;
    const created = Date.parse(u.metadata.creationTime);
    if (!Number.isFinite(at)) return null;
    return Number.isFinite(created) && Math.abs(at - created) < 60_000 ? null : new Date(at);
  }
}

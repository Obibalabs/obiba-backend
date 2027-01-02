interface IdentityClient {
  idTokenProvider: { fetchIdToken(audience: string): Promise<string> };
  request<T>(options: CloudCall & { headers: Record<string, string> }): Promise<{ data: T }>;
}

interface IdentitySource {
  getIdTokenClient(audience: string): Promise<IdentityClient>;
}

export interface CloudCall {
  url: string;
  method: 'POST';
  data: unknown;
  timeout: number;
}

export interface CloudCaller {
  request<T>(call: CloudCall): Promise<{ data: T }>;
}

export async function cloudCaller(auth: IdentitySource, audience: string): Promise<CloudCaller> {
  const client = await auth.getIdTokenClient(audience);
  return {
    async request<T>(call: CloudCall) {
      const token = await client.idTokenProvider.fetchIdToken(audience);
      const res = await client.request<T>({ ...call, headers: { 'x-serverless-authorization': `Bearer ${token}` } });
      return { data: res.data };
    },
  };
}

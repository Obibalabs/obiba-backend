export class BusinessError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly field: string | null = null,
  ) {
    super(message);
  }
}

export const forbidden = () => new BusinessError('FORBIDDEN', 'You do not have permission to do this');
export const suspicious = (n: number) => new BusinessError('SUSPICIOUS', `Something went wrong (error code ${n})`);

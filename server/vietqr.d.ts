declare module 'vietqr' {
  export const BANKS: Array<{
    bin: string;
    code: string;
    shortName: string;
    name: string;
    transferSupported: number;
  }>;

  export class VietQR {
    genQRCodeBase64(input: {
      bank: string;
      accountName: string;
      accountNumber: string;
      amount: string;
      memo: string;
      media: 'png';
    }): Promise<{ data: { code: string; data: { qrDataURL: string | null } } }>;
  }
}

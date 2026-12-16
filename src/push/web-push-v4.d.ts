// The maintained v4 ESM package does not publish type declarations.
// Only its pure request formatter is used.
declare module "web-push" {
  export function generateRequestDetails(
    subscription: {
      readonly endpoint: string;
      readonly keys: { readonly p256dh: string; readonly auth: string };
    },
    payload: string,
    options: {
      readonly TTL: number;
      readonly vapidDetails: {
        readonly subject: string;
        readonly publicKey: string;
        readonly privateKey: string;
      };
    },
  ): {
    readonly headers: Readonly<Record<string, string | number>>;
    readonly body: Buffer;
  };
}

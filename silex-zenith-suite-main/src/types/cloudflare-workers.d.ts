declare module "cloudflare:workers" {
  export interface HyperdriveBinding {
    connectionString: string;
  }

  export const env: Record<string, unknown> & {
    HYPERDRIVE?: HyperdriveBinding;
  };
}

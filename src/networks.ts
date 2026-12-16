/** Stellar networks and the USDC each one settles in (Circle's issuer). */
export type StellarNetwork = 'testnet' | 'public';

export const NETWORK_PASSPHRASE: Record<StellarNetwork, string> = {
  testnet: 'Test SDF Network ; September 2015',
  public: 'Public Global Stellar Network ; September 2015',
};

export const USDC_ISSUER: Record<StellarNetwork, string> = {
  testnet: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  public: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
};

export const DEFAULT_HORIZON: Record<StellarNetwork, string> = {
  testnet: 'https://horizon-testnet.stellar.org',
  public: 'https://horizon.stellar.org',
};

/** A classic account id: G + 55 base32 characters. */
export const ACCOUNT_ID = /^G[A-Z2-7]{55}$/;

export function parseNetwork(raw: string | undefined | null): StellarNetwork | null {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'testnet' || v === 'public' ? v : null;
}

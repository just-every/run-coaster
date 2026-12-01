import { amount, requireThat, text, type Data } from './types';

export type Lodging = { city: string; nightlyMinor: number; originalNightlyMinor?: number };

export const isLodgingCategory = (name: string) => /\b(lodging|hotels?|motels?)\b/i.test(name);
export const lodgingCity = (value: unknown) => text(value, 'Lodging city', 100).replace(/\s+/g, ' ');
export const cityKey = (city: string) => city.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

export function lodgingInput(value: unknown, kind: string, beforeTaxMinor: number): Lodging | null {
  if (value == null) return null;
  requireThat(kind === 'receipt' && typeof value === 'object' && !Array.isArray(value), 'Lodging details belong to a receipt purchase');
  const { city, nightlyRate } = value as Data;
  const nightlyMinor = amount(nightlyRate, 'Nightly room rate');
  requireThat(nightlyMinor > 0 && nightlyMinor <= beforeTaxMinor, 'Nightly room rate must be positive and no more than the purchase before sales tax');
  return { city: lodgingCity(city), nightlyMinor };
}

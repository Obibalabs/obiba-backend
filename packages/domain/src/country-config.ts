export type CountryRegion = 'AFRICA' | 'NORTH_AMERICA' | 'EUROPE' | 'ASIA_PACIFIC' | 'MIDDLE_EAST';

export interface RegionalFeatures {
  everydayServices: boolean;
  offRampSimulation: boolean;
  deposits: boolean;
  payroll: boolean;
  transfers: boolean;
  businessAccounts: boolean;
}

export interface CountryConfig {
  countryCode: string;
  countryName: string;
  region: CountryRegion;
  currency: string;
  currencySymbol: string;
  currencyDecimals: number;
  usdcReferenceOneToOne: boolean;
  callingCode: string;
  nationalDigitsMin: number;
  nationalDigitsMax: number;
  phoneExample: string;
  phoneVerificationRequired: boolean;
  everydayServiceKinds: string[];
  offRampMethods: string[];
  features: RegionalFeatures;
}

export const EVERYDAY_SERVICE_KINDS = new Set(['AIRTIME', 'DATA', 'ECG', 'WATER', 'TV']);

const GLOBAL_CORE: Omit<RegionalFeatures, 'everydayServices'> = {
  offRampSimulation: true,
  deposits: true,
  payroll: true,
  transfers: true,
  businessAccounts: true,
};

const COUNTRIES: readonly CountryConfig[] = [
  {
    countryCode: 'GH',
    countryName: 'Ghana',
    region: 'AFRICA',
    currency: 'GHS',
    currencySymbol: '\u20b5',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+233',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '024 123 4567',
    phoneVerificationRequired: true,
    everydayServiceKinds: ['AIRTIME', 'DATA', 'ECG', 'WATER', 'TV'],
    offRampMethods: ['Mobile money (simulated)', 'Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: true },
  },
  {
    countryCode: 'NG',
    countryName: 'Nigeria',
    region: 'AFRICA',
    currency: 'NGN',
    currencySymbol: '\u20a6',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+234',
    nationalDigitsMin: 10,
    nationalDigitsMax: 10,
    phoneExample: '0803 123 4567',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Local bank transfer (simulated)', 'Mobile wallet (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'KE',
    countryName: 'Kenya',
    region: 'AFRICA',
    currency: 'KES',
    currencySymbol: 'KSh',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+254',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '0712 345 678',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Mobile money (simulated)', 'Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'ZA',
    countryName: 'South Africa',
    region: 'AFRICA',
    currency: 'ZAR',
    currencySymbol: 'R',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+27',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '082 123 4567',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'UG',
    countryName: 'Uganda',
    region: 'AFRICA',
    currency: 'UGX',
    currencySymbol: 'USh',
    currencyDecimals: 0,
    usdcReferenceOneToOne: false,
    callingCode: '+256',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '0772 123 456',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Mobile money (simulated)', 'Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'RW',
    countryName: 'Rwanda',
    region: 'AFRICA',
    currency: 'RWF',
    currencySymbol: 'RF',
    currencyDecimals: 0,
    usdcReferenceOneToOne: false,
    callingCode: '+250',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '0788 123 456',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Mobile money (simulated)', 'Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'TZ',
    countryName: 'Tanzania',
    region: 'AFRICA',
    currency: 'TZS',
    currencySymbol: 'TSh',
    currencyDecimals: 0,
    usdcReferenceOneToOne: false,
    callingCode: '+255',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '0712 345 678',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Mobile money (simulated)', 'Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'CI',
    countryName: 'Cote d\'Ivoire',
    region: 'AFRICA',
    currency: 'XOF',
    currencySymbol: 'CFA',
    currencyDecimals: 0,
    usdcReferenceOneToOne: false,
    callingCode: '+225',
    nationalDigitsMin: 10,
    nationalDigitsMax: 10,
    phoneExample: '07 12 34 56 78',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Mobile money (simulated)', 'Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'SN',
    countryName: 'Senegal',
    region: 'AFRICA',
    currency: 'XOF',
    currencySymbol: 'CFA',
    currencyDecimals: 0,
    usdcReferenceOneToOne: false,
    callingCode: '+221',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '77 123 45 67',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Mobile money (simulated)', 'Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'EG',
    countryName: 'Egypt',
    region: 'AFRICA',
    currency: 'EGP',
    currencySymbol: 'EGP',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+20',
    nationalDigitsMin: 10,
    nationalDigitsMax: 10,
    phoneExample: '0100 123 4567',
    phoneVerificationRequired: true,
    everydayServiceKinds: [],
    offRampMethods: ['Local bank transfer (simulated)', 'Mobile wallet (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'US',
    countryName: 'United States',
    region: 'NORTH_AMERICA',
    currency: 'USD',
    currencySymbol: '$',
    currencyDecimals: 2,
    usdcReferenceOneToOne: true,
    callingCode: '+1',
    nationalDigitsMin: 10,
    nationalDigitsMax: 10,
    phoneExample: '415 555 0199',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['ACH bank transfer (simulated)', 'Wire transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'GB',
    countryName: 'United Kingdom',
    region: 'EUROPE',
    currency: 'GBP',
    currencySymbol: '\u00a3',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+44',
    nationalDigitsMin: 10,
    nationalDigitsMax: 10,
    phoneExample: '07700 900123',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['Faster Payments bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'CA',
    countryName: 'Canada',
    region: 'NORTH_AMERICA',
    currency: 'CAD',
    currencySymbol: 'CA$',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+1',
    nationalDigitsMin: 10,
    nationalDigitsMax: 10,
    phoneExample: '416 555 0199',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['Interac / EFT bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'DE',
    countryName: 'Germany',
    region: 'EUROPE',
    currency: 'EUR',
    currencySymbol: '\u20ac',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+49',
    nationalDigitsMin: 9,
    nationalDigitsMax: 12,
    phoneExample: '0151 2345 6789',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['SEPA bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'FR',
    countryName: 'France',
    region: 'EUROPE',
    currency: 'EUR',
    currencySymbol: '\u20ac',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+33',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '06 12 34 56 78',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['SEPA bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'NL',
    countryName: 'Netherlands',
    region: 'EUROPE',
    currency: 'EUR',
    currencySymbol: '\u20ac',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+31',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '06 1234 5678',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['SEPA bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'IE',
    countryName: 'Ireland',
    region: 'EUROPE',
    currency: 'EUR',
    currencySymbol: '\u20ac',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+353',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '087 123 4567',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['SEPA bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'AU',
    countryName: 'Australia',
    region: 'ASIA_PACIFIC',
    currency: 'AUD',
    currencySymbol: 'A$',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+61',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '0412 345 678',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['NPP / Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'SG',
    countryName: 'Singapore',
    region: 'ASIA_PACIFIC',
    currency: 'SGD',
    currencySymbol: 'S$',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+65',
    nationalDigitsMin: 8,
    nationalDigitsMax: 8,
    phoneExample: '9123 4567',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['FAST bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
  {
    countryCode: 'AE',
    countryName: 'United Arab Emirates',
    region: 'MIDDLE_EAST',
    currency: 'AED',
    currencySymbol: 'AED',
    currencyDecimals: 2,
    usdcReferenceOneToOne: false,
    callingCode: '+971',
    nationalDigitsMin: 9,
    nationalDigitsMax: 9,
    phoneExample: '050 123 4567',
    phoneVerificationRequired: false,
    everydayServiceKinds: [],
    offRampMethods: ['Local bank transfer (simulated)'],
    features: { ...GLOBAL_CORE, everydayServices: false },
  },
];

const BY_CODE = new Map<string, CountryConfig>(COUNTRIES.map((c) => [c.countryCode, c]));

export const DEFAULT_COUNTRY_CODE = 'GH';

export function listSupportedCountries(): CountryConfig[] {
  return COUNTRIES.map((c) => ({
    ...c,
    everydayServiceKinds: [...c.everydayServiceKinds],
    offRampMethods: [...c.offRampMethods],
    features: { ...c.features },
  }));
}

export function getCountryConfig(rawCode: string | null | undefined): CountryConfig | null {
  if (!rawCode) return null;
  const code = rawCode.trim().toUpperCase();
  const hit = BY_CODE.get(code);
  if (!hit) return null;
  return {
    ...hit,
    everydayServiceKinds: [...hit.everydayServiceKinds],
    offRampMethods: [...hit.offRampMethods],
    features: { ...hit.features },
  };
}

export function resolveCountryConfig(rawCode: string | null | undefined): CountryConfig {
  return getCountryConfig(rawCode) ?? getCountryConfig(DEFAULT_COUNTRY_CODE)!;
}

export function isSupportedCountryCode(rawCode: string | null | undefined): boolean {
  if (!rawCode) return false;
  return BY_CODE.has(rawCode.trim().toUpperCase());
}

export function isEverydayServiceKind(kind: string): boolean {
  return EVERYDAY_SERVICE_KINDS.has(kind.trim().toUpperCase());
}

export function normalizeCountryPhone(countryCode: string, raw: string): string | null {
  const cfg = getCountryConfig(countryCode);
  if (!cfg) return null;
  const compact = raw.replace(/[\s().-]/g, '');
  if (!compact) return null;
  const dialDigits = cfg.callingCode.slice(1);
  let national: string | null = null;
  if (compact.startsWith(`+${dialDigits}`)) {
    national = compact.slice(dialDigits.length + 1);
  } else if (compact.startsWith(dialDigits) && compact.length >= dialDigits.length + cfg.nationalDigitsMin) {
    national = compact.slice(dialDigits.length);
  } else if (compact.startsWith('0')) {
    national = compact.slice(1);
  } else if (/^\d+$/.test(compact)) {
    national = compact;
  }
  if (!national || !/^\d+$/.test(national)) return null;
  if (national.length < cfg.nationalDigitsMin || national.length > cfg.nationalDigitsMax) return null;
  if (cfg.countryCode !== 'CI' && national.startsWith('0')) return null;
  const e164 = `+${dialDigits}${national}`;
  if (!/^\+[1-9][0-9]{6,14}$/.test(e164)) return null;
  return e164;
}

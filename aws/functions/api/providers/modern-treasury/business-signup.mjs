/**
 * Company sign-up and payee identity checks at Modern Treasury, in Moov's format. Pure: no network, no database.
 *
 * A company is a "legal entity" there. It stays a draft while ChecksOps saves the business, its people, answers,
 * documents and terms one at a time, as it does with Moov, and is sent for review only once nothing is missing.
 * After that Modern Treasury holds the details and later edits answer 409 "profile locked", which ChecksOps'
 * onboarding code already knows from Moov.
 *
 * Payees: Modern Treasury asks for identity checks and terms only from account holders, not from people who are only
 * paid (docs/embed-terms-of-use). ChecksOps checks every payee through Moov today, so payees get the same check here.
 *
 * The caller must never log a request built here: it can hold an EIN, SSN or date of birth.
 */
import { MERCHANT_CAPABILITIES } from '../parity/moov-capabilities.mjs';
import { ModernTreasuryError } from './client.mjs';

/** Refused here, before anything is sent: a 422, as Moov answers details it cannot take. */
const invalid = (code) => { throw new ModernTreasuryError(code, { status: 422, code }); };
const present = (object) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/** NAICS codes offered in place of Moov's industry list. The saved value is `naics-<code>`. */
export const INDUSTRIES = Object.freeze([
  ['524291', 'Claims adjusting (public adjusters)', 'Insurance'],
  ['524298', 'Other insurance services', 'Insurance'],
  ['238160', 'Roofing contractors', 'Construction'],
  ['236118', 'Residential remodelers', 'Construction'],
  ['238990', 'Other specialty trade contractors', 'Construction'],
  ['562910', 'Remediation services', 'Restoration'],
  ['541110', 'Law offices', 'Legal'],
].map(([code, displayName, category]) => Object.freeze({ industry: `naics-${code}`, displayName, category })));

const STRUCTURE = Object.freeze({
  soleProprietorship: 'sole_proprietorship',
  trust: 'trust',
  llc: 'llc',
  publicCorporation: 'corporation',
  privateCorporation: 'corporation',
  partnership: 'partnership',
  unincorporatedNonProfit: 'non_profit',
  incorporatedNonProfit: 'non_profit',
});

const phoneOf = (phone) => {
  const digits = String(phone?.number ?? '').replace(/\D/g, '');
  return digits.length === 10 ? [{ phone_number: `+1${digits}` }] : undefined;
};
const addressOf = (a, type) => (a?.addressLine1 ? [present({
  line1: a.addressLine1, line2: a.addressLine2, locality: a.city, region: a.stateOrProvince, postal_code: a.postalCode, country: a.country ?? 'US',
  address_types: [type], primary: true,
})] : undefined);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Moov's business profile (onboarding/moov-sync.mjs businessProfileBody) as legal entity fields. */
export function businessFields(b) {
  if (b.businessType !== undefined && !STRUCTURE[b.businessType]) invalid('business_type_not_supported');
  const ein = b.taxID?.ein?.number;
  const naics = /^naics-(\d{6})$/.exec(b.industry ?? '');
  return present({
    business_name: b.legalBusinessName,
    doing_business_as_names: b.doingBusinessAs ? [b.doingBusinessAs] : undefined,
    legal_structure: STRUCTURE[b.businessType],
    business_description: b.description,
    website: b.website,
    email: b.email,
    phone_numbers: phoneOf(b.phone),
    addresses: addressOf(b.address, 'business'),
    identifications: ein ? [{ id_type: 'us_ein', id_number: String(ein).replace(/\D/g, '') }] : undefined,
    industry_classifications: naics ? [{ classification_type: 'naics', classification_codes: [naics[1]] }] : undefined,
    // ChecksOps does not ask these two yet. Moov never needed them.
    date_formed: DATE_RE.test(b.dateFormed ?? '') ? b.dateFormed : undefined,
    intended_use: b.intendedUse,
  });
}

/** A person's own details, as Moov sends them for a payee or a representative. */
export function personFields(p) {
  const born = p.birthDate;
  const ssn = p.governmentID?.ssn?.full;
  return present({
    first_name: p.name?.firstName,
    last_name: p.name?.lastName,
    email: p.email,
    phone_numbers: phoneOf(p.phone),
    addresses: addressOf(p.address, 'residential'),
    date_of_birth: born ? `${born.year}-${String(born.month).padStart(2, '0')}-${String(born.day).padStart(2, '0')}` : undefined,
    identifications: ssn ? [{ id_type: 'us_ssn', id_number: String(ssn).replace(/\D/g, '') }] : undefined,
  });
}

/** Modern Treasury allows an SSN or EIN on one record only. Its answer does not say which of the two is wrong, nor do we. */
export const TAX_NUMBER_REFUSED = 'This SSN or EIN was not accepted. Check the number. If it is right, it may already be in use on another account: contact support.';
/** Where Moov names a refused number. The screens turn these names into "EIN" and "Social Security number". */
const REFUSED_FIELD = Object.freeze({
  business: { profile: { business: { taxID: TAX_NUMBER_REFUSED } } },
  individual: { individual: { ssn: TAX_NUMBER_REFUSED } },
  representative: { governmentID: { ssn: TAX_NUMBER_REFUSED } },
});
/** The Moov-shaped fields for a refused tax number, or null when something else was refused. */
export function refusedTaxNumber(error, kind) {
  const field = String(error?.parameter ?? '');
  if (error?.status !== 422 || !/identification|id_number/i.test(field)) return null;
  return REFUSED_FIELD[/child|association/i.test(field) ? 'representative' : kind];
}

/** Whether these are the details already sent. The SSN cannot be compared: Modern Treasury does not give it back. */
export const samePerson = (entity, fields) => ['first_name', 'last_name', 'date_of_birth'].every((k) => entity[k] === fields[k])
  && ['line1', 'postal_code'].every((k) => entity.addresses?.[0]?.[k] === fields.addresses?.[0]?.[k]);

/** Moov's representative body as { person, link }: the person's own fields, and how they relate to the company. */
export function representativeFields(rep) {
  const roles = [
    ...(rep.responsibilities?.isOwner ? ['beneficial_owner'] : []),
    ...(rep.responsibilities?.isController ? ['control_person'] : []),
  ];
  if (!roles.length) invalid('person_needs_a_role');
  return {
    person: personFields(rep),
    link: present({
      relationship_types: roles,
      ownership_percentage: rep.responsibilities?.isOwner ? rep.responsibilities.ownershipPercentage : undefined,
      title: rep.responsibilities?.jobTitle,
    }),
  };
}

/** Never the SSN or date of birth, which Modern Treasury can return for a person. */
export const moovRepresentative = (link) => ({
  representativeID: link.child_legal_entity.id,
  name: { firstName: link.child_legal_entity.first_name, lastName: link.child_legal_entity.last_name },
  responsibilities: {
    isOwner: link.relationship_types.includes('beneficial_owner'),
    isController: link.relationship_types.includes('control_person'),
    ...(link.ownership_percentage ? { ownershipPercentage: link.ownership_percentage } : {}),
    ...(link.title ? { jobTitle: link.title } : {}),
  },
});

const RANGE_TOP = Object.freeze({
  'under-10k': 10_000, '10k-50k': 50_000, '50k-100k': 100_000, '100k-250k': 250_000, '250k-500k': 500_000, '500k-1m': 1_000_000, '1m-5m': 5_000_000,
});
/**
 * One monthly dollar figure from the two ranges the company picked: the top of the larger one, so it is never
 * understated. "Over $5 million" has no top, so an exact amount must be asked for instead.
 */
export function expectedVolume(answers) {
  const tops = ['sendFunds', 'collectFunds'].map((side) => RANGE_TOP[answers?.[side]?.ach?.estimatedActivity?.monthlyVolumeRange]);
  if (tops.some((n) => n === undefined)) invalid('monthly_volume_amount_needed');
  return Math.max(...tops);
}

const DOCUMENT_TYPE = Object.freeze({ proof_of_address: 'proof_of_address' });
/** The ChecksOps purpose rides in Moov's file comment: `checksops:<purpose>:<document id>`. */
export function documentFields(form) {
  let metadata;
  try { metadata = JSON.parse(form.get('metadata') ?? '{}'); } catch { metadata = {}; }
  const purpose = /^checksops:([a-z0-9_]+):/.exec(metadata.comment ?? '')?.[1] ?? null;
  return { representativeId: metadata.representative_id ?? null, documentType: DOCUMENT_TYPE[purpose] ?? 'generic' };
}

/** What Modern Treasury still needs before a draft may be sent for review. Names only, never values. */
export function missingForReview(entity, documents) {
  const has = (list) => Array.isArray(list) && list.length > 0;
  const holds = (type) => (entity.identifications ?? []).some((i) => i.id_type === type && !i.discarded_at);
  const names = (checks) => checks.filter(([, ok]) => !ok).map(([name]) => name);
  // Moov's own names: the pay-setup page and its log already read them.
  if (entity.legal_entity_type === 'individual') {
    return names([
      ['individual.firstname', entity.first_name],
      ['individual.lastname', entity.last_name],
      ['individual.email', entity.email],
      ['individual.mobile', has(entity.phone_numbers)],
      ['individual.address', has(entity.addresses)],
      ['individual.birthdate', entity.date_of_birth],
      ['individual.ssn', holds('us_ssn')],
      ['account.tos', entity.terms_of_use?.accepted_at],
    ]);
  }
  const people = (entity.legal_entity_associations ?? []).filter((l) => !l.discarded_at);
  return names([
    ['business.legal_name', entity.business_name],
    ['business.type', entity.legal_structure],
    ['business.description', entity.business_description],
    ['business.address', has(entity.addresses)],
    ['business.ein', holds('us_ein')],
    ['business.industry', has(entity.industry_classifications)],
    ['business.date_formed', entity.date_formed],
    ['business.intended_use', entity.intended_use],
    ['underwriting.monthly_volume', Number.isInteger(entity.expected_activity_volume)],
    ['representatives', people.length > 0],
    ['document.proof_of_address', documents.some((d) => d.document_type === 'proof_of_address' && !d.discarded_at)],
    ['terms_of_service', entity.terms_of_use?.accepted_at],
  ]);
}

/** Moov's capability list from the one status a company or payee has here. */
export function moovCapabilities(entity, missing = [], names = MERCHANT_CAPABILITIES) {
  const status = { active: 'enabled', pending: 'pending' }[entity.status] ?? 'disabled';
  return names.map((capability) => ({
    capability, status, ...(missing.length ? { requirements: { currentlyDue: missing } } : {}),
  }));
}

const VERIFICATION = Object.freeze({ active: 'verified', pending: 'pending', denied: 'failed' });
/** The parts of a Moov account that say how far sign-up has got. */
export const moovSignupState = (entity) => ({
  accountType: entity.legal_entity_type,
  verification: { verificationStatus: VERIFICATION[entity.status] ?? 'unverified' },
  ...(entity.status === 'suspended' ? { disabledOn: entity.updated_at } : {}),
  ...(entity.terms_of_use?.accepted_at ? { termsOfService: { acceptedDate: entity.terms_of_use.accepted_at } } : {}),
});

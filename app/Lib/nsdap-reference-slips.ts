// Reference slips put the name in two different columns. These hints route
// frames to review without establishing a target or overriding a reading.
const headingPairs = [
  ['see under', 'birth'],
  // The ending of birth often reads as nth or vth on faint slips.
  ['see under', 'date of bi'],
  ['see under', 'place of bi'],
  ['see under', 'first name'],
  // The destination is often faint. The two columns and either birth
  // heading still distinguish these forms from German membership cards.
  ['first name', 'date of birth'],
  ['first name', 'place of birth'],
  ['date of birth', 'place of birth'],
  ['hinweis', 'siehe unter'],
  ['hinweis', 'siche unter'],
] as const

// The Document Center stamp can outlast both headings. Match the postal
// code and US Army imprint together, allowing common OCR substitutions.
// Use the same character classes for JavaScript and SQLite GLOB.
const imprints = ['us-ary', 'us-ar[a-z]y'].map(army => `apo [7tvy][4ahw]2 ${army}[^a-z]`)
const stamp = new RegExp(imprints.join('|'))

export function hasReferenceSlipHints(text: string) {
  const lower = text.toLowerCase()
  return headingPairs.some(([a, b]) => lower.includes(a) && lower.includes(b)) || stamp.test(`${lower} `)
}

const pairedHeadings = headingPairs.map(([a, b]) =>
  `(p.raw_text LIKE '%${a}%' AND p.raw_text LIKE '%${b}%')`).join(' OR ')

const stamped = imprints.map(pattern => `(lower(p.raw_text) || ' ') GLOB '*${pattern}*'`).join(' OR ')

export const referenceSlipCandidate = `(
  p.cross_reference IS NULL AND p.repeat_of IS NULL AND p.crossed_out_card IS NULL
  AND p.partial_cards IS NULL
  AND (${pairedHeadings} OR (p.raw_text LIKE '%APO %US-AR%' AND (${stamped})))
  AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM nsdap_members WHERE nara_page_id = p.id)
)`

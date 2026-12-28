// Reference slips put the name in two different columns. Require
// independent headings before routing a frame to visual review. These OCR
// hints never establish the target or override an existing card reading.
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

export function hasSlipHeadings(text: string) {
  const lower = text.toLowerCase()
  return headingPairs.some(([a, b]) => lower.includes(a) && lower.includes(b))
}

const pairedHeadings = headingPairs.map(([a, b]) =>
  `(p.raw_text LIKE '%${a}%' AND p.raw_text LIKE '%${b}%')`).join(' OR ')

export const referenceSlipCandidate = `(
  p.cross_reference IS NULL AND p.repeat_of IS NULL AND p.crossed_out_card IS NULL
  AND p.partial_cards IS NULL AND (${pairedHeadings})
  AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM nsdap_members WHERE nara_page_id = p.id)
)`

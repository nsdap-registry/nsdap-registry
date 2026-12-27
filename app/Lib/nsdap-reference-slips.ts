// English finding aids put the name in two different columns. Require
// independent headings before routing a frame to visual review. These OCR
// hints never establish the target or override an existing card reading.
export const referenceSlipCandidate = `(
  p.cross_reference IS NULL AND p.repeat_of IS NULL AND p.crossed_out_card IS NULL
  AND p.partial_cards IS NULL AND (
    (p.raw_text LIKE '%see under%' AND (p.raw_text LIKE '%birth%' OR p.raw_text LIKE '%first name%'))
    OR (p.raw_text LIKE '%date of birth%' AND p.raw_text LIKE '%place of birth%')
  )
  AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM nsdap_members WHERE nara_page_id = p.id)
)`

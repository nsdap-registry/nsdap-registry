export const VALID_PROFESSION_ABBR_RE = /^(?:Kfm|Ing|Arb|Ang|Ldw|Bmt|Gend|Insp|Krim|Reg|Rt|Techn|Kaufm|Landw)\.?$/i

/**
 * Known German occupations that occasionally bleed into `Ortsgr.`/`Geb.-Ort` or
 * trail behind the street address in `Wohnung:` on MFKL cards.
 */
export const OCCUPATION_NOUNS = new Set([
  'angestellter', 'apotheker', 'arbeiter', 'architekt', 'arzt', 'assistent',
  'bäcker', 'bauer', 'bauingen', 'bauingenieur', 'bautechniker', 'beamter',
  'betriebsleit', 'betriebsleiter', 'buchhalter', 'direktor', 'dreher',
  'elektriker', 'fabrikant', 'fleischer', 'gärtner', 'gastwirt', 'geselle',
  'händler', 'hausfrau', 'heizer', 'ingenieur', 'inspektor', 'jurist',
  'kaufmann', 'kellner', 'knecht', 'konstrukteur', 'kraftfahrer', 'kutscher', 'landwirt',
  'lehrer', 'lehrling', 'magd', 'maler', 'maurer', 'mechaniker', 'meister',
  'metzger', 'obermeister', 'offizier', 'pfarrer', 'prokurist', 'reisender', 'rentner',
  'schlosser', 'schmied', 'schneider', 'schreiner', 'schuhmacher', 'schüler',
  'sekretär', 'soldat', 'student', 'techniker', 'tischler', 'verkäufer',
  'werkmeister', 'wirt', 'witwe', 'zimmermann',
])

// These additional printed forms are useful as positive evidence on the
// occupation line, without changing how the parser filters place names.
const printedForms = new Set([
  'Angestellte', 'Arbeiterin', 'Bahnarbeiter', 'Bergmann', 'Büroangestellte',
  'Ehefrau', 'Kauffrau', 'Lehrerin', 'Schuldiener', 'Schülerin', 'Stenotypistin',
  'Uhrmacher', 'Verkäuferin',
])

export function isPrintedOccupation(text: string): boolean {
  if (text.endsWith('.'))
    return VALID_PROFESSION_ABBR_RE.test(text)
  if (!/^[A-ZÄÖÜ][a-zäöüß]+$/.test(text) || text === 'Betriebsleit' || text === 'Bauingen')
    return false
  return OCCUPATION_NOUNS.has(text.toLowerCase()) || printedForms.has(text)
}

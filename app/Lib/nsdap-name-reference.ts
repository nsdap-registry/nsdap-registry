/** A legacy strip can end at the surname. A spaced surname or a
 * neighboring number supplies no evidence of a second name. */
export function isPartialNameReference(field: string, text: string): boolean {
  if (field !== 'name')
    return false
  const words = text.normalize('NFC').split(/[,\s]+/).filter(word => /\p{L}/u.test(word))
  return words.length < 2 || words.every(word => !/\p{L}.*\p{L}/u.test(word))
}

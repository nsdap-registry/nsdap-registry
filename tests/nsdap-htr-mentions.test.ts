import { expect, test } from 'bun:test'
import { extractRollSurnamesFromPages } from '../app/Lib/nsdap-htr'

for (const extra of [0, 41, 42, 80]) {
  test(`standalone surnames retain German boundaries and label order with ${extra} other labels`, () => {
    const names = ['Adler', 'Adler-bach', 'Adleré', 'Adlerébach', 'Adlerbach', 'Adameiß', 'Adameißen']
    for (let i = 0; i < extra; i++)
      names.push('Adler' + String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26))
    const labels = names.map((name, i) => ({ pageNumber: i + 1, rawText: `Name: ${name} Karl` }))
    const mentions = [
      'Adameißen Adler-bach / Adlerébach Adlerébach',
      'ßAdler, öAdleré, Adlerbachä. AdameißÜ',
      '1Adameiß\nAdlerbach Adler Adler',
      'Adlerbach! Adleré! Adlerébach!',
      names.toReversed().join(', '),
    ]
    const pages = [...labels, ...mentions.map((rawText, i) => ({ pageNumber: i + 100, rawText }))]
    const hits = extractRollSurnamesFromPages(pages).filter(item => item.page >= 100)
    const expected = mentions.flatMap((line, i) => names
      .filter(name => new RegExp(`(?:^|[^A-Za-zÄÖÜäöüß])${name}(?:$|[^A-Za-zÄÖÜäöüß])`).test(line))
      .map(surname => ({ page: i + 100, surname })))
    expect(hits).toEqual(expected)
  })
}

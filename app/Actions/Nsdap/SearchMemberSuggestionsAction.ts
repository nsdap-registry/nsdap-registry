import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { isKnownSuggestField, parseBoundedInt, suggestMembers } from '../../Lib/nsdap-search'

export default new Action({
  name: 'SearchMemberSuggestionsAction',
  description: 'Typeahead suggestions from SearchHQ with SQLite fallback',
  method: 'GET',

  async handle(request) {
    const fieldKey = String(request.get('field') ?? 'q').trim() || 'q'
    const q = String(request.get('q') ?? '').trim()
    const limit = parseBoundedInt(request.get('limit'), 12, 1, 30)

    if (!isKnownSuggestField(fieldKey))
      return response.json({ suggestions: [], error: 'Unknown field' }, 400)

    if (!q)
      return response.json({ suggestions: [] })

    try {
      const suggestions = await suggestMembers(fieldKey, q, limit)
      return response.json({ suggestions })
    }
    catch (err) {
      console.warn('[nsdap-suggest] suggestion query failed:', err)
      return response.json({ suggestions: [], error: 'Suggestions temporarily unavailable.' }, 503)
    }
  },
})

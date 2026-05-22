export default new Action({
  name: 'SearchMembersAction',
  description: 'Search and filter NSDAP membership records from the normalized registry',
  method: 'GET',

  async handle(request: RequestInstance) {
    const q = String(request.get('q') ?? '').trim()
    const surname = String(request.get('surname') ?? '').trim()
    const givenName = String(request.get('givenName') ?? request.get('given_name') ?? '').trim()
    const birthPlace = String(request.get('birthPlace') ?? request.get('birth_place') ?? '').trim()
    const profession = String(request.get('profession') ?? '').trim()
    const localGroup = String(request.get('localGroup') ?? request.get('local_group') ?? '').trim()
    const membershipNumber = request.get('membershipNumber') ?? request.get('membership_number')
    const birthYearFrom = request.get('birthYearFrom') ? Number(request.get('birthYearFrom')) : undefined
    const birthYearTo = request.get('birthYearTo') ? Number(request.get('birthYearTo')) : undefined
    const sort = String(request.get('sort') ?? 'surname')
    const limit = Math.min(Number(request.get('limit') ?? 50), 200)
    const offset = Number(request.get('offset') ?? 0)

    let qb = NsdapMember.query()

    if (membershipNumber) {
      qb = qb.where('membership_number', Number(membershipNumber))
    }

    if (q) {
      const like = `%${q.toLowerCase()}%`
      qb = qb.whereGroup((b: any) =>
        b
          .whereLike('surname', like)
          .orWhereLike('given_name', like)
          .orWhereLike('birth_place', like)
          .orWhereLike('profession', like)
          .orWhereLike('local_group', like)
          .orWhereLike('residence', like),
      )
    }

    if (surname) qb = qb.whereLike('surname', `%${surname.toLowerCase()}%`)
    if (givenName) qb = qb.whereLike('given_name', `%${givenName.toLowerCase()}%`)
    if (birthPlace) qb = qb.whereLike('birth_place', `%${birthPlace.toLowerCase()}%`)
    if (profession) qb = qb.whereLike('profession', `%${profession.toLowerCase()}%`)
    if (localGroup) qb = qb.whereLike('local_group', `%${localGroup.toLowerCase()}%`)

    if (birthYearFrom != null || birthYearTo != null) {
      if (birthYearFrom != null) qb = qb.where('birth_date', '>=', `${birthYearFrom}-01-01`)
      if (birthYearTo != null) qb = qb.where('birth_date', '<=', `${birthYearTo}-12-31`)
    }

    const sortMap: Record<string, [string, 'asc' | 'desc']> = {
      surname: ['surname', 'asc'],
      admission: ['admission_date', 'desc'],
      birth: ['birth_date', 'asc'],
      number: ['membership_number', 'asc'],
      newest: ['created_at', 'desc'],
    }
    const [sortCol, sortDir] = sortMap[sort] ?? sortMap.surname
    qb = qb.orderBy(sortCol, sortDir)

    const countQb = NsdapMember.query()
    if (membershipNumber) countQb.where('membership_number', Number(membershipNumber))
    const total = await countQb.count()
    const data = toAttrs(await qb.limit(limit).offset(offset).get())

    const facets = {
      birthPlaces: toAttrs(
        await NsdapMember.query()
          .select(['birth_place'])
          .whereNotNull('birth_place')
          .groupBy('birth_place')
          .orderBy('birth_place', 'asc')
          .limit(40)
          .get(),
      ).map((r: any) => r.birth_place).filter(Boolean),
      professions: toAttrs(
        await NsdapMember.query()
          .select(['profession'])
          .whereNotNull('profession')
          .groupBy('profession')
          .orderBy('profession', 'asc')
          .limit(40)
          .get(),
      ).map((r: any) => r.profession).filter(Boolean),
    }

    return response.json({
      data,
      facets,
      meta: { total, limit, offset, sort },
    })
  },
})

export default new Action({
  name: 'SetLocaleAction',
  description: 'Persist locale preference in a cookie and redirect back',
  method: 'GET',

  async handle(request: RequestInstance) {
    const locale = String(request.param('locale') ?? '')
    if (locale !== 'de' && locale !== 'en') {
      return response.redirect('/')
    }

    const referer = request.header('referer')
    let target = '/'
    if (referer) {
      try {
        const ref = new URL(referer)
        if (!ref.pathname.startsWith('/locale/')) {
          ref.searchParams.set('locale', locale)
          target = `${ref.pathname}${ref.search}`
        }
      }
      catch {
        target = '/'
      }
    }

    const res = response.redirect(target)
    res.headers.append(
      'Set-Cookie',
      `locale=${locale}; Path=/; Max-Age=31536000; SameSite=Lax`,
    )
    return res
  },
})

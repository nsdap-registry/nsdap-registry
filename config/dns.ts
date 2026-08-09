import type { DnsConfig } from '@stacksjs/types'

/**
 * **DNS Options**
 *
 * Only this project's own records.
 *
 * `stacksjs.com` is a shared zone: the apex, `www`, the mail records and a
 * dozen sibling tenants all live in it, and this project owns none of them.
 * `buddy dns:sync` is additive and never deletes or overwrites, but the
 * scaffold's defaults (an apex A record pointing at `10.0.0.1`, and `www`
 * aliased to it) are exactly the kind of thing that should never be offered to
 * a live zone in the first place. They are removed rather than left to be
 * skipped by luck.
 *
 * The record below points the registry's subdomain at the shared Hetzner box
 * that rpx fronts, which is the same address the apex already resolves to.
 */
export default {
  a: [
    {
      name: 'nsdap',
      address: '178.105.248.188',
      ttl: 300,
    },
  ],
  aaaa: [],
  cname: [],
  mx: [],
  txt: [],

  nameservers: ['ns-1731.awsdns-24.co.uk', 'ns-355.awsdns-44.com', 'ns-536.awsdns-03.net', 'ns-1395.awsdns-46.org'],
} satisfies DnsConfig

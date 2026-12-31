// Only the owning worker can release a reservation. IS also gives a
// definite false on the missing side of a PDF or TIFF left join.
export const sourceReservedSql = `(r.harvest_status IS 'downloading'
  OR r.harvest_owner IS NOT NULL OR r.harvest_expires_at IS NOT NULL
  OR a.extract_status IS 'extracting' OR a.extract_owner IS NOT NULL OR a.extract_expires_at IS NOT NULL)`

export const scanReservedSql = `(t.status IS 'extracting' OR t.owner IS NOT NULL OR t.expires_at IS NOT NULL)`

import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { claimTiffs, planTiffs, releaseTiffs, renewTiffs, saveTiff } from '../app/Lib/nara-tiff-harvest'
import { expect, test } from 'bun:test'
import { inspectTiff, tiffManifest, transferTiff } from '../app/Lib/nara-tiff'

const roll = {
  na_id: 100, collection: 'MFKL', roll_label: 'A0001', title: 'A3340-MFKL: Number A0001',
  object_count: 2, pdf_url: null, pdf_bytes: null,
}
function scan(page: number, digits = 5) {
  const folder = 'A3340-MFKL-A0001'
  const filename = `${folder}-${String(page).padStart(digits, '0')}.tif`
  return {
    objectId: String(100 + page), objectType: 'Image (TIFF)', objectFilename: filename,
    objectUrl: `https://catalog.archives.gov/medialz/dc-metro/rg-242/12044361/A3340-MFKL/${folder}/${filename}`,
    objectFileSize: 16678908,
  }
}

test('TIFF-only rolls retain each source, sequence and catalog size separately from measured bytes', () => {
  for (const digits of [4, 5]) {
    const objects = [scan(1, digits), scan(2, digits)]
    const files = tiffManifest(roll, objects)
    expect(files.map(f => f.page)).toEqual([1, 2])
    expect(files[1]).toEqual({
      page: 2, objectId: '102', catalogBytes: 16678908, source: objects[1]!.objectUrl,
      key: 'nara/rg-242/12044361/A3340-MFKL/A3340-MFKL-A0001/' + objects[1]!.objectFilename,
    })
  }
})

test('reject mixed sources, reordered or duplicated pages, changed keys and missing scans', () => {
  const a = scan(1)
  const b = scan(2)
  for (const files of [[a], [a, a], [b, a], [a, scan(3)], [a, scan(2, 4)]])
    expect(() => tiffManifest(roll, files)).toThrow()
  for (const change of [{ objectType: 'PDF' }, { objectUrl: b.objectUrl + '?test' }, { objectId: a.objectId },
    { objectFilename: a.objectFilename }, { objectFileSize: -1 }, { objectUrl: b.objectUrl.replace('archives.gov', 'example.com') }])
    expect(() => tiffManifest(roll, [a, { ...b, ...change }])).toThrow()
  for (const change of [{ collection: 'MFOK' }, { roll_label: '../' }, { pdf_url: 'other.pdf' }])
    expect(() => tiffManifest({ ...roll, ...change }, [a, b])).toThrow()
})

function exampleTiff(little: boolean) {
  const file = new Uint8Array(154)
  const view = new DataView(file.buffer)
  function short(at: number, value: number) { view.setUint16(at, value, little) }
  function long(at: number, value: number) { view.setUint32(at, value, little) }
  short(0, little ? 0x4949 : 0x4D4D)
  short(2, 42)
  long(4, 8)
  const tags = [[256, 5], [257, 4], [258, 8], [259, 1], [262, 1], [273, 134], [277, 1], [278, 4], [279, 20], [339, 1]]
  short(8, tags.length)
  for (const [i, [tag, value]] of tags.entries()) {
    const pos = 10 + i * 12
    short(pos, tag)
    short(pos + 2, tag === 273 ? 4 : 3)
    long(pos + 4, 1)
    if (tag === 273)
      long(pos + 8, value)
    else
      short(pos + 8, value)
  }
  return file
}

test('verify an uncompressed grayscale raster against the actual TIFF, including byte order', () => {
  for (const little of [true, false]) {
    const bytes = exampleTiff(little)
    expect(inspectTiff(bytes)).toEqual({ width: 5, height: 4, offset: 134 })
    expect(() => inspectTiff(bytes.slice(0, -1))).toThrow()
    expect(() => inspectTiff(bytes.slice(0, 33))).toThrow()
    for (const index of [0, 2, 4, 8, 18, 30, 42, 54, 66, 78, 90, 102, 114, 126, 130]) {
      const corrupt = bytes.slice()
      corrupt[index] ^= 2
      expect(() => inspectTiff(corrupt)).toThrow()
    }
  }
})

function fixture() {
  const db = new Database(':memory:')
  const directory = join(import.meta.dir, '..', 'database', 'migrations')
  for (const file of readdirSync(directory).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(join(directory, file), 'utf8'))
  db.run("INSERT INTO nara_rolls (na_id, collection, roll_label, title, object_count, harvest_status) VALUES (100, 'MFKL', 'A0001', ?, 2, 'failed')", [roll.title])
  return db
}
const objects = [scan(1), scan(2)]
const source = { roll, objects }
const proof = { sha256: 'a'.repeat(64), bytes: 154, bucket: 'archive' }

test('only verified TIFF checkpoints advance a roll, including retry after a failure', () => {
  const db = fixture()
  const plan = planTiffs(db, source)
  expect(plan.pending.map(x => x.page)).toEqual([1, 2])
  const lease = claimTiffs(db, plan)
  expect(() => claimTiffs(db, plan)).toThrow()
  expect(() => saveTiff(db, lease, plan.pending[1]!, proof)).toThrow()
  expect(() => saveTiff(db, lease, plan.pending[0]!, { ...proof, sha256: 'missing' })).toThrow()
  saveTiff(db, lease, plan.pending[0]!, proof)
  expect(() => saveTiff(db, lease, plan.pending[0]!, proof)).toThrow()
  expect(releaseTiffs(db, lease, 'transfer failed')).toBe('failed')
  expect(() => claimTiffs(db, plan)).toThrow()
  expect(() => planTiffs(db, { roll, objects: [scan(1), { ...scan(2), objectId: '103' }] })).toThrow()
  const retry = planTiffs(db, source)
  expect(retry.pending.map(x => x.page)).toEqual([2])
  const next = claimTiffs(db, retry)
  saveTiff(db, next, retry.pending[0]!, proof)
  expect(releaseTiffs(db, next)).toBe('stored')
  expect(planTiffs(db, source).pending).toHaveLength(0)
  expect(db.query('SELECT count(*) AS n FROM nara_tiff_scans').get()).toEqual({ n: 2 })
  db.close()
})

test('expired TIFF owners cannot write or release after recovery and changed sources halt writes', () => {
  const db = fixture()
  const plan = planTiffs(db, source)
  const first = claimTiffs(db, plan)
  db.run("UPDATE nara_rolls SET harvest_expires_at='2020-01-01'")
  const next = claimTiffs(db, planTiffs(db, source))
  expect(() => renewTiffs(db, first)).toThrow()
  expect(() => releaseTiffs(db, first)).toThrow()
  expect(() => saveTiff(db, first, plan.pending[0]!, proof)).toThrow()
  db.run("UPDATE nara_rolls SET object_count=3")
  expect(() => saveTiff(db, next, plan.pending[0]!, proof)).toThrow()
  expect(db.query('SELECT 1 FROM nara_tiff_scans').get()).toBeNull()
  db.close()
})

test('TIFF transfers verify readback, recover identical objects and refuse to overwrite', async () => {
  const input = exampleTiff(true)
  let stored: Uint8Array | null = null
  let uploads = 0
  let corrupt = false
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method === 'PUT') {
        if (request.headers.get('if-none-match') !== '*' || stored)
          return new Response(null, { status: 412 })
        uploads++
        stored = new Uint8Array(await request.arrayBuffer())
        if (corrupt)
          stored[150] ^= 1
        return new Response(null, { status: 200 })
      }
      const bytes = request.url.endsWith('/scan') ? input : stored
      return bytes ? new Response(bytes, { headers: { 'content-type': 'image/tiff' } }) : new Response(null, { status: 404 })
    },
  })
  try {
    const options = {
      source: new URL('/scan', server.url).href, sign: () => new URL('/stored', server.url).href,
      guard() {}, signal: AbortSignal.timeout(10000),
    }
    await expect(transferTiff({ ...options, guard() { throw new Error('lost') } })).rejects.toThrow('lost')
    expect(uploads).toBe(0)
    const result = await transferTiff(options)
    expect(result).toEqual({ sha256: Bun.SHA256.hash(input, 'hex'), bytes: input.length })
    expect(await transferTiff(options)).toEqual(result)
    expect(uploads).toBe(1)
    stored = null
    corrupt = true
    await expect(transferTiff(options)).rejects.toThrow('differ')
    await expect(transferTiff(options)).rejects.toThrow('differ')
    expect(uploads).toBe(2)
  }
  finally {
    server.stop(true)
  }
})

test('a crash after saving the last scan permits only finalization under a fresh claim', () => {
  const db = fixture()
  const plan = planTiffs(db, source)
  const first = claimTiffs(db, plan)
  for (const file of plan.pending)
    saveTiff(db, first, file, proof)
  expect(() => claimTiffs(db, planTiffs(db, source))).toThrow()
  db.run("UPDATE nara_rolls SET harvest_expires_at='2020-01-01'")
  const retry = planTiffs(db, source)
  expect(retry.pending).toEqual([])
  expect(releaseTiffs(db, claimTiffs(db, retry))).toBe('stored')
  expect(() => claimTiffs(db, planTiffs(db, source))).toThrow()
  db.close()
})

test('an altered saved source blocks the next upload even if the row count is unchanged', () => {
  const db = fixture()
  const plan = planTiffs(db, source)
  const lease = claimTiffs(db, plan)
  saveTiff(db, lease, plan.pending[0]!, proof)
  db.run("UPDATE nara_tiff_scans SET manifest_sha256='other'")
  expect(() => renewTiffs(db, lease)).toThrow()
  expect(() => saveTiff(db, lease, plan.pending[1]!, proof)).toThrow()
  db.close()
})

test('TIFF harvesting waits for a live OCR claim on the same roll', () => {
  const db = fixture()
  const plan = planTiffs(db, source)
  const lease = claimTiffs(db, plan)
  saveTiff(db, lease, plan.pending[0]!, proof)
  releaseTiffs(db, lease)
  db.run(`INSERT INTO nara_tiff_extractions (nara_tiff_scan_id,source_sha256,status,owner,expires_at)
    SELECT id,sha256,'extracting','reader',datetime('now','+10 minutes') FROM nara_tiff_scans`)
  const next = planTiffs(db, source)
  expect(() => claimTiffs(db, next)).toThrow()
  db.run("UPDATE nara_tiff_extractions SET expires_at='2000-01-01'")
  expect(claimTiffs(db, next).owner).toBeTruthy()
  db.close()
})

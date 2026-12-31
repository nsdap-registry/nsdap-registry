import { OcrModel } from 'zig-ocr'

interface Checkpoint {
  mtimeMs: number
  original?: OcrModel
  int8?: OcrModel
}

function close(entry: Checkpoint): void {
  entry.original?.close()
  if (entry.int8 !== entry.original)
    entry.int8?.close()
}

/** Quantization mutates a native handle. Keep conversions separate from the
 * checkpoint as loaded, and share one handle for native INT8 checkpoints. */
export class ResidentModels {
  private readonly entries = new Map<string, Checkpoint>()

  get(path: string, mtimeMs: number, int8: boolean): OcrModel {
    let entry = this.entries.get(path)
    if (entry && entry.mtimeMs !== mtimeMs) {
      this.entries.delete(path)
      close(entry)
      entry = undefined
    }
    const cached = int8 ? entry?.int8 : entry?.original
    if (cached)
      return cached

    const model = OcrModel.load(path)
    try {
      const quantized = model.info().quantized
      if (int8 && !quantized)
        model.quantizeInt8()

      entry ??= { mtimeMs }
      if (!int8 || quantized)
        entry.original = model
      if (int8 || quantized)
        entry.int8 = model
      this.entries.set(path, entry)
      return model
    }
    catch (error) {
      model.close()
      throw error
    }
  }

  clear(): void {
    for (const entry of this.entries.values())
      close(entry)
    this.entries.clear()
  }
}

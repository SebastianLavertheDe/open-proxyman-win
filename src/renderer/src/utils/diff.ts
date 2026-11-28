// Pure line-diff utilities (LCS based) used by the Diff window. No external deps.

export interface DiffLine {
  type: 'same' | 'add' | 'del'
  text: string
  /** 1-based line number in the left ("a") text; set for 'same' and 'del' */
  aLine?: number
  /** 1-based line number in the right ("b") text; set for 'same' and 'add' */
  bLine?: number
}

/** One aligned row of a side-by-side view: null means the side has no line. */
export interface SideRow {
  left: DiffLine | null
  right: DiffLine | null
}

/** Both sides are truncated to this many lines before diffing. */
const MAX_LINES = 5000
/** LCS memoization table cell budget; above this a coarse whole-block diff is emitted. */
const MAX_CELLS = 25_000_000

/**
 * Diff two texts line by line using LCS (memoized DP table).
 * Common prefix/suffix are stripped first to keep the table small;
 * inputs beyond MAX_LINES lines are truncated with a notice line.
 */
export function diffLines(a: string, b: string): DiffLine[] {
  let aLines = a.split('\n')
  let bLines = b.split('\n')
  let truncated = false
  if (aLines.length > MAX_LINES) {
    aLines = aLines.slice(0, MAX_LINES)
    truncated = true
  }
  if (bLines.length > MAX_LINES) {
    bLines = bLines.slice(0, MAX_LINES)
    truncated = true
  }

  const out: DiffLine[] = []

  // common prefix
  let start = 0
  while (start < aLines.length && start < bLines.length && aLines[start] === bLines[start]) {
    out.push({ type: 'same', text: aLines[start], aLine: start + 1, bLine: start + 1 })
    start++
  }
  // common suffix
  let endA = aLines.length
  let endB = bLines.length
  while (endA > start && endB > start && aLines[endA - 1] === bLines[endB - 1]) {
    endA--
    endB--
  }

  const midA = aLines.slice(start, endA)
  const midB = bLines.slice(start, endB)
  if (midA.length > 0 || midB.length > 0) {
    const mid = midA.length * midB.length > MAX_CELLS ? coarseDiff(midA, midB, start) : lcsDiff(midA, midB, start)
    for (const line of mid) out.push(line)
  }

  // re-emit the common suffix with its (shared) numbering
  const suffixLen = aLines.length - endA
  for (let k = 0; k < suffixLen; k++) {
    out.push({ type: 'same', text: aLines[endA + k], aLine: endA + k + 1, bLine: endB + k + 1 })
  }

  if (truncated) {
    out.push({ type: 'same', text: `… diff truncated at ${MAX_LINES} lines per side`, aLine: undefined, bLine: undefined })
  }
  return out
}

/** LCS walk over the middle sections. base is the 0-based index both sections start at. */
function lcsDiff(a: string[], b: string[], base: number): DiffLine[] {
  const n = a.length
  const m = b.length
  const w = m + 1
  // table[i * w + j] = LCS length of a[i..] vs b[j..]
  const table = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    const row = i * w
    const next = row + w
    for (let j = m - 1; j >= 0; j--) {
      table[row + j] = a[i] === b[j] ? table[next + j + 1] + 1 : Math.max(table[next + j], table[row + j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i], aLine: base + i + 1, bLine: base + j + 1 })
      i++
      j++
    } else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) {
      out.push({ type: 'del', text: a[i], aLine: base + i + 1 })
      i++
    } else {
      out.push({ type: 'add', text: b[j], bLine: base + j + 1 })
      j++
    }
  }
  while (i < n) {
    out.push({ type: 'del', text: a[i], aLine: base + i + 1 })
    i++
  }
  while (j < m) {
    out.push({ type: 'add', text: b[j], bLine: base + j + 1 })
    j++
  }
  return out
}

/** Fallback for huge inputs: report the whole block as del + add. */
function coarseDiff(a: string[], b: string[], base: number): DiffLine[] {
  const out: DiffLine[] = []
  for (let i = 0; i < a.length; i++) out.push({ type: 'del', text: a[i], aLine: base + i + 1 })
  for (let j = 0; j < b.length; j++) out.push({ type: 'add', text: b[j], bLine: base + j + 1 })
  return out
}

/**
 * Convert a flat diff into aligned left/right rows:
 * 'same' lines pair up, del/add runs pair line-by-line, the shorter side gets null.
 */
export function sideBySide(diff: DiffLine[]): SideRow[] {
  const rows: SideRow[] = []
  let i = 0
  while (i < diff.length) {
    const line = diff[i]
    if (line.type === 'same') {
      rows.push({ left: line, right: line })
      i++
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < diff.length && diff[i].type === 'del') {
      dels.push(diff[i])
      i++
    }
    while (i < diff.length && diff[i].type === 'add') {
      adds.push(diff[i])
      i++
    }
    const len = Math.max(dels.length, adds.length)
    for (let k = 0; k < len; k++) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null })
    }
  }
  return rows
}

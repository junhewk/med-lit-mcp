/**
 * difflib.SequenceMatcher, ported faithfully from CPython's difflib.py (the parts med-lit uses:
 * ratio, get_matching_blocks, find_longest_match, junk handling and the autojunk heuristic).
 *
 * Python compares sequences of hashable elements; med-lit compares strings, whose elements are
 * code points, so sequences here are strings read as arrays of code points. The results are the
 * same doubles Python computes: the algorithm only adds and compares integers and the final
 * 2.0 * matches / length is IEEE-754 double arithmetic either way.
 *
 * quick_ratio, real_quick_ratio, get_opcodes and get_grouped_opcodes are not ported: nothing in
 * the port uses them (see port-notes/dsh.md).
 */

/** difflib.Match: a named tuple (a, b, size). */
export interface Match {
  a: number;
  b: number;
  size: number;
}

export class SequenceMatcher {
  private isjunk: ((elt: string) => boolean) | null;
  private autojunk: boolean;
  private a: string[] = [];
  private b: string[] = [];
  /** For x in b, the indices into b at which x appears, increasing; junk and popular absent. */
  private b2j: Map<string, number[]> = new Map();
  /** The items in b for which isjunk is True. */
  private bjunk: Set<string> = new Set();
  /** Nonjunk items in b treated as junk by the autojunk heuristic (if used). */
  bpopular: Set<string> = new Set(); // public, as in Python, and not read inside
  private matchingBlocks: Match[] | null = null;

  constructor(isjunk: ((elt: string) => boolean) | null = null, a = "", b = "", autojunk = true) {
    this.isjunk = isjunk;
    this.autojunk = autojunk;
    this.setSeqs(a, b);
  }

  setSeqs(a: string, b: string): void {
    this.setSeq1(a);
    this.setSeq2(b);
  }

  setSeq1(a: string): void {
    // Python checks `a is self.a`; a value-equal string yields the same blocks, so skipping the
    // cache clear for an equal value cannot be observed.
    if (a === this.a.join("")) return;
    this.a = Array.from(a);
    this.matchingBlocks = null;
  }

  setSeq2(b: string): void {
    if (b === this.b.join("")) return;
    this.b = Array.from(b);
    this.matchingBlocks = null;
    this.chainB();
  }

  /**
   * For each element x in b, set b2j[x] to the list of indices in b where x appears, increasing.
   * Junk elements never appear; with autojunk and len(b) >= 200, elements appearing more than
   * len(b) // 100 + 1 times are purged as "popular" too.
   */
  private chainB(): void {
    const b = this.b;
    const b2j = new Map<string, number[]>();
    this.b2j = b2j;

    for (let i = 0; i < b.length; i++) {
      const elt = b[i];
      let indices = b2j.get(elt);
      if (indices === undefined) b2j.set(elt, (indices = []));
      indices.push(i);
    }

    // Purge junk elements.
    const junk = new Set<string>();
    this.bjunk = junk;
    const isjunk = this.isjunk;
    if (isjunk) {
      for (const elt of b2j.keys()) {
        if (isjunk(elt)) junk.add(elt);
      }
      for (const elt of junk) b2j.delete(elt); // separate loop avoids separate list of keys
    }

    // Purge popular elements that are not junk.
    const popular = new Set<string>();
    this.bpopular = popular;
    const n = b.length;
    if (this.autojunk && n >= 200) {
      const ntest = Math.floor(n / 100) + 1;
      for (const [elt, idxs] of b2j) {
        if (idxs.length > ntest) popular.add(elt);
      }
      for (const elt of popular) b2j.delete(elt); // ditto; as fast for 1% deletion
    }
  }

  /**
   * Find the longest matching block in a[alo:ahi] and b[blo:bhi]: of all maximal matching blocks,
   * one that starts earliest in a, and of those, earliest in b. Junk elements never start a block;
   * the found block is then extended over identical junk adjacent to it. With no match, (alo, blo, 0).
   */
  findLongestMatch(alo = 0, ahi?: number | null, blo = 0, bhi?: number | null): Match {
    const a = this.a, b = this.b, b2j = this.b2j;
    const isbjunk = (elt: string): boolean => this.bjunk.has(elt);
    if (ahi === null || ahi === undefined) ahi = a.length;
    if (bhi === null || bhi === undefined) bhi = b.length;
    let besti = alo, bestj = blo, bestsize = 0;
    // find longest junk-free match; during an iteration, j2len[j] = length of longest junk-free
    // match ending with a[i-1] and b[j]
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      // look at all instances of a[i] in b; b2j has no junk keys, so junk a[i] skips the loop
      const newj2len = new Map<number, number>();
      const js = b2j.get(a[i]);
      if (js !== undefined) {
        for (const j of js) {
          // a[i] matches b[j]
          if (j < blo) continue;
          if (j >= bhi) break;
          const k = (j2len.get(j - 1) ?? 0) + 1;
          newj2len.set(j, k);
          if (k > bestsize) {
            besti = i - k + 1;
            bestj = j - k + 1;
            bestsize = k;
          }
        }
      }
      j2len = newj2len;
    }

    // Extend the best by non-junk elements on each end; "popular" non-junk elements aren't in
    // b2j, so the best so far contains no junk *or* popular non-junk elements.
    while (besti > alo && bestj > blo && !isbjunk(b[bestj - 1]) && a[besti - 1] === b[bestj - 1]) {
      besti -= 1;
      bestj -= 1;
      bestsize += 1;
    }
    while (
      besti + bestsize < ahi && bestj + bestsize < bhi &&
      !isbjunk(b[bestj + bestsize]) &&
      a[besti + bestsize] === b[bestj + bestsize]
    ) {
      bestsize += 1;
    }

    // Now suck up the matching junk on each side of the wholly interesting match too.
    while (besti > alo && bestj > blo && isbjunk(b[bestj - 1]) && a[besti - 1] === b[bestj - 1]) {
      besti -= 1;
      bestj -= 1;
      bestsize += 1;
    }
    while (
      besti + bestsize < ahi && bestj + bestsize < bhi &&
      isbjunk(b[bestj + bestsize]) &&
      a[besti + bestsize] === b[bestj + bestsize]
    ) {
      bestsize += 1;
    }

    return { a: besti, b: bestj, size: bestsize };
  }

  /**
   * List of (i, j, n) triples with a[i:i+n] == b[j:j+n], ascending and non-overlapping in i and
   * j, adjacent triples never adjacent equal blocks, terminated by the dummy (len(a), len(b), 0).
   */
  getMatchingBlocks(): Match[] {
    if (this.matchingBlocks !== null) return this.matchingBlocks;
    const la = this.a.length, lb = this.b.length;

    // Recursive in spirit; a queue keeps deep cases off the stack.
    const queue: [number, number, number, number][] = [[0, la, 0, lb]];
    const matchingBlocks: Match[] = [];
    while (queue.length) {
      const [alo, ahi, blo, bhi] = queue.pop()!;
      const x = this.findLongestMatch(alo, ahi, blo, bhi);
      const [i, j, k] = [x.a, x.b, x.size];
      // a[alo:i] vs b[blo:j] unknown; a[i:i+k] same as b[j:j+k]; a[i+k:ahi] vs b[j+k:bhi] unknown
      if (k) {
        // if k is 0, there was no matching block
        matchingBlocks.push(x);
        if (alo < i && blo < j) queue.push([alo, i, blo, j]);
        if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
      }
    }
    matchingBlocks.sort((x, y) => x.a - y.a || x.b - y.b || x.size - y.size);

    // Adjacent equal blocks can appear now; collapse them.
    let i1 = 0, j1 = 0, k1 = 0;
    const nonAdjacent: Match[] = [];
    for (const { a: i2, b: j2, size: k2 } of matchingBlocks) {
      if (i1 + k1 === i2 && j1 + k1 === j2) {
        k1 += k2; // adjacent: lengthen the first block, which stays the one to compare against
      } else {
        if (k1) nonAdjacent.push({ a: i1, b: j1, size: k1 });
        i1 = i2;
        j1 = j2;
        k1 = k2;
      }
    }
    if (k1) nonAdjacent.push({ a: i1, b: j1, size: k1 });

    nonAdjacent.push({ a: la, b: lb, size: 0 });
    this.matchingBlocks = nonAdjacent;
    return this.matchingBlocks;
  }

  /** The measure of the sequences' similarity as a float in [0, 1]. */
  ratio(): number {
    let matches = 0;
    for (const block of this.getMatchingBlocks()) matches += block.size;
    return calculateRatio(matches, this.a.length + this.b.length);
  }
}

/** difflib._calculate_ratio. */
function calculateRatio(matches: number, length: number): number {
  if (length) return (2.0 * matches) / length;
  return 1.0;
}

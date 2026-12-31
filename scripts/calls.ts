/** The address without the zeros before it, as a jump names it, what the
 * instruction does, and with what. */
const LINE = /^(?=[0-9a-f]{16}\t)0*([0-9a-f]+)\t(\S+)(?:\t(.*))?$/;
/** After these the machine code goes on elsewhere, so the next line starts a piece. */
const ENDS = new Set(["b", "br", "brk", "ret"]);

/** How many places call the C function `name`, in what `otool -tV` prints for a
 * program for Apple silicon. The compiler puts code that stands in several places
 * into one shared piece, which ends with a jump to the function. Each place that
 * goes to such a piece counts, and not the piece itself. */
export const callsTo = (name: string, machine: string) => {
  const lines = machine.split("\n").map((line) => {
    const [, address = "", what = "", rest = ""] = LINE.exec(line) ?? [];
    return { address, what, rest };
  });
  let calls = 0;
  for (const [at, { what, rest }] of lines.entries()) {
    if (!rest.endsWith(` stub for: _${name}`)) continue;
    let start = at;
    while (start > 0) {
      const before = lines[start - 1]?.what ?? "";
      if (before === "" || ENDS.has(before)) break;
      start--;
    }
    const piece = new Set(
      lines.slice(start, at + 1).map(({ address }) => address),
    );
    const callers = lines.filter((line, from) => {
      if (from >= start && from <= at) return false;
      const [, target = ""] = /0x([0-9a-f]+)$/.exec(line.rest) ?? [];
      return /^(?:bl?|b\..+|cbn?z|tbn?z)$/.test(line.what) && piece.has(target);
    }).length;
    calls += what === "b" ? Math.max(1, callers) : 1;
  }
  return calls;
};

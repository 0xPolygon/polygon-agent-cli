// Which Polymarket outcome a typed name means. A wrong match trades the wrong
// side, so only a full name counts; near misses come back as choices.

export type OutcomeSide = 'yes' | 'no';

const norm = (text: string) => text.trim().toLowerCase();

/** The side of one market that `name` means. The market's own labels win over plain yes/no. */
export function matchSide(
  labels: Partial<Record<OutcomeSide, string>>,
  name: string
): OutcomeSide | null {
  const n = norm(name);
  const sides = ['yes', 'no'] as const;
  return sides.find((s) => norm(labels[s] ?? '') === n) ?? sides.find((s) => s === n) ?? null;
}

export type EntryMatch =
  | { index: number; side: OutcomeSide }
  | { index: null; reason: 'ambiguous' | 'not_found'; choices: string[] };

/** The entry of a multi-market event that `name` means, with an optional trailing yes/no. */
export function matchEntry(titles: string[], name: string): EntryMatch {
  const n = norm(name);
  const exact = (text: string) => titles.flatMap((t, i) => (norm(t) === text ? [i] : []));
  // A title that itself ends in yes/no ("Vote No") wins over reading the suffix as the side.
  const whole = exact(n);
  if (whole.length === 1) return { index: whole[0], side: 'yes' };
  // A bare yes/no doesn't say which entry.
  if (n === '' || n === 'yes' || n === 'no') {
    return { index: null, reason: 'ambiguous', choices: titles };
  }
  const suffix = /\s(yes|no)$/.exec(n);
  const entry = suffix ? n.slice(0, suffix.index).trim() : n;
  const side = suffix?.[1] === 'no' ? 'no' : 'yes';
  const found = exact(entry);
  if (found.length === 1) return { index: found[0], side };
  const near = titles.filter((t) => norm(t).includes(entry));
  return near.length
    ? { index: null, reason: 'ambiguous', choices: near }
    : { index: null, reason: 'not_found', choices: titles };
}

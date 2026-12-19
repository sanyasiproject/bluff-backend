// Places for the total-scoring mind games (Coins in a Row, Row of Piles); pure.

/** still-in players by total, highest first (equal totals share a place), then leavers (the later out ranks better); kicked players get none */
export function totalPlaces(order: readonly string[], out: readonly string[], kicked: ReadonlySet<string>, totals: Readonly<Record<string, number>>): Record<string, number> {
  const places: Record<string, number> = {};
  const still = order.filter((id) => !out.includes(id));
  for (const id of still) places[id] = 1 + still.filter((o) => (totals[o] ?? 0) > (totals[id] ?? 0)).length;
  const leavers = [...out].reverse().filter((id) => !kicked.has(id));
  leavers.forEach((id, i) => (places[id] = still.length + 1 + i));
  return places;
}

/** the next still-in player after `from` in seat order, or null */
export function nextIn(order: readonly string[], from: string, isOut: (id: string) => boolean): string | null {
  const at = order.indexOf(from);
  for (let k = 1; k <= order.length; k++) {
    const p = order[(at + k) % order.length];
    if (!isOut(p)) return p;
  }
  return null;
}

/** who has the top total, in words: "A wins with 40 coins" or "A and B tie on 40 coins" */
export function topLine(g: { winners(): string[]; totals: Record<string, number> }, n: (id: string | null) => string, unit: string): string {
  const won = g.winners();
  const total = g.totals[won[0]] ?? 0;
  if (won.length === 1) return `${n(won[0])} wins with ${total} ${unit} 🎉`;
  const names = won.map((id) => n(id));
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} tie on ${total} ${unit} 🤝`;
}

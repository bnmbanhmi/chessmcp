import fs from 'node:fs';
import path from 'node:path';
import type { EcoOpening, MoveRecord } from './types.ts';

let ecoLookupMap: Map<string, EcoOpening> | null = null;

export function normalizeFenKey(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

function getEcoMap(): Map<string, EcoOpening> {
  if (ecoLookupMap) return ecoLookupMap;

  ecoLookupMap = new Map<string, EcoOpening>();
  const dataPath = path.resolve(process.cwd(), 'src', 'data', 'eco-openings.json');
  try {
    const raw = fs.readFileSync(dataPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, [string, string]>;
    for (const [key, tuple] of Object.entries(parsed)) {
      if (Array.isArray(tuple) && tuple.length === 2) {
        ecoLookupMap.set(key, { eco: tuple[0], name: tuple[1] });
      }
    }
  } catch {
    // Graceful empty map if dataset is missing
  }

  return ecoLookupMap;
}

export function lookupEcoOpening(fen: string): EcoOpening | null {
  const key = normalizeFenKey(fen);
  return getEcoMap().get(key) ?? null;
}

/**
 * Walks initialFen + move history and returns the last matched ECO opening,
 * retaining book theory once the game leaves known opening lines.
 */
export function detectOpeningForHistory(
  initialFen: string,
  moves: Pick<MoveRecord, 'fenAfter'>[]
): EcoOpening | null {
  let matched: EcoOpening | null = lookupEcoOpening(initialFen);
  for (const m of moves) {
    const found = lookupEcoOpening(m.fenAfter);
    if (found) {
      matched = found;
    }
  }
  return matched;
}

export function formatOpeningCompact(opening: EcoOpening | null): string | null {
  if (!opening) return null;
  return `${opening.eco} ${opening.name}`;
}

export function getEcoDatabaseSize(): number {
  return getEcoMap().size;
}

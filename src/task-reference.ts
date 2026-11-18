const filler = new Set(['a', 'the', 'about', 'for', 'to', 'in', 'on', 'with', 'про', 'перед', 'в', 'с', 'к', 'на', 'для',
  'по', 'и', 'у', 'задача', 'таск', 'task', 'тапсырма']);

function taskWords(title: string): string[] {
  const tokens = title.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
  return tokens.filter((word) => !filler.has(word)).map((word) => {
    if (/^(?:geo|дж[еэ]о|гео)$/u.test(word)) return 'geo';
    if (/^(?:за)?питч/u.test(word) || /^pitch(?:es|ing)?$/u.test(word)) return 'pitch';
    return /^\p{L}{6,}$/u.test(word) ? word.slice(0, 5) : word;
  });
}

export function matchingTaskTitles<T extends { title: string }>(reference: string, entries: readonly T[]): T[] {
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
  const exact = entries.filter((entry) => normalize(entry.title) === normalize(reference));
  if (exact.length) return exact;
  const needed = new Set(taskWords(reference));
  if (needed.size < 2) return [];
  return entries.filter((entry) => {
    const words = new Set(taskWords(entry.title));
    return [...needed].every((word) => words.has(word));
  });
}

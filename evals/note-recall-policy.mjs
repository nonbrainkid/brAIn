const functionWords = new Set((
  'a an and are as at be can could did do does for from had has have how i in is it me my of on or our please should ' +
  'that the their this to was were what when where which who why will with would you your ' +
  'а без бы в во вот где да для до еще же за и из или к как какая какие какой когда кого кому кто ли мне мой мы на ' +
  'надо не но о об он она они от по под при про с со там то у что чтобы это я ' +
  'ал бар болса бұл да де дейін деп еді екен және жоқ кім мен менің не неге немесе ол оны осы қай қайда қандай ' +
  'қашан қанша қаншаға үшін'
).split(' '));

const normalize = (text) => text.normalize('NFKC').replaceAll('Ё', 'Е').replaceAll('ё', 'е');
const words = (text) => normalize(text).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const codes = (text) => (normalize(text).toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:[-/][\p{L}\p{M}\p{N}]+)*/gu) ?? [])
  .filter((term) => /\p{L}/u.test(term) && /\p{N}/u.test(term));

export function noteEvidence(text) {
  return { words: new Set(words(text)), codes: new Set(codes(text)) };
}

export function queryEvidence(text) {
  const normalized = normalize(text);
  return {
    keywords: [...new Set(words(text).filter((word) => !functionWords.has(word)))],
    codes: [...new Set(codes(text))],
    names: [...new Set((normalized.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).slice(1)
      .filter((word) => /^\p{Lu}[\p{Ll}\p{M}]{2,}$/u.test(word) && !functionWords.has(word.toLowerCase()))
      .map((word) => word.toLowerCase()))],
  };
}

export function compareEvidence(query, passage, literal) {
  const identifiersMatch = query.codes.every((code) => passage.codes.has(code))
    && query.names.every((name) => passage.words.has(name));
  const overlap = query.keywords.filter((word) => passage.words.has(word)).length;
  return { identifiersMatch, strong: identifiersMatch && (literal || query.codes.length > 0 || overlap >= 2) };
}

export function emptyOnly(row, threshold) {
  return row.lexical.length ? row.lexical : row.semantic.filter(({ score }) => score >= threshold)
    .sort((left, right) => right.score - left.score).map(({ key }) => key);
}

export function evidenceGated(row, threshold, retainWeak = false) {
  const evidence = new Map(row.semantic.map((candidate) => [candidate.key, candidate]));
  const strong = row.lexical.filter((key) => evidence.get(key)?.strong);
  if (strong.length) return strong;
  const semantic = row.semantic.filter(({ score, identifiersMatch }) => identifiersMatch && score >= threshold)
    .sort((left, right) => right.score - left.score).map(({ key }) => key);
  return semantic.length ? semantic : retainWeak ? row.lexical.filter((key) => evidence.get(key)?.identifiersMatch) : [];
}

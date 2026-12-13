// Tone of a comment, from a hand-written list of English and French words. No model is trained:
// each known word counts for or against, and a negation just before it turns it around.

const POSITIVE = `
  amazing awesome beautiful beautifully best brilliant captivating charming clever compelling cool
  cute delightful emotional enjoy enjoyable enjoyed epic excellent exciting fantastic favorite
  favourite fascinating fun funny good gorgeous great gripping heartwarming hilarious impressive
  incredible inspiring intelligent interesting intense liked love loved lovely magnificent
  masterpiece memorable moving nice original outstanding perfect perfectly powerful recommend smart
  solid strong stunning superb surprising sweet thrilling touching underrated unique wonderful
  adore adorable agréable aimé aime beau belle bien bijou bon bonne brillant captivant charmant
  chouette drôle émouvant épique excellente exceptionnel extraordinaire fantastique fascinant
  formidable génial géniale grandiose impressionnant incroyable intelligente intéressant
  magnifique magique marrant meilleur meilleure merveilleux parfait parfaite passionnant
  prenant recommande réussi sublime super superbe surprenant top touchant
`;
const NEGATIVE = `
  annoying annoyed awful bad badly bland boring bored cheap cheesy confusing cringe
  disappointed disappointing disappointment dislike disliked dull dumb empty fake flat forgettable
  hate hated horrible lame lazy mediocre mess messy nonsense overrated pointless poor poorly
  predictable pretentious repetitive ridiculous slow stupid terrible tedious tiring ugly
  unbearable unrealistic unwatchable uninteresting waste wasted weak worse worst
  affreux barbant chiant chiante confus déçu déçue décevant décevante déception déteste détesté
  ennuyant ennuyé ennuyeux ennuyeuse faible fade inintéressant insupportable interminable
  lent lente longuet mal mauvais mauvaise médiocre navet nul nulle plat pénible pire prévisible
  raté ratée répétitif ridicule stupide surcoté vide
`;
const STRONG = new Set(["very", "really", "so", "extremely", "absolutely", "totally", "truly",
  "tres", "vraiment", "tellement", "trop", "absolument"]);
const NEGATION = new Set(["not", "no", "never", "without", "hardly", "nothing", "isnt", "wasnt", "arent",
  "werent", "dont", "didnt", "doesnt", "cant", "couldnt", "wouldnt",
  "pas", "jamais", "rien", "aucun", "aucune", "sans", "ni"]);

const plain = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const words = (list) => list.trim().split(/\s+/).map(plain);
const LEXICON = new Map([
  ...words(POSITIVE).map((word) => [word, 1]),
  ...words(NEGATIVE).map((word) => [word, -1])
]);

// From -1 (negative) to 1 (positive); 0 when no known word is found.
export function sentiment(text) {
  const tokens = plain(text).replace(/['’]/g, "").match(/\p{L}+/gu) ?? [];
  let sum = 0;
  let found = 0;
  tokens.forEach((token, index) => {
    const value = LEXICON.get(token);
    if (!value) return;
    const before = tokens.slice(Math.max(0, index - 3), index);
    const negated = before.some((word) => NEGATION.has(word));
    sum += value * (negated ? -0.7 : 1) * (STRONG.has(before.at(-1)) ? 1.5 : 1);
    found += 1;
  });
  return found === 0 ? 0 : Math.max(-1, Math.min(1, sum / Math.sqrt(found) / 1.5));
}

export function tone(text) {
  const value = sentiment(text);
  return value > 0.2 ? "positive" : value < -0.2 ? "negative" : "neutral";
}

// The parts of a comment that can disagree: "great music, but the plot is boring".
export function clauses(text) {
  return text.split(/[.!?;,\n]|\bbut\b|\bhowever\b|\bmais\b/i).map((part) => part.trim()).filter(Boolean)
    .map((part) => ({ text: spaced(part), score: sentiment(part) }));
}

const spaced = (text) => ` ${plain(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

export function mentions(clause, name) {
  const needle = spaced(name);
  return needle.length >= 6 && clause.text.includes(needle);
}

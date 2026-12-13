import assert from "node:assert/strict";
import test from "node:test";
import { liking } from "../src/recommend.js";
import { clauses, mentions, sentiment, tone } from "../src/sentiment.js";

test("English and French comments, with negations", () => {
  for (const text of ["Loved it", "A really great movie!", "Not bad at all", "J'ai adoré", "Pas mal du tout", "Très émouvant", "It wasn't boring"]) {
    assert.equal(tone(text), "positive", text);
  }
  for (const text of ["So boring", "Not good", "I didn't like the plot, terrible", "Très décevant", "Pas bon", "Trop long et ennuyeux"]) {
    assert.equal(tone(text), "negative", text);
  }
  for (const text of ["", "Seen on a Sunday", "12345 !!!"]) assert.equal(tone(text), "neutral", text);
  assert.equal(Math.abs(sentiment("great ".repeat(300))) <= 1, true);
});

test("liking follows the stars; a comment moves them a little", () => {
  const values = [1, 2, 3, 4, 5].map((rating) => liking({ rating, comment: "" }));
  assert.deepEqual(values.map((value) => Number(value.toFixed(2))), [-1, -0.6, 0.15, 0.7, 1]);
  assert.ok(liking({ rating: 3, comment: "Loved it, wonderful" }) > liking({ rating: 3, comment: "" }));
  assert.ok(liking({ rating: 3, comment: "Boring, awful" }) < liking({ rating: 3, comment: "" }));
  assert.ok(liking({ rating: 4, comment: "Boring, awful" }) > liking({ rating: 2, comment: "Loved it" }));
  assert.ok(liking({ rating: null, comment: "" }) > 0);
  assert.ok(liking({ rating: null, comment: "Awful, so boring" }) < 0);
});

test("a comment can like one thing and not another", () => {
  const [music, plot] = clauses("Amazing music but the Space scenes are boring");
  assert.ok(music.score > 0);
  assert.ok(plot.score < 0);
  assert.equal(mentions(plot, "space"), true);
  assert.equal(mentions(music, "space"), false);
  assert.equal(mentions(plot, "spa"), false);
});

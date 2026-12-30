const stopWords = new Set('about and are can does for from have how into major new only other real show story than that the their them these they this tools use uses what when which while who why with without'.split(' '));
const sentenceSplitter = new Intl.Segmenter('en', { granularity: 'sentence' });
const hour = 3600000;

function keywords(text) {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .map(word => word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word)
    .filter(word => (word === 'ai' || word.length > 2) && !stopWords.has(word)));
}

function matches(terms, tokens) {
  return [...terms].filter(term => tokens.has(term)).length;
}

function rubricTopics(rubric) {
  const topics = [];
  let priority = 0;
  let topic;
  for (const line of rubric.split('\n')) {
    const heading = /^(HIGH|MEDIUM|LOW) PRIORITY$/i.exec(line.trim());
    const bullet = /^\s*-\s+(.+)/.exec(line);
    if (heading) {
      priority = { HIGH: 24, MEDIUM: 18, LOW: 10 }[heading[1].toUpperCase()];
      topic = null;
    } else if (/^[A-Z][A-Z\s]+(?::|$)/.test(line)) {
      priority = 0;
      topic = null;
    } else if (!line.trim()) {
      topic = null;
    } else if (priority && bullet) {
      topic = { name: bullet[1].split(/[:;,]/)[0].slice(0, 80), priority, terms: keywords(bullet[1]) };
      topics.push(topic);
    } else if (topic && /^\s/.test(line)) {
      for (const term of keywords(line)) topic.terms.add(term);
    }
  }
  return topics.length ? topics : [{ name: 'Rubric match', priority: 24, terms: keywords(rubric) }];
}

function sentences(text) {
  return [...sentenceSplitter.segment(text.slice(0, 10000).replace(/\s+/g, ' ').trim())].map(({ segment }) => segment.trim());
}

function shorten(text, maxWords) {
  const words = text.split(/\s+/);
  const excerpt = words.length > maxWords ? `${words.slice(0, maxWords).join(' ')}…` : text;
  return excerpt.length > 500 ? `${excerpt.slice(0, 499)}…` : excerpt;
}

export function evaluateLocally(item, { rubric, now }) {
  const title = keywords(item.title);
  const body = keywords(`${item.excerpt || ''} ${item.text.slice(0, 10000)}`);
  const best = rubricTopics(rubric).map(topic => {
    const titleHits = matches(topic.terms, title);
    const bodyHits = matches(topic.terms, body);
    return { ...topic, bodyHits, relevance: titleHits || bodyHits >= 2
      ? Math.min(40, topic.priority + titleHits * 5 + Math.min(9, bodyHits * 3)) : 0 };
  }).sort((a, b) => b.relevance - a.relevance)[0];
  const published = Date.parse(item.publishedAt);
  const age = now - published;
  const novelty = age >= 0 && age <= 24 * hour ? 20 : age > 24 * hour && age <= 48 * hour ? 16 : age > 48 * hour && age <= 168 * hour ? 6 : 0;
  const evidence = /\b\d[\d,.]*(?:%|\b)|\b(?:benchmarks?|results?|tested|prototype|launched|reduced|measured)\b/i;
  const bodySentences = sentences(item.text);
  const excerpt = sentences(item.excerpt || item.text);
  const summary = shorten(excerpt.slice(0, 2).join(' ') || item.title, 40);
  const takeaway = [...bodySentences, ...excerpt].filter(sentence => sentence !== item.title && sentence.split(/\s+/).length >= 6)
    .map(sentence => ({ sentence, weight: matches(best.terms, keywords(sentence)) + (evidence.test(sentence) ? 3 : 0) }))
    .sort((a, b) => b.weight - a.weight || Number(summary.includes(a.sentence)) - Number(summary.includes(b.sentence)))[0];
  const useful = Math.min(25, 7 + Math.min(10, best.bodyHits * 3) + (takeaway ? 3 : 0) + (evidence.test(item.text) ? 5 : 0));
  const quality = 9 + (item.publicationId ? 3 : 0) + (item.excerpt || bodySentences.length > 2 ? 3 : 0);
  const exclusions = rubric.split(/^EXCLUDE[ \t]*$/im)[1]?.trim().split(/\n\s*\n/, 1)[0] || '';
  const excluded = exclusions.split('\n').some(line => {
    const terms = keywords(line.replace(/,?\s+unless.+$/i, ''));
    return terms.size >= 2 && matches(terms, title) >= Math.max(2, Math.ceil(terms.size * 0.6));
  });
  return {
    score: best.relevance + useful + novelty + quality,
    topic: best.relevance ? best.name : 'Outside topics',
    outsideTopic: !best.relevance,
    excluded,
    reason: best.relevance ? `Matches your rubric: ${best.name}${novelty >= 16 ? ' · published in the last 48 hours' : ''}.` : 'Offers a topic outside your usual reading.',
    summary,
    highlightNote: takeaway ? shorten(takeaway.sentence, 55) : summary
  };
}

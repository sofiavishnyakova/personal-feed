import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { defaultEvaluationRubric, evaluateArticle, fetchPublication, fetchTechNews, InputError, newsletterUrl, ProviderError, pullPosts, pullXLongReads, readNewsletter, summarize, webUrl } from './providers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const seedPath = resolve(root, 'data/store.json');

function dayKey(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() - offset);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
}

function folderName(body) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 40) throw new InputError('Use a folder name from 1 to 40 characters.');
  if (name.toLowerCase() === 'liked') throw new InputError('Liked is reserved for your built-in collection.');
  return name;
}

function normalizedText(text) {
  return typeof text === 'string' ? text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

function storyUrl(value) {
  const href = webUrl(value);
  if (!href) return '';
  const url = new URL(href);
  url.hash = '';
  url.hostname = url.hostname.replace(/^www\./, '').replace(/^twitter\.com$/, 'x.com');
  url.pathname = url.pathname.replace(/\/$/, '') || '/';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|ref$|fbclid$)/i.test(key) || (url.hostname === 'x.com' && /^(s|t)$/i.test(key))) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.href;
}

function selectDigest(items, candidates, day) {
  const today = items.filter(item => item.day === day);
  const usedUrls = new Set(items.map(item => storyUrl(item.url)).filter(Boolean));
  const topics = new Map();
  const usedPublications = new Set(today.map(item => item.publicationId).filter(Boolean));
  const topicKey = item => normalizedText(item.topic).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  for (const item of today) {
    const topic = topicKey(item);
    if (topic) topics.set(topic, (topics.get(topic) || 0) + 1);
  }
  let techCount = today.filter(item => item.sourceType === 'tech_news').length;
  const evaluated = items.filter(item => typeof item.score === 'number');
  let total = evaluated.length;
  let outside = evaluated.filter(item => item.outsideTopic).length;
  let highlightSlots = Math.max(0, 2 - today.filter(item => item.digestHighlight).length);
  const additions = [];
  const pool = [...candidates].sort((a, b) => b.score - a.score);
  function eligible(item) {
    return !usedUrls.has(storyUrl(item.url)) && (topics.get(topicKey(item)) || 0) < 3 &&
      !(item.publicationId && usedPublications.has(item.publicationId)) && !(item.sourceType === 'tech_news' && techCount >= 2);
  }
  while (pool.length) {
    const isOutsideSlot = outside < Math.floor((total + 1) / 10);
    const index = pool.findIndex(item => (isOutsideSlot || !item.outsideTopic) && eligible(item) &&
      !(item.publicationId && !item.isFresh && pool.some(other => other.publicationId === item.publicationId &&
        other.isFresh && (isOutsideSlot || !other.outsideTopic) && eligible(other))));
    const outsideIndex = isOutsideSlot ? pool.findIndex(item => item.outsideTopic && eligible(item) &&
      !(item.publicationId && !item.isFresh && pool.some(other => other.publicationId === item.publicationId && other.isFresh && eligible(other)))) : -1;
    const chosen = outsideIndex >= 0 ? outsideIndex : index;
    if (chosen < 0) break;
    const [item] = pool.splice(chosen, 1);
    const topic = topicKey(item);
    usedUrls.add(storyUrl(item.url));
    if (item.publicationId) usedPublications.add(item.publicationId);
    if (item.sourceType === 'tech_news') techCount++;
    topics.set(topic, (topics.get(topic) || 0) + 1);
    total++;
    if (item.outsideTopic) outside++;
    const highlight = !item.outsideTopic && highlightSlots > 0;
    if (highlight) highlightSlots--;
    const { excluded: _excluded, engagement: _engagement, excerpt: _excerpt, ...article } = item;
    additions.push({ ...article, id: randomUUID(), day, liked: false, highlight, digestHighlight: highlight, folderIds: [] });
  }
  return additions;
}

export function createApp({ storePath, summaries = summarize, pull = pullPosts, read = readNewsletter, previewOrigin,
  techNews = fetchTechNews, publicationPosts = fetchPublication, xLongReads = process.env.MONID_API_KEY?.trim() ? pullXLongReads : undefined,
  evaluate = evaluateArticle }) {
  const app = express();
  const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
  const configuredNewsletters = seed.items.filter(item => item.source === 'Newsletter');
  const newsletterSources = configuredNewsletters.map(({ id, title, url, feedUrl, articlePath }) => ({
    id, title, url, ...(feedUrl && { feedUrl }), ...(articlePath && { articlePath })
  }));
  const publications = store => [...newsletterSources, ...(store.publications || [])];
  const toDatedItem = ({ daysAgo, ...item }) => ({ ...item, day: dayKey(daysAgo) });
  if (!existsSync(storePath)) {
    mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
    save({ folders: seed.folders, items: seed.items.map(toDatedItem), notes: seed.notes, evaluationRubric: defaultEvaluationRubric });
  } else {
    const next = state();
    const missing = configuredNewsletters.filter(source => !next.items.some(item => item.id === source.id || item.url === source.url));
    const seeded = new Map(seed.items.map(item => [item.id, item]));
    let changed = missing.length > 0;
    next.items.unshift(...missing.map(toDatedItem));
    for (const item of next.items) {
      for (const field of ['highlightNote', 'isFresh']) {
        const value = seeded.get(item.id)?.[field];
        if (item[field] === undefined && value !== undefined) {
          item[field] = value;
          changed = true;
        }
      }
    }
    if (next.evaluationRubric === undefined) {
      next.evaluationRubric = defaultEvaluationRubric;
      changed = true;
    }
    if (changed) save(next);
  }
  function state() { return JSON.parse(readFileSync(storePath, 'utf8')); }
  function save(next) {
    writeFileSync(`${storePath}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(`${storePath}.tmp`, storePath);
  }
  const api = express.Router();
  const preview = previewOrigin ? new URL(previewOrigin) : null;
  api.use((req, res, next) => {
    const host = req.headers.host || '';
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host) && host !== preview?.host) {
      return res.status(403).json({ error: 'The reader serves the API locally only.' });
    }
    const origin = req.get('origin');
    if (origin && origin !== `http://${host}` && origin !== preview?.origin) {
      return res.status(403).json({ error: 'Open the reader directly to make changes.' });
    }
    if (['POST', 'PATCH', 'PUT'].includes(req.method) && !req.is('application/json')) {
      return res.status(415).json({ error: 'Send an application/json body.' });
    }
    next();
  });
  api.use(express.json({ limit: '3mb' }));
  api.get('/health', (_req, res) => res.json({ status: 'ok' }));
  api.get('/state', (_req, res) => {
    const current = state();
    const { folders, items, notes = '' } = current;
    res.json({ folders, items: items.map(toPreview), notes, newsletterSources: publications(current), today: dayKey() });
  });
  api.get('/rubric', (_req, res) => res.json({ evaluationRubric: state().evaluationRubric }));
  api.put('/rubric', (req, res) => {
    const rubric = req.body?.evaluationRubric;
    if (typeof rubric !== 'string' || !rubric.trim() || rubric.length > 12000) throw new InputError('Use a rubric from 1 to 12,000 characters.');
    const next = state();
    next.evaluationRubric = rubric.trim();
    save(next);
    res.json({ evaluationRubric: next.evaluationRubric });
  });
  api.post('/publications', (req, res) => {
    const url = newsletterUrl({ content: req.body?.url });
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!url || !title || title.length > 120) throw new InputError('Enter a publication name and a public archive or feed URL.');
    const next = state();
    if (publications(next).some(source => storyUrl(source.url) === storyUrl(url))) {
      return res.status(409).json({ error: 'That publication is already tracked.' });
    }
    const publication = { id: randomUUID(), title, url, feedUrl: url };
    next.publications = [...(next.publications || []), publication];
    save(next);
    res.status(201).json(publication);
  });
  api.get('/notes', (_req, res) => {
    const { notes = '' } = state();
    res.json({ notes });
  });
  api.put('/notes', (req, res) => {
    const { notes } = req.body ?? {};
    if (typeof notes !== 'string' || notes.length > 10_000) {
      throw new InputError('Notes must be text and no longer than 10,000 characters.');
    }
    const next = state();
    next.notes = notes;
    save(next);
    res.json({ notes });
  });
  api.post('/folders', (req, res) => {
    const name = folderName(req.body);
    const next = state();
    if (next.folders.some(folder => folder.name.toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ error: 'A folder with that name already exists.' });
    }
    const folder = { id: randomUUID(), name };
    next.folders.push(folder);
    save(next);
    res.status(201).json(folder);
  });
  api.patch('/folders/:id', (req, res) => {
    const next = state();
    const folder = next.folders.find(entry => entry.id === req.params.id);
    if (!folder) return res.status(404).json({ error: 'That folder could not be found.' });
    const name = folderName(req.body);
    if (next.folders.some(other => other.id !== folder.id && other.name.toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ error: 'A folder with that name already exists.' });
    }
    folder.name = name;
    save(next);
    res.json(folder);
  });
  api.delete('/folders/:id', (req, res) => {
    const next = state();
    const index = next.folders.findIndex(entry => entry.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: 'That folder could not be found.' });
    next.folders.splice(index, 1);
    for (const item of next.items) item.folderIds = item.folderIds.filter(id => id !== req.params.id);
    save(next);
    res.json({ deleted: true });
  });
  api.patch('/items/:id', (req, res) => {
    const next = state();
    const item = next.items.find(entry => entry.id === req.params.id);
    if (!item) return res.status(404).json({ error: 'That item could not be found.' });
    const body = req.body || {};
    if ('liked' in body && typeof body.liked !== 'boolean' || 'highlight' in body && typeof body.highlight !== 'boolean') {
      throw new InputError('Choose a valid like or highlight value.');
    }
    if ('folderId' in body) {
      const { folderId, saved } = body;
      if (!next.folders.some(folder => folder.id === folderId) || typeof saved !== 'boolean') {
        throw new InputError('Choose a valid folder.');
      }
      item.folderIds = saved ? [...new Set([...item.folderIds, folderId])] : item.folderIds.filter(id => id !== folderId);
    }
    for (const flag of ['liked', 'highlight']) if (flag in body) item[flag] = body[flag];
    save(next);
    res.json(toPreview(item));
  });
  api.get('/items/:id/original', (req, res) => {
    const item = state().items.find(entry => entry.id === req.params.id);
    if (!item?.text) return res.status(404).type('text').send('No original text is stored for this item.');
    res.set('X-Content-Type-Options', 'nosniff').type('text').send(item.text);
  });

  async function makeItem(item, day) {
    const summary = await summaries(item);
    const id = randomUUID();
    return { id, day, title: item.title, source: item.source, summary, text: item.text,
      url: webUrl(item.url) || `/api/items/${id}/original`, liked: false, highlight: false, folderIds: [] };
  }
  function existingNewsletter(items, url, text = '') {
    return items.find(item => item.source === 'Newsletter' && (
      (url && webUrl(item.url)?.split('#', 1)[0] === url) || (text && normalizedText(item.text) === text)
    ));
  }
  api.post('/newsletters', async (req, res) => {
    const day = dayKey();
    const href = newsletterUrl(req.body);
    const already = item => res.json({ ...toPreview(item), duplicate: true });
    const sameUrl = href && existingNewsletter(state().items, href);
    if (sameUrl) return already(sameUrl);
    const draft = await read(req.body, href);
    const text = normalizedText(draft.text);
    const sameText = existingNewsletter(state().items, href, text);
    if (sameText) return already(sameText);
    const candidate = await makeItem(draft, day);
    const next = state();
    const concurrent = existingNewsletter(next.items, href, text);
    if (concurrent) return already(concurrent);
    next.items.unshift(candidate);
    save(next);
    res.status(201).json(toPreview(candidate));
  });
  let refreshing = false;
  api.post('/digest/refresh', async (_req, res) => {
    if (refreshing) return res.status(409).json({ error: 'The digest is already refreshing.' });
    refreshing = true;
    try {
      const day = dayKey();
      const before = state();
      const today = before.items.filter(item => item.day === day);
      const usedPublications = new Set(today.map(item => item.publicationId).filter(Boolean));
      const seen = new Set(before.items.map(item => storyUrl(item.url)).filter(Boolean));
      const sources = [
        ['Tech news', () => today.filter(item => item.sourceType === 'tech_news').length >= 2 ? [] : techNews()],
        ...publications(before).filter(source => !usedPublications.has(source.id)).map(source => [source.title, () => publicationPosts(source, { seen })]),
        ...(xLongReads ? [['X', xLongReads]] : [])
      ];
      const gathered = await Promise.allSettled(sources.map(async ([, get]) => get()));
      const warnings = gathered.flatMap((result, index) => result.status === 'rejected'
        ? [`${sources[index][0]}: ${result.reason instanceof ProviderError ? result.reason.message : 'Could not read this source.'}`] : []);
      if (warnings.length === sources.length) throw new ProviderError(warnings.join(' '));
      const snapshot = before.items.slice(0, 60).map(({ title, summary, url }) => ({ title, summary, url }));
      const titles = new Set(before.items.map(item => normalizedText(item.title)).filter(Boolean));
      const drafts = gathered.flatMap(result => result.value || []).filter(item => {
        const url = storyUrl(item?.url);
        const title = normalizedText(item?.title);
        if (!url || !title || !item?.text || seen.has(url) || (item.sourceType !== 'x_longread' && titles.has(title))) return false;
        seen.add(url);
        if (item.sourceType !== 'x_longread') titles.add(title);
        return true;
      });
      const ranked = [];
      let failures = 0;
      for (let index = 0; index < drafts.length; index += 5) {
        const batch = await Promise.allSettled(drafts.slice(index, index + 5).map(async draft => ({
          ...draft, ...await evaluate(draft, { rubric: before.evaluationRubric, seen: snapshot })
        })));
        for (const result of batch) {
          if (result.status === 'rejected') failures++;
          else if (!result.value.excluded && (result.value.score > 70 || result.value.outsideTopic)) ranked.push(result.value);
        }
      }
      if (drafts.length && failures === drafts.length) throw new ProviderError('Could not evaluate the digest. Please try again.');
      if (failures) warnings.push(`Could not evaluate ${failures} candidate article(s).`);
      const next = state();
      const additions = selectDigest(next.items, ranked, day);
      if (additions.length) {
        next.items.unshift(...additions);
        save(next);
      }
      res.json({ items: additions.map(toPreview), warnings });
    } finally {
      refreshing = false;
    }
  });
  let pulling = false;
  api.post('/pull', async (_req, res) => {
    if (pulling) return res.status(409).json({ error: 'A post pull is already in progress.' });
    pulling = true;
    try {
      const day = dayKey();
      const { items, warnings } = await pull();
      const seen = new Set(state().items.map(item => item.url));
      const drafts = items.filter(item => {
        if (seen.has(item.url)) return false;
        seen.add(item.url);
        return true;
      });
      const additions = await Promise.all(drafts.map(item => makeItem(item, day)));
      const next = state();
      const newUrls = new Set(next.items.map(item => item.url));
      const added = additions.filter(item => !newUrls.has(item.url));
      if (added.length) {
        next.items.unshift(...added);
        save(next);
      }
      res.json({ items: added.map(toPreview), warnings });
    } finally {
      pulling = false;
    }
  });
  function toPreview({ text: _text, ...item }) { return item; }
  app.use('/api', api, (_req, res) => res.status(404).json({ error: 'This API route does not exist.' }));
  app.use('/api', (error, _req, res, _next) => {
    if (error instanceof InputError) return res.status(400).json({ error: error.message });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'That newsletter file is too large.' });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Could not read the request.' });
    const message = error instanceof ProviderError ? error.message : 'Could not finish that request. Please try again.';
    res.status(502).json({ error: message });
  });
  return app;
}

export async function start({ dev = false, port = Number(process.env.PORT || 3456), previewOrigin = process.env.BLOOM_PREVIEW_ORIGIN,
  storePath = process.env.BLOOM_STORE || resolve(root, 'data/store.local.json') } = {}) {
  const app = createApp({ storePath, previewOrigin });
  const server = createServer(app);
  if (dev) {
    const { createServer: vite } = await import('vite');
    const frontend = await vite({ root, server: { middlewareMode: true, hmr: { server } }, appType: 'spa' });
    app.use(frontend.middlewares);
  } else {
    app.use(express.static(resolve(root, 'dist')));
  }
  return new Promise((resolveServer, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveServer(server));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await start({ dev: process.argv.includes('--dev') });
  console.log(`The reader is listening on http://127.0.0.1:${server.address().port}`);
}

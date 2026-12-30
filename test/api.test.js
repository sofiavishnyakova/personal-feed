import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server/index.js';
import { defaultEvaluationRubric, evaluateArticle, fetchPublication, fetchTechNews, ProviderError, pullPosts, pullXLongReads, summarize } from '../server/providers.js';

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bloom-test-'));
  const storePath = join(dir, 'store.json');
  if (options.initialStore) writeFileSync(storePath, JSON.stringify(options.initialStore));
  const app = createApp({ storePath, summaries: async item => `Summary: ${item.text}`, ...options });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  return (route, method = 'GET', body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/${route}`, {
    method, headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers },
    ...(body && { body: JSON.stringify(body) })
  });
}

test('seeds today and three past digests; saves likes, highlights and folder changes', async t => {
  const api = await fixture(t);
  assert.deepEqual(await (await api('health')).json(), { status: 'ok' });
  const data = await (await api('state')).json();
  assert.equal(new Set(data.items.map(item => item.day)).size, 4);
  const today = data.items.filter(item => item.day === data.today);
  assert.ok(today.length > 0);
  assert.ok(today.every(item => item.url && item.summary));
  const response = await api('folders', 'POST', { name: ' Weekend ' });
  assert.equal(response.status, 201);
  const folder = await response.json();
  assert.equal(folder.name, 'Weekend');
  assert.equal((await api('folders', 'POST', { name: 'weekend' })).status, 409);
  assert.equal((await api('folders', 'POST', { name: ' ' })).status, 400);
  const update = { liked: false, highlight: false, folderId: folder.id, saved: true };
  assert.equal((await api(`items/${today[0].id}`, 'PATCH', update)).status, 200);
  const changed = (await (await api('state')).json()).items.find(item => item.id === today[0].id);
  assert.equal(changed.liked, false);
  assert.equal(changed.highlight, false);
  assert.ok(changed.folderIds.includes(folder.id));
  const removal = await api(`items/${changed.id}`, 'PATCH', { folderId: folder.id, saved: false });
  assert.ok(!(await removal.json()).folderIds.includes(folder.id));
  assert.equal((await api('items/missing', 'PATCH', { liked: true })).status, 404);
});

test('notes start empty, preserve formatting and can be cleared without changing the digest', async t => {
  const api = await fixture(t, { initialStore: { folders: [], items: [] } });
  const before = await (await api('state')).json();
  assert.equal(before.notes, '');
  assert.deepEqual(await (await api('notes')).json(), { notes: '' });

  const notes = '  Reading notes\nRemember this for later.';
  const saved = await api('notes', 'PUT', { notes });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { notes });
  assert.deepEqual(await (await api('notes')).json(), { notes });
  assert.deepEqual(await (await api('state')).json(), { ...before, notes });

  assert.equal((await api('notes', 'PUT', { notes: null })).status, 400);
  assert.equal((await api('notes', 'PUT', { notes: 'x'.repeat(10_001) })).status, 400);
  assert.equal((await api('notes', 'PUT')).status, 415);
  assert.equal((await api('notes', 'PUT', { notes: '' }, { Origin: 'https://another-site.test' })).status, 403);
  assert.deepEqual(await (await api('notes')).json(), { notes });
  assert.equal((await api('notes', 'PUT', { notes: '' })).status, 200);
  assert.deepEqual(await (await api('notes')).json(), { notes: '' });
});

test('default newsletter links appear with summaries today in fresh and existing digests', async t => {
  const urls = [
    'https://a16z.com/newsletters/',
    'https://blog.eladgil.com/?utm_source=global-search',
    'https://pod-text.com/transcripts/my-first-million'
  ];
  for (const initialStore of [undefined, { folders: [{ id: 'custom', name: 'Custom' }], items: [] }]) {
    const api = await fixture(t, { initialStore });
    const { folders, items, newsletterSources, today } = await (await api('state')).json();
    assert.deepEqual(newsletterSources.map(source => source.url), urls);
    assert.deepEqual(items.filter(item => item.source === 'Newsletter').map(item => item.url), urls);
    assert.ok(newsletterSources.every(source => items.some(item =>
      item.id === source.id && item.day === today && item.summary.trim())));
    if (initialStore) assert.deepEqual(folders, initialStore.folders);
    const duplicate = await api('newsletters', 'POST', { content: urls[0] });
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).duplicate, true);
  }
});

const candidate = (id, score, topic, extra) => ({
  source: 'X', sourceType: 'x_longread', title: `Story ${id}`, url: `https://example.test/${id}`, text: `Evidence for ${id}`,
  evaluation: { score, topic, reason: 'Shows a useful founder workflow.', summary: `Summary of ${id}`, highlightNote: `A concrete takeaway from ${id}.`, outsideTopic: false, excluded: false },
  ...extra
});

test('daily digest enforces tech, publication and topic quotas, skips repeats and stores highlights', async t => {
  const news = [1, 2, 3].map(i => candidate(`tech-${i}`, 99 - i, 'AI Coding', { source: 'Tech news', sourceType: 'tech_news' }));
  const publications = [
    candidate('archive', 96, 'Founder lessons', { isFresh: false }),
    candidate('recent', 80, 'Founder lessons', { isFresh: true })
  ];
  const sameTopic = [candidate('last-in-topic', 95, 'ai coding'), candidate('over-topic', 90, 'AI coding')];
  const api = await fixture(t, {
    techNews: async () => news,
    publicationPosts: async source => source.id === 'newsletter-a16z'
      ? publications.map(item => ({ ...item, source: 'Newsletter', sourceType: 'newsletter', publicationId: source.id }))
      : source.id === 'newsletter-elad-gil'
        ? [candidate('elad-archive', 86, 'Enterprise AI', { source: 'Newsletter', sourceType: 'newsletter', publicationId: source.id, isFresh: false })]
        : [],
    xLongReads: async () => [...sameTopic, candidate('too-low', 70, 'Robotics'), candidate('excluded', 100, 'Robotics', { evaluation: { score: 100, excluded: true } })],
    evaluate: async (item, { rubric }) => {
      assert.equal(rubric, defaultEvaluationRubric);
      return item.evaluation;
    }
  });
  const response = await api('digest/refresh', 'POST', {});
  assert.equal(response.status, 200);
  const { items, warnings } = await response.json();
  assert.deepEqual(warnings, []);
  assert.deepEqual(items.map(item => item.title), ['Story tech-1', 'Story tech-2', 'Story last-in-topic', 'Story elad-archive', 'Story recent']);
  assert.equal(items.filter(item => item.sourceType === 'tech_news').length, 2);
  assert.equal(items.find(item => item.title === 'Story elad-archive').isFresh, false);
  assert.equal(items.find(item => item.title === 'Story recent').isFresh, true);
  assert.deepEqual(items.filter(item => item.highlight).map(item => item.highlightNote), ['A concrete takeaway from tech-1.', 'A concrete takeaway from tech-2.']);
  assert.ok(items.every(item => !('text' in item)));
  const state = await (await api('state')).json();
  assert.equal(state.items.find(item => item.id === items[0].id).highlightNote, items[0].highlightNote);
  assert.deepEqual(await (await api('digest/refresh', 'POST', {})).json(), { items: [], warnings: [] });
});

test('digest reserves the tenth published item for a non-excluded outside-topic read across refreshes', async t => {
  const core = Array.from({ length: 9 }, (_, i) => candidate(i, 90, `Topic ${i}`));
  const out = { score: 60, topic: 'Outside', outsideTopic: true, summary: 'An unfamiliar topic.', reason: 'A different viewpoint.', highlightNote: 'Try a new approach.' };
  let batch = [...core.slice(0, 8), candidate('outside', 60, 'Outside', { evaluation: out })];
  const api = await fixture(t, { techNews: async () => [], publicationPosts: async () => [], xLongReads: async () => batch, evaluate: async item => item.evaluation });
  assert.equal((await (await api('digest/refresh', 'POST', {})).json()).items.length, 8);
  batch = [core.at(-1), candidate('outside', 60, 'Outside', { evaluation: out }), candidate('excluded-outside', 65, 'Outside', { evaluation: { ...out, score: 65, excluded: true } })];
  const result = await (await api('digest/refresh', 'POST', {})).json();
  assert.deepEqual(result.items.map(item => item.title), ['Story 8', 'Story outside']);
  assert.equal(result.items[1].score, 60);
});

test('rubric and publication edits persist; a partial source failure leaves useful reads', async t => {
  const api = await fixture(t, {
    techNews: async () => { throw new ProviderError('News unavailable.'); },
    xLongReads: async () => [],
    publicationPosts: async source => source.title === 'Test Weekly'
      ? [candidate('weekly', 89, 'Startups', { source: 'Newsletter', sourceType: 'newsletter', publicationId: source.id, isFresh: false })] : [],
    evaluate: async (item, { rubric }) => { assert.equal(rubric, 'Prefer real results.'); return item.evaluation; }
  });
  assert.match((await (await api('rubric')).json()).evaluationRubric, /Technical founder and mechanical engineering student/);
  assert.equal((await api('rubric', 'PUT', { evaluationRubric: ' ' })).status, 400);
  assert.deepEqual(await (await api('rubric', 'PUT', { evaluationRubric: 'Prefer real results.' })).json(), { evaluationRubric: 'Prefer real results.' });
  assert.deepEqual(await (await api('rubric')).json(), { evaluationRubric: 'Prefer real results.' });
  const source = { title: 'Test Weekly', url: 'https://weekly.test/feed' };
  assert.equal((await api('publications', 'POST', source)).status, 201);
  assert.equal((await api('publications', 'POST', source)).status, 409);
  assert.equal((await api('publications', 'POST', { ...source, url: 'ftp://weekly.test' })).status, 400);
  const result = await (await api('digest/refresh', 'POST', {})).json();
  assert.deepEqual(result.warnings, ['Tech news: News unavailable.']);
  assert.equal(result.items[0].title, 'Story weekly');
  assert.ok((await (await api('state')).json()).newsletterSources.some(item => item.title === 'Test Weekly'));
});

test('tech and newsletter readers discover real candidates and identify archive dates', async () => {
  const now = Date.now();
  const text = 'A detailed explanation of what changed. '.repeat(6);
  const tech = await fetchTechNews({
    fetcher: async url => Response.json(url.endsWith('topstories.json') ? [1, 2, 3] : {
      type: 'story', title: url, time: Math.floor((now - (url.endsWith('3.json') ? 259200000 : 3600000)) / 1000),
      url: `https://tech.test/${url.match(/(\d+)\.json$/)[1]}`, dead: url.endsWith('2.json')
    }),
    article: async () => ({ text })
  });
  assert.deepEqual(tech.map(item => item.url), ['https://tech.test/1']);
  const source = { id: 'newsletter', url: 'https://newsletter.test/', feedUrl: 'https://newsletter.test/feed' };
  const contenders = await fetchPublication(source, { now, article: async (url, options) => options?.feed
    ? `<rss><channel><item><link>https://newsletter.test/past</link><pubDate>${new Date(now - 3 * 86400000).toUTCString()}</pubDate></item><item><link>https://newsletter.test/current</link><pubDate>${new Date(now - 3600000).toUTCString()}</pubDate></item></channel></rss>`
    : { title: url, text } });
  assert.deepEqual(contenders.map(item => [item.url, item.isFresh]), [['https://newsletter.test/current', true], ['https://newsletter.test/past', false]]);
});

test('refresh without provider keys ranks by the saved rubric and recency and uses source excerpts', async t => {
  for (const name of ['ANTHROPIC_API_KEY', 'MONID_API_KEY']) {
    const original = process.env[name];
    delete process.env[name];
    t.after(() => { if (original !== undefined) process.env[name] = original; });
  }
  const now = Date.now();
  const title = 'Robotics simulation in manufacturing';
  const summary = 'Robotics simulation helped a manufacturing team test its new process.';
  const highlight = 'The team measured a 35% reduction in manufacturing setup time.';
  const publishedAt = new Date(now - 3600000).toISOString();
  const api = await fixture(t, {
    techNews: async () => [],
    publicationPosts: async source => source.id === 'newsletter-a16z' ? fetchPublication({
      ...source, url: 'https://example.test/', feedUrl: 'https://example.test/feed', articlePath: '/posts/'
    }, { now, article: async (_url, options) => {
      if (!options?.feed) throw new ProviderError('Article unavailable.');
      return `<rss><channel><item><title>${title}</title><link>https://example.test/posts/robots</link><pubDate>${publishedAt}</pubDate><description><![CDATA[<p>${summary} ${highlight}</p>]]></description></item></channel></rss>`;
    } }) : []
  });
  const rubric = 'HIGH PRIORITY\n- Industrial robotics: robotics, simulation, manufacturing\n\nEXCLUDE\n- Crypto price predictions and trading signals';
  assert.equal((await api('rubric', 'PUT', { evaluationRubric: rubric })).status, 200);
  const response = await api('digest/refresh', 'POST', {});
  assert.equal(response.status, 200);
  const { items, warnings } = await response.json();
  assert.deepEqual(warnings, []);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, title);
  assert.equal(items[0].topic, 'Industrial robotics');
  assert.equal(items[0].summary, `${summary} ${highlight}`);
  assert.equal(items[0].highlightNote, highlight);
  assert.equal(items[0].isFresh, true);
  assert.deepEqual(await (await api('digest/refresh', 'POST', {})).json(), { items: [], warnings: [] });

  const options = { rubric, now, key: '', fetcher: () => assert.fail('Local ranking must not fetch') };
  const story = { title, text: `${summary} ${highlight}`, publishedAt };
  const recent = await evaluateArticle(story, options);
  const older = await evaluateArticle({ ...story, publishedAt: new Date(now - 120 * 3600000).toISOString() }, options);
  assert.ok(recent.score > older.score);
  assert.equal((await evaluateArticle({ ...story, title: 'Crypto price predictions and trading signals' }, options)).excluded, true);
});

test('refresh without keys reports source failures rather than requesting a provider key', async t => {
  const unavailable = async () => { throw new ProviderError('Source offline.'); };
  const api = await fixture(t, { techNews: unavailable, publicationPosts: unavailable, xLongReads: null });
  const response = await api('digest/refresh', 'POST', {});
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /^Tech news: Source offline\./);
});

test('Monid digest keeps long, high-engagement X reads and Haiku validates and sums scoring dimensions', async () => {
  const text = 'A long breakdown of an engineering workflow and its measured results. '.repeat(8);
  const posts = await pullXLongReads({ key: 'mock-key', fetcher: async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.equal(request.endpoint, '/free/x/search');
    assert.match(request.input.query, /tech OR business OR startups OR AI/);
    return Response.json({ status: 'COMPLETED', output: { posts: [
      null, { url: 'https://x.com/author/status/1', text, likes: 150 },
      { url: 'https://x.com/author/status/2', note_tweet: { text }, likeCount: 230 },
      { url: 'https://x.com/author/status/3', text, likes: 2 },
      { url: 'https://x.com/author/status/4', text: 'Too short', likes: 500 },
      { url: 'https://x.com/author/status/5', text: 'An engineering analysis https://analysis.test/story', likes: 110 },
      { url: 'https://reddit.com/r/1', text, likes: 500 }
    ] } });
  }, article: async url => ({ title: 'Linked engineering analysis', text, url }) });
  assert.deepEqual(posts.map(item => item.url), ['https://x.com/author/status/2', 'https://x.com/author/status/1', 'https://analysis.test/story']);
  assert.ok(posts.every(item => item.sourceType === 'x_longread'));
  const verdict = { relevance: 39, usefulness: 21, novelty: 19, sourceQuality: 13, score: 99, topic: 'Physical AI', reason: 'A useful result.', summary: 'The founder tested it.', highlightNote: 'Measure against the baseline.', outsideTopic: false, excluded: false };
  const options = { key: 'mock-key', fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'claude-haiku-4-5-20251001');
    assert.ok(body.system.includes(defaultEvaluationRubric));
    return Response.json({ content: [{ type: 'text', text: JSON.stringify(verdict) }] });
  } };
  assert.equal((await evaluateArticle(posts[0], options)).score, 92);
  verdict.novelty = 21;
  await assert.rejects(evaluateArticle(posts[0], options), /invalid article evaluation/);
});

test('newsletters accept text, HTML, and EML; originals are served as plain text', async t => {
  const api = await fixture(t);
  for (const [filename, content, title] of [
    ['', 'Monday briefing\nA small team just published its findings on model adoption.', 'Monday briefing'],
    ['brief.html', '<html><head><title>Web briefing</title></head><body><article>Updates from a small research team.</article><script>should not appear</script></body></html>', 'Web briefing'],
    ['brief.eml', 'From: reader@example.com\r\nSubject: Mail briefing\r\nContent-Type: text/plain\r\n\r\nUpdates from two product teams.\r\n', 'Mail briefing']
  ]) {
    const response = await api('newsletters', 'POST', { content, filename });
    assert.equal(response.status, 201);
    const item = await response.json();
    assert.equal(item.title, title);
    assert.match(item.summary, /^Summary:/);
    assert.doesNotMatch(item.summary, /should not appear/);
    assert.equal(item.text, undefined);
    const original = await api(item.url.slice(5));
    assert.match(original.headers.get('content-type'), /^text\/plain/);
    assert.match(await original.text(), /team/);
  }
  assert.equal((await api('newsletters', 'POST', { content: ' ' })).status, 400);
  assert.equal((await api('newsletters', 'POST', { content: 'https://127.0.0.1/' })).status, 400);
  assert.equal((await api('newsletters', 'POST', { content: 'This should never be added.' }, { Origin: 'https://another-site.test' })).status, 403);
  const data = await (await api('state')).json();
  const newsletters = data.items.filter(item => item.source === 'Newsletter' && !data.newsletterSources.some(source => source.id === item.id));
  assert.equal(newsletters.length, 3);
  assert.ok(newsletters.every(item => item.day === data.today && !('text' in item)));
});

test('folders can be renamed and deleted without changing likes or leaving stale saves', async t => {
  const api = await fixture(t);
  for (const name of ['Liked', '  lIkEd  ']) {
    assert.equal((await api('folders', 'POST', { name })).status, 400);
    assert.equal((await api('folders/ai', 'PATCH', { name })).status, 400);
  }
  assert.equal((await api('folders/ai', 'PATCH', { name: '' })).status, 400);
  assert.equal((await api('folders/ai', 'PATCH', { name: 'business' })).status, 409);
  assert.equal((await api('folders/none', 'PATCH', { name: 'Missing' })).status, 404);
  const renamed = await api('folders/ai', 'PATCH', { name: '  AI Research  ' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), { id: 'ai', name: 'AI Research' });
  const before = await (await api('state')).json();
  assert.ok(before.items.some(item => item.folderIds.includes('ai')));
  assert.equal((await api('folders/ai', 'DELETE')).status, 200);
  assert.equal((await api('folders/ai', 'DELETE')).status, 404);
  const after = await (await api('state')).json();
  assert.ok(!after.folders.some(folder => folder.id === 'ai'));
  assert.ok(!after.items.some(item => item.folderIds.includes('ai')));
  assert.deepEqual(after.items.map(item => item.liked), before.items.map(item => item.liked));
});

test('newsletter deduplication normalizes URL and text, rejects unsupported schemes, and retains prose', async t => {
  let reads = 0;
  let summaries = 0;
  const api = await fixture(t, {
    summaries: async () => { summaries++; return 'A synthesized briefing.'; },
    read: async (body, url) => {
      reads++;
      return { source: 'Newsletter', title: 'A briefing', text: url ? 'An example article body for Bloom.' : body.content, url };
    }
  });
  for (const content of ['javascript: alert(1)', 'ftp://example.test/brief', 'data:text/html,hi', 'file:///brief.txt', 'https://']) {
    const error = await api('newsletters', 'POST', { content });
    assert.equal(error.status, 400);
    assert.match((await error.json()).error, /public HTTP or HTTPS/);
  }
  const send = content => api('newsletters', 'POST', { content });
  const original = await send('HTTPS://Example.test:443/brief#latest');
  assert.equal(original.status, 201);
  const item = await original.json();
  const sameUrl = await send('https://example.test/brief#archive');
  assert.equal(sameUrl.status, 200);
  assert.deepEqual(await sameUrl.json(), { ...item, duplicate: true });
  assert.equal(reads, 1);
  const sameText = await send(' An EXAMPLE article\n  body for Bloom. ');
  assert.equal(sameText.status, 200);
  assert.deepEqual(await sameText.json(), { ...item, duplicate: true });
  assert.equal((await send('Update: It is safe to use a colon in normal prose.')).status, 201);
  assert.equal(summaries, 2);
});

test('Monid pull summarizes new posts, deduplicates and surfaces provider errors', async t => {
  const post = { source: 'X', title: 'Agent rollout', text: 'The team describes a rollout to 20 customers.', url: 'https://x.com/example/status/123' };
  let fail = false;
  const api = await fixture(t, { pull: async () => {
    if (fail) throw new ProviderError('Monid request failed (HTTP 503).');
    return { items: [post, post], warnings: [] };
  } });
  const initial = await (await api('pull', 'POST', {})).json();
  assert.equal(initial.items.length, 1);
  assert.equal(initial.items[0].summary, `Summary: ${post.text}`);
  const empty = await (await api('pull', 'POST', {})).json();
  assert.deepEqual(empty, { items: [], warnings: [] });
  fail = true;
  const error = await api('pull', 'POST', {});
  assert.equal(error.status, 502);
  assert.deepEqual(await error.json(), { error: 'Monid request failed (HTTP 503).' });
});

test('Monid drops malformed posts and formats source-specific titles without duplicated @', async t => {
  const valid = (source, author) => ({
    url: `https://${source}.test/1`, text: 'The team explains its new release.', author: { handle: author }
  });
  const api = await fixture(t, { pull: () => pullPosts({
    key: 'mock-key',
    fetcher: async (_url, init) => {
      const isX = JSON.parse(init.body).endpoint === '/free/x/search';
      return Response.json({ status: 'COMPLETED', output: { posts: [
        null, {}, 'unexpected', { url: {}, text: 'Not a URL' }, { url: 'https://example.test', text: {} },
        valid(isX ? 'x' : 'reddit', isX ? '@@founder' : '@reader')
      ] } });
    }
  }) });
  const result = await api('pull', 'POST', {});
  assert.equal(result.status, 200);
  const { items, warnings } = await result.json();
  assert.deepEqual(items.map(item => item.title), ['@founder on X', '@reader on Reddit']);
  assert.deepEqual(warnings, []);
});

test('provider HTML and network errors return clean messages, and Haiku model remains unchanged', async t => {
  const api = await fixture(t, {
    pull: () => pullPosts({ key: 'mock-key', fetcher: async () => { throw new TypeError('Failed to fetch'); } }),
    summaries: item => summarize(item, { key: 'mock-key', fetcher: async (_url, init) => {
      assert.equal(JSON.parse(init.body).model, 'claude-haiku-4-5-20251001');
      return new Response('<html>Not JSON</html>');
    } })
  });
  const newsletter = await api('newsletters', 'POST', { content: 'A newsletter with an unreadable provider response.' });
  assert.equal(newsletter.status, 502);
  assert.match((await newsletter.json()).error, /Claude Haiku returned an unreadable response/);
  const monid = await api('pull', 'POST', {});
  assert.equal(monid.status, 502);
  assert.match((await monid.json()).error, /Could not connect to Monid/);
});

test('preview origin permits same-origin proxy writes without allowing arbitrary origins', async t => {
  const previewOrigin = 'https://preview.example.test';
  const api = await fixture(t, { previewOrigin });
  assert.equal((await api('folders', 'POST', { name: 'Preview folder' }, { Origin: previewOrigin })).status, 201);
  assert.equal((await api('folders', 'POST', { name: 'Other folder' }, { Origin: 'https://other.example.test' })).status, 403);
});

test('a failed summary never adds an unreadable newsletter', async t => {
  const api = await fixture(t, { summaries: async () => { throw new ProviderError('Claude Haiku returned an empty summary.'); } });
  const error = await api('newsletters', 'POST', { content: 'Summary service is not responding.' });
  assert.equal(error.status, 502);
  assert.equal((await error.json()).error, 'Claude Haiku returned an empty summary.');
  const data = await (await api('state')).json();
  assert.ok(data.items.every(item => item.source !== 'Newsletter' || data.newsletterSources.some(source => source.id === item.id)));
});

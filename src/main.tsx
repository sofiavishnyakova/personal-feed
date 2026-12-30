import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, PointerEvent, ReactNode, RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowDownLeft, ArrowLeft, ArrowUpRight, BookOpen, Check, ChevronDown, Folder, Heart, Mail, Pencil, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { Collage } from './Collage';
import './style.css';

const appTitle = "sofia's catching up";
const nativeReader = !!window.bloom && new URLSearchParams(window.location.search).has('reader');

interface Entry {
  id: string;
  day: string;
  title: string;
  source: string;
  summary: string;
  url: string;
  liked: boolean;
  highlight: boolean;
  highlightNote?: string;
  isFresh?: boolean;
  score?: number;
  topic?: string;
  reason?: string;
  folderIds: string[];
}
interface Collection { id: string; name: string }
interface NewsletterSource { id: string; title: string; url: string }
interface Digest { today: string; items: Entry[]; folders: Collection[]; newsletterSources: NewsletterSource[]; notes: string }
interface Rect { x: number; y: number; width: number; height: number }
type Dialog = { kind: 'newsletter' | 'folder' | 'publication' } | { kind: 'rename' | 'delete'; folder: Collection };
declare global {
  interface Window {
    bloom?: {
      setExpanded(expanded: boolean): void;
      onShown(handler: () => void): () => void;
      setShape?: (rects: Rect[]) => void;
      moveCompactBy(x: number, y: number): void;
      close(): void;
    }
  }
}

async function api<T>(route: string, method = 'GET', body?: object): Promise<T> {
  let response;
  try {
    response = await fetch(`/api/${route}`, {
      method,
      ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    });
  } catch {
    throw new Error('Could not connect to the reader. Check your connection and try again.');
  }
  let data;
  try { data = await response.json(); }
  catch { throw new Error('The reader returned an unreadable response. Please try again.'); }
  if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : 'Could not finish that request. Please try again.');
  return data;
}

function dateLabel(day: string, options: Intl.DateTimeFormatOptions) {
  return new Date(`${day}T12:00:00`).toLocaleDateString('en-US', options);
}

function yesterdayOf(day: string) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function Link({ item, children }: { item: Entry; children: ReactNode }) {
  try {
    if (/^https?:\/\//i.test(item.url)) {
      const url = new URL(item.url);
      if (!url.username && !url.password) return <a href={url.href} target="_blank" rel="noopener noreferrer">{children}<ArrowUpRight size={13} aria-hidden="true" /></a>;
    }
  } catch {}
  if (item.url === `/api/items/${item.id}/original` && /^[\w-]+$/.test(item.id)) {
    return <a className="original-link" href={item.url} target="_blank" rel="noopener noreferrer" title="Read original text">{children}</a>;
  }
  return <span>{children}</span>;
}

function Petals({ active }: { active: boolean }) {
  const svg = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const setShape = window.bloom?.setShape;
    const element = svg.current;
    const outline = element?.querySelector('path')?.getAttribute('d');
    if (!active || !setShape || !element || !outline) return;
    const context = document.createElement('canvas').getContext('2d');
    if (!context) return;
    const path = new Path2D(outline);
    const { width: shapeWidth, height: shapeHeight } = element.viewBox.baseVal;
    function updateShape() {
      const { left, top, width, height } = element!.getBoundingClientRect();
      const rects: Rect[] = [];
      for (let y = 0; y < Math.floor(height) - 1; y += 2) {
        let start = -1;
        for (let x = 0; x <= Math.floor(width); x++) {
          const inside = context!.isPointInPath(path, (x + .5) * shapeWidth / width, (y + 1) * shapeHeight / height);
          if (inside && start < 0) start = x;
          if (!inside && start >= 0) {
            rects.push({ x: Math.round(left) + start, y: Math.round(top) + y, width: x - start, height: 2 });
            start = -1;
          }
        }
      }
      if (rects.length) setShape!(rects);
    }
    updateShape();
    window.addEventListener('resize', updateShape);
    return () => window.removeEventListener('resize', updateShape);
  }, [active]);
  return <svg ref={svg} className="petals" viewBox="0 0 600 544" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient id="petal-pink" x2="0.82" y2="1">
        <stop stopColor="#ffebe9" /><stop offset="1" stopColor="#f4c5cf" />
      </linearGradient>
    </defs>
    <path fill="url(#petal-pink)" stroke="#e4aab9" strokeWidth="1.3" d="M298 40 C335 8 382 15 410 53 C453 38 490 50 514 91 C560 95 579 132 569 171 C600 205 599 245 575 272 C601 308 597 352 566 377 C572 413 551 449 510 454 C489 496 452 505 411 491 C381 530 334 533 298 504 C261 534 217 530 188 492 C147 506 109 493 90 454 C48 448 25 414 33 376 C2 353 -1 307 23 271 C-2 239 1 205 31 171 C22 134 39 97 85 91 C109 52 146 38 188 53 C217 15 262 10 298 40 Z" />
  </svg>;
}

function Widget({ state, loading, error, active, expandButton, onExpand }: {
  state: Digest | null; loading: boolean; error: string; active: boolean; expandButton: RefObject<HTMLButtonElement | null>; onExpand: () => void
}) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointerId: number; x: number; y: number; screenX: number; screenY: number } | null>(null);
  const widget = useRef<HTMLElement>(null);
  const reads = useRef<HTMLElement>(null);
  const stars = useRef<HTMLElement>(null);
  const scroll = useRef({ reads: 0, stars: 0 });
  const items = state?.items.filter(item => item.day === state.today) || [];
  const highlights = items.filter(item => item.highlight);
  function clamp(position: { x: number; y: number }) {
    const bounds = widget.current?.getBoundingClientRect();
    const edgeX = Math.max(0, (window.innerWidth - (bounds?.width || 0)) / 2);
    const edgeY = Math.max(0, (window.innerHeight - (bounds?.height || 0)) / 2);
    return { x: Math.min(edgeX, Math.max(-edgeX, position.x)), y: Math.min(edgeY, Math.max(-edgeY, position.y)) };
  }
  useLayoutEffect(() => {
    if (!active) return;
    const resize = () => { if (!window.bloom) setOffset(clamp); };
    resize();
    if (reads.current) reads.current.scrollTop = scroll.current.reads;
    if (stars.current) stars.current.scrollTop = scroll.current.stars;
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [active]);
  useEffect(() => {
    if (!active) return;
    function endDrag(event: Event) {
      if (event instanceof window.PointerEvent && event.pointerId !== drag.current?.pointerId) return;
      drag.current = null;
      setDragging(false);
    }
    function moveDrag(event: globalThis.PointerEvent) {
      const current = drag.current;
      if (!current || event.pointerId !== current.pointerId) return;
      if (window.bloom) {
        const x = Math.round(event.screenX);
        const y = Math.round(event.screenY);
        window.bloom.moveCompactBy(x - current.screenX, y - current.screenY);
        current.screenX = x;
        current.screenY = y;
      } else {
        setOffset(clamp({ x: event.clientX - current.x, y: event.clientY - current.y }));
      }
    }
    window.addEventListener('pointermove', moveDrag);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', endDrag);
    return () => {
      window.removeEventListener('pointermove', moveDrag);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      window.removeEventListener('blur', endDrag);
    };
  }, [active]);
  function expand() {
    scroll.current = { reads: reads.current?.scrollTop || 0, stars: stars.current?.scrollTop || 0 };
    onExpand();
  }
  function startDrag(event: PointerEvent<HTMLElement>) {
    if (event.button !== 0 || (event.target as Element).closest('a, button')) return;
    drag.current = { pointerId: event.pointerId, x: event.clientX - offset.x, y: event.clientY - offset.y,
      screenX: Math.round(event.screenX), screenY: Math.round(event.screenY) };
    setDragging(true);
  }
  return <main className={`widget-stage${dragging ? ' dragging' : ''}`} hidden={!active}>
    <section ref={widget} className="widget" style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }} aria-label={appTitle}>
      <Petals active={active} />
      <div className="widget-inner">
        <header className="widget-header"
          onPointerDown={startDrag}
          onDoubleClick={event => { if (!(event.target as Element).closest('a, button')) expand(); }}>
          <div className="wordmark">read it sucker</div>
          <div className="widget-tools">
            <button ref={expandButton} className="circle" aria-label="Expand reader" title="Expand reader" onClick={expand}><ArrowUpRight size={19} /></button>
            {window.bloom && <button className="circle close-widget" aria-label="Quit" title="Quit" onClick={() => window.bloom?.close()}><X size={15} /></button>}
          </div>
        </header>
        <div className="widget-scroll">
          <section className="widget-section" ref={reads} aria-label="Read today">
            <h2><BookOpen size={17} /> read today:</h2>
            {loading ? <p>Opening your reader…</p> : error ? <p role="alert">{error}</p> : !items.length ? <p>Nothing to read yet.</p> :
              <ul>{items.map(item => <li key={item.id}><Link item={item}>{item.title}</Link>{item.isFresh === false && <span className="freshness">Not fresh</span>}<p>{item.summary}</p></li>)}</ul>}
          </section>
          <section className="widget-section" ref={stars} aria-label="Highlights">
            <h2><Sparkles size={17} /> highlights:</h2>
            {!highlights.length ? <p>Star a story to keep it here.</p> :
              <ul>{highlights.map(item => <li key={item.id}><p className="standout-note">{item.highlightNote || item.summary}</p><Link item={item}>{item.title}</Link></li>)}</ul>}
          </section>
        </div>
      </div>
    </section>
  </main>;
}

function ItemCard({ item, folders, onPatch, busy }: { item: Entry; folders: Collection[]; onPatch: (patch: object) => void; busy: boolean }) {
  const [menu, setMenu] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menu) return;
    const dismiss = (event: Event) => { if (!anchor.current?.contains(event.target as Node)) setMenu(false); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenu(false);
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [menu]);
  useLayoutEffect(() => {
    const element = popover.current;
    if (!element) return;
    function clamp() {
      if (!element) return;
      element.style.translate = '';
      const { left, right } = element.getBoundingClientRect();
      const min = 8 - left;
      const max = document.documentElement.clientWidth - 8 - right;
      element.style.translate = `${Math.max(min, Math.min(0, max))}px`;
    }
    clamp();
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, [menu, folders]);
  return <article className="entry">
    <div className="entry-meta">
      <span className={`source source-${item.source.toLowerCase()}`}>{item.source}</span>
      {item.isFresh === false && <span className="freshness">Not fresh</span>}
      {item.topic && <span className="entry-topic">{item.topic}{item.score !== undefined && ` · ${item.score}/100`}</span>}
      {item.highlight && <span className="highlight-label"><Sparkles size={13} /> Highlight</span>}
    </div>
    <h3><Link item={item}>{item.title}</Link></h3>
    <p>{item.summary}</p>
    {item.reason && <p className="entry-reason"><strong>Why it matters:</strong> {item.reason}</p>}
    {item.highlight && <div className="entry-highlight">
      <p className="standout-note">{item.highlightNote || item.summary}</p>
      <Link item={item}>Source: {item.title}</Link>
    </div>}
    <div className="entry-tools">
      <button className={item.liked ? 'marked' : ''} disabled={busy} aria-pressed={item.liked} onClick={() => onPatch({ liked: !item.liked })}><Heart size={16} /> Like</button>
      <button className={item.highlight ? 'marked' : ''} disabled={busy} aria-pressed={item.highlight} onClick={() => onPatch({ highlight: !item.highlight })}><Sparkles size={16} /> Highlight</button>
      <div className="folder-anchor" ref={anchor} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false); }}>
        <button ref={trigger} disabled={busy} aria-expanded={menu} onClick={() => setMenu(!menu)}><Folder size={16} /> {item.folderIds.length ? `Saved · ${item.folderIds.length}` : 'Save'} <ChevronDown size={13} /></button>
        {menu && <div className="folder-menu" ref={popover}>{folders.length ? folders.map(folder => <button key={folder.id} disabled={busy} aria-pressed={item.folderIds.includes(folder.id)} onClick={() => { onPatch({ folderId: folder.id, saved: !item.folderIds.includes(folder.id) }); setMenu(false); }}>
          <span>{folder.name}</span>{item.folderIds.includes(folder.id) && <Check size={15} />}
        </button>) : <p>Create a folder first.</p>}</div>}
      </div>
    </div>
  </article>;
}

function useNotes(initialNotes: string | undefined) {
  const [draft, setDraft] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const notes = draft ?? initialNotes ?? '';
  const hasChanges = draft !== undefined && draft !== (saved ?? initialNotes);

  useEffect(() => {
    if (!hasChanges || saving || error) return;
    const timer = window.setTimeout(async () => {
      setSaving(true);
      try {
        const result = await api<{ notes: string }>('notes', 'PUT', { notes });
        setSaved(result.notes);
      } catch {
        setError(true);
      } finally {
        setSaving(false);
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [notes, hasChanges, saving, error]);

  return {
    notes, error, status: error ? 'Could not save notes.' : hasChanges || saving ? 'Saving…' : initialNotes !== undefined ? 'Saved' : '',
    edit(value: string) { setDraft(value); setError(false); },
    retry() { setError(false); }
  };
}

function App() {
  const [expanded, setExpanded] = useState(nativeReader);
  const [writing, setWriting] = useState(false);
  const [state, setState] = useState<Digest | null>(null);
  const notes = useNotes(state?.notes);
  const [day, setDay] = useState('');
  const [collection, setCollection] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyItem, setBusyItem] = useState<string | null>(null);
  const [formError, setFormError] = useState('');
  const [filename, setFilename] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const compactButton = useRef<HTMLButtonElement>(null);
  const bubbleButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const readerScroll = useRef(0);
  const focusPage = useRef(false);
  const focusMode = useRef(false);
  const digest = useRef<HTMLElement>(null);
  async function refresh() {
    const next = await api<Digest>('state');
    setState(next);
    setLoadError('');
    return next;
  }
  useEffect(() => {
    const load = () => { void refresh().catch(error => setLoadError(error.message)); };
    load();
    return window.bloom?.onShown(() => {
      load();
      (nativeReader ? compactButton : expandButton).current?.focus({ preventScroll: true });
    });
  }, []);
  useLayoutEffect(() => {
    if (!focusMode.current) return;
    focusMode.current = false;
    (expanded ? compactButton : expandButton).current?.focus({ preventScroll: true });
  }, [expanded]);
  useLayoutEffect(() => {
    if (!focusPage.current) return;
    focusPage.current = false;
    window.scrollTo(0, writing ? 0 : readerScroll.current);
    (writing ? backButton : bubbleButton).current?.focus({ preventScroll: true });
  }, [writing]);
  useEffect(() => {
    const element = dialogRef.current;
    if (dialog && element && !element.open) element.showModal();
    if (!dialog && element?.open) element.close();
  }, [dialog]);
  function changeMode(next: boolean) {
    if (window.bloom) return window.bloom.setExpanded(next);
    focusMode.current = true;
    setExpanded(next);
  }
  function changePage(next: boolean) {
    if (next) readerScroll.current = window.scrollY;
    focusPage.current = true;
    setWriting(next);
  }
  function openDialog(value: Dialog) {
    setFormError('');
    setFilename('');
    setDialog(value);
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dialog) return;
    const data = new FormData(event.currentTarget);
    setSubmitting(true);
    setFormError('');
    try {
      if (dialog.kind === 'folder') {
        await api('folders', 'POST', { name: data.get('name') });
        await refresh();
        setNotice({ text: 'Folder created.' });
      } else if (dialog.kind === 'rename') {
        await api(`folders/${dialog.folder.id}`, 'PATCH', { name: data.get('name') });
        await refresh();
        setNotice({ text: 'Folder renamed.' });
      } else if (dialog.kind === 'delete') {
        await api(`folders/${dialog.folder.id}`, 'DELETE');
        setCollection(current => current === dialog.folder.id ? null : current);
        await refresh();
        setNotice({ text: 'Folder deleted.' });
      } else if (dialog.kind === 'publication') {
        await api('publications', 'POST', { title: data.get('title'), url: data.get('url') });
        await refresh();
        setNotice({ text: 'Publication added to the daily digest.' });
      } else {
        const file = data.get('file');
        const upload = file instanceof File && file.name ? file : null;
        if (upload && upload.size > 2_000_000) throw new Error('Choose a file smaller than 2 MB.');
        const content = upload ? await upload.text() : data.get('content');
        const result = await api<Entry & { duplicate?: boolean }>('newsletters', 'POST', { title: data.get('title'), content, filename: upload?.name });
        await refresh();
        setDay(result.day);
        setCollection(null);
        setNotice({ text: result.duplicate ? 'This newsletter is already in your digest.' : 'Newsletter summarized and added to today.' });
      }
      setDialog(null);
    } catch (error) { setFormError((error as Error).message); }
    finally { setSubmitting(false); }
  }
  async function refreshDigest() {
    setRefreshing(true);
    setNotice(null);
    try {
      const result = await api<{ items: Entry[]; warnings: string[] }>('digest/refresh', 'POST', {});
      const next = await refresh();
      setDay(next.today);
      setCollection(null);
      const message = result.items.length ? `Added ${result.items.length} to today’s digest.` : 'No new reads met your criteria.';
      setNotice({ text: [message, ...result.warnings].join(' ') });
    } catch (error) { setNotice({ text: (error as Error).message, error: true }); }
    finally { setRefreshing(false); }
  }
  async function patch(id: string, update: object) {
    setBusyItem(id);
    try {
      const item = await api<Entry>(`items/${id}`, 'PATCH', update);
      setState(current => current && { ...current, items: current.items.map(entry => entry.id === id ? item : entry) });
    } catch (error) { setNotice({ text: (error as Error).message, error: true }); }
    finally { setBusyItem(null); }
  }

  const selectedDay = day || state?.today || '';
  const dates = state ? [...new Set([state.today, yesterdayOf(state.today), ...state.items.map(item => item.day)])].sort().reverse() : [];
  const selectedFolder = state?.folders.find(folder => folder.id === collection);
  const currentItems = state?.items.filter(item => collection === 'liked' ? item.liked : collection ? item.folderIds.includes(collection) : item.day === selectedDay) || [];
  return <>
    <Widget state={state} error={loadError} loading={!state && !loadError} active={!expanded} expandButton={expandButton} onExpand={() => changeMode(true)} />
    {expanded && <main className="reader">
    <header className="reader-header">
      <div className="wordmark">read it sucker</div>
      <div className="reader-controls">
        {writing && <button ref={backButton} className="button ghost" onClick={() => changePage(false)}><ArrowLeft size={17} aria-hidden="true" /> Back</button>}
        <button ref={compactButton} className="button ghost compact-toggle" aria-label="Compact mode" onClick={() => changeMode(false)}><ArrowDownLeft size={17} aria-hidden="true" /></button>
      </div>
    </header>
    {writing ? <section className="writing-page" aria-label="Notes">
      <textarea aria-label="Notes" maxLength={10000} placeholder="Jot down a thought…" disabled={!state} value={notes.notes} onChange={event => notes.edit(event.target.value)} />
      {loadError ? <p className="empty" role="alert">{loadError} <button className="button ghost" onClick={() => { void refresh().catch(error => setLoadError(error.message)); }}>Retry</button></p>
        : <div className="writing-status"><span role="status">{notes.status}</span>{notes.error && <button type="button" onClick={notes.retry}>Retry</button>}</div>}
    </section> : <>
    <div className="reader-layout">
      <aside className="reader-sidebar">
        <div className="history">
          <h2>PER DAY HISTORY</h2>
          <nav aria-label="Digest history">{dates.map(date => <button key={date} aria-current={date === selectedDay && !collection ? 'date' : undefined} onClick={() => {
            setDay(date);
            setCollection(null);
            if (window.matchMedia('(max-width: 690px)').matches) {
              requestAnimationFrame(() => digest.current?.scrollIntoView({ block: 'start' }));
            }
          }}>
            <span>{date === state?.today ? 'Today' : date === dates[1] ? 'Yesterday' : dateLabel(date, { weekday: 'long' })}</span>
            <small>{dateLabel(date, { month: 'short', day: 'numeric' })}</small>
          </button>)}</nav>
          {dates.length > 3 && <p className="history-hint">Scroll for earlier days →</p>}
        </div>
        <button ref={bubbleButton} className="writing-toggle" type="button" aria-label="Open notes" onClick={() => changePage(true)}>
          <img src="/notes-bubble.png" width="76" height="57" alt="" />
        </button>
      </aside>
      <div className="reader-main">
        <section className="intro">
          <h1>{appTitle}</h1>
          <Collage />
          <div className="intro-actions">
            <button className="button primary" onClick={() => openDialog({ kind: 'newsletter' })}><Mail size={17} /> Add newsletter</button>
            <button className="button ghost" disabled={refreshing} onClick={refreshDigest}>{refreshing ? 'Refreshing…' : 'Refresh today’s reads'}</button>
          </div>
        </section>
        {!!state?.newsletterSources?.length && <section className="newsletter-sources" aria-labelledby="newsletter-sources-heading">
          <h2 id="newsletter-sources-heading">Newsletter sources</h2>
          <ul>{state.newsletterSources.map(source => <li key={source.id}>
            <a href={source.url} target="_blank" rel="noopener noreferrer">{source.title} <ArrowUpRight size={13} aria-hidden="true" /></a>
          </li>)}</ul>
          <button className="button ghost" onClick={() => openDialog({ kind: 'publication' })}><Plus size={14} /> Track publication</button>
        </section>}
        {notice && <div className={`notice ${notice.error ? 'error' : ''}`} role={notice.error ? 'alert' : 'status'}>{notice.text}<button aria-label="Dismiss message" onClick={() => setNotice(null)}><X size={17} /></button></div>}
        <section className="shelf" aria-labelledby="shelf-heading">
          <div className="section-heading"><div><div className="eyebrow">THE SHELF</div><h2 id="shelf-heading">Saved reads</h2></div></div>
          <div className="collections">
            <button className="collection liked" aria-pressed={collection === 'liked'} onClick={() => setCollection(collection === 'liked' ? null : 'liked')}>
              <Heart size={19} /><span>Liked<small>{state?.items.filter(item => item.liked).length || 0} saved</small></span>
            </button>
            {state?.folders.map(folder => <div className="collection-card" key={folder.id}>
              <button className="collection" aria-pressed={collection === folder.id} onClick={() => setCollection(collection === folder.id ? null : folder.id)}>
                <Folder size={19} /><span>{folder.name}<small>{state.items.filter(item => item.folderIds.includes(folder.id)).length} saved</small></span>
              </button>
              <div className="collection-tools">
                <button aria-label={`Rename ${folder.name}`} title={`Rename ${folder.name}`} onClick={() => openDialog({ kind: 'rename', folder })}><Pencil size={14} /></button>
                <button aria-label={`Delete ${folder.name}`} title={`Delete ${folder.name}`} onClick={() => openDialog({ kind: 'delete', folder })}><Trash2 size={14} /></button>
              </div>
            </div>)}
            <button className="collection add-folder" onClick={() => openDialog({ kind: 'folder' })}><Plus size={19} /><span>New folder</span></button>
          </div>
        </section>
        <section className="feed" ref={digest} aria-labelledby="feed-heading">
          <div className="section-heading">
            <div><div className="eyebrow">{collection ? 'YOUR COLLECTION' : selectedDay ? dateLabel(selectedDay, { weekday: 'long', month: 'long', day: 'numeric' }).toUpperCase() : 'THE DIGEST'}</div>
              <h2 id="feed-heading">{collection === 'liked' ? 'Liked reads' : selectedFolder?.name || (selectedDay === state?.today ? 'Read today' : 'Daily digest')}</h2></div>
            <span className="entry-count">{currentItems.length} {currentItems.length === 1 ? 'read' : 'reads'}</span>
          </div>
          {loadError ? <p className="empty" role="alert">{loadError} <button className="button ghost" onClick={() => { void refresh().catch(error => setLoadError(error.message)); }}>Retry</button></p>
            : !state ? <p className="empty">Opening your reader…</p>
            : !currentItems.length ? <p className="empty">{collection ? 'Nothing saved here yet.' : 'Nothing on the reading list for this day.'}</p>
            : currentItems.map(item => <ItemCard key={item.id} item={item} folders={state.folders} busy={busyItem !== null} onPatch={update => patch(item.id, update)} />)}
        </section>
      </div>
    </div>
    <dialog ref={dialogRef} onCancel={event => { event.preventDefault(); if (!submitting) setDialog(null); }} aria-labelledby="dialog-heading">
      {dialog && <form onSubmit={submit}>
        <div className="dialog-head">
          <div><div className="eyebrow">MAKE IT YOURS</div><h2 id="dialog-heading">{{
            folder: 'New folder', rename: 'Rename folder', delete: 'Delete folder', newsletter: 'Add a newsletter', publication: 'Track a publication'
          }[dialog.kind]}</h2></div>
          <button type="button" className="circle" disabled={submitting} aria-label="Close dialog" autoFocus={dialog.kind === 'delete'} onClick={() => setDialog(null)}><X size={18} /></button>
        </div>
        {dialog.kind === 'folder' || dialog.kind === 'rename' ? <label>Folder name<input name="name" placeholder="e.g. Startup notes" defaultValue={dialog.kind === 'rename' ? dialog.folder.name : ''} required maxLength={40} autoFocus /></label>
        : dialog.kind === 'delete' ? <p>Delete “{dialog.folder.name}”? Its articles will stay in your digest and in any other folders.</p>
        : dialog.kind === 'publication' ? <>
          <label>Publication name<input name="title" required maxLength={120} autoFocus /></label>
          <label>Public archive or feed URL<input name="url" type="url" required placeholder="https://…" /></label>
        </> : <>
          <p>Paste text or a public URL, or upload a newsletter to summarize it for today’s digest.</p>
          <label>Title <small>(optional)</small><input name="title" placeholder="Give it a name" maxLength={120} /></label>
          <label>Newsletter text or URL<textarea name="content" rows={5} placeholder="Paste here…" /></label>
          <label className="upload"><span>{filename || 'Choose a newsletter file (.eml, .txt, .html)'}</span><input name="file" type="file" accept=".eml,.txt,.html,.htm" onChange={event => setFilename(event.target.files?.[0]?.name || '')} /></label>
        </>}
        {formError && <p role="alert" className="form-error">{formError}</p>}
        <button className="button primary" disabled={submitting}>{submitting ? 'Working…' : {
          folder: 'Create folder', rename: 'Rename folder', delete: 'Delete folder', newsletter: 'Summarize & add', publication: 'Track publication'
        }[dialog.kind]}</button>
      </form>}
    </dialog>
    </>}
    </main>}
  </>;
}

if (window.bloom && !nativeReader) document.documentElement.classList.add('native');
createRoot(document.getElementById('root')!).render(<App />);

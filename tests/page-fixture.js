/** Runs the real public/index.html and its page script in Node against an in-process server.
 *  A small stand-in DOM: markup, ids, classes, focus and events only. No layout, no styles, no real browser. */
import {readFile} from 'node:fs/promises';
import {registerHooks} from 'node:module';
const PUBLIC = new URL('../public/', import.meta.url);
const VOID = new Set(['meta', 'link', 'img', 'input', 'path', 'br', 'hr']);
// Page scripts import from the site root ("/activity.js"); Node would look in the filesystem root.
// The vendored Discord SDK needs Discord around it, so a test supplies its own through globalThis.discordStub.
const SDK = 'data:text/javascript,export class DiscordSDK{constructor(id){return globalThis.discordStub(id)}}';
registerHooks({resolve(specifier, context, next) {
  if (specifier === '/vendor/discord-embedded-app-sdk.js') return next(SDK, context);
  return next(specifier.startsWith('/') ? new URL('.' + specifier, PUBLIC).href : specifier, context);
}});
let page = null, serial = 0;
class Node_ {}
class Element extends Node_ {
  constructor(tag, attributes = {}) {
    super(); this.tag = tag; this.attributes = {}; this.children = []; this.parentElement = null; this.listeners = {}; this.text = '';
    this.dataset = {}; this.className = ''; this.hidden = false; this.disabled = false; this.checked = false; this.clientWidth = 0;
    for (const [name, value] of Object.entries(attributes)) this.setAttribute(name, value);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
    else if (['hidden', 'disabled', 'checked'].includes(name)) this[name] = true;
    else if (name.startsWith('data-')) this.dataset[name.slice(5)] = String(value);
    else if (name === 'id') this.id = String(value);
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  get childNodes() { return this.children; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
  set textContent(value) { this.children = []; this.text = String(value); }
  get options() { return this.all().filter(e => e.tag === 'option'); }
  get value() {
    if (this.tag !== 'select') return this.typed ?? this.attributes.value ?? '';
    const own = o => o.attributes.value ?? o.textContent, options = this.options;
    if (this.typed !== undefined) return options.some(o => own(o) === this.typed) ? this.typed : '';
    const first = options.find(o => 'selected' in o.attributes) ?? options[0]; return first ? own(first) : '';
  }
  set value(value) { this.typed = String(value); }
  get classList() {
    const read = () => new Set(this.className.split(/\s+/).filter(Boolean)), write = set => { this.className = [...set].join(' '); };
    return {contains: name => read().has(name), add: (...names) => write(new Set([...read(), ...names])),
      remove: (...names) => write(new Set([...read()].filter(n => !names.includes(n)))),
      toggle: (name, on = !read().has(name)) => { const set = read(); if (on) set.add(name); else set.delete(name); write(set); return on; }};
  }
  append(...nodes) {
    for (const node of nodes) {
      const list = node.tag === '#fragment' ? node.children.splice(0) : [node instanceof Node_ ? node : Object.assign(new Element('#text'), {text: String(node)})];
      for (const child of list) { child.parentElement = this; this.children.push(child); }
    }
  }
  replaceChildren(...nodes) { this.children = []; this.text = ''; this.append(...nodes); }
  all() { return this.children.flatMap(c => [c, ...c.all()]); }
  matches(selector) {
    return selector.split(',').some(part => {
      const [, tag, rest] = /^([a-z]*)(.*)$/.exec(part.trim());
      return (!tag || tag === this.tag) && [...rest.matchAll(/\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]/g)].every(([, cls, id, name, value]) =>
        cls ? this.classList.contains(cls) : id ? this.id === id : name in this.attributes && (value === undefined || this.attributes[name] === value));
    });
  }
  querySelectorAll(selector) { return this.all().filter(e => e.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  contains(node) { return node === this || this.all().includes(node); }
  addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler); }
  focus() { if (!this.disabled) page.document.activeElement = this; }
  setPointerCapture() {} scrollIntoView() {} close() { this.removeAttribute('open'); } showModal() { this.setAttribute('open', ''); }
  /** A disabled control ignores the user, as in a browser. */
  click() { if (!this.disabled) return page.fire(this, 'click', {}); }
}
function parse(html) {
  const root = new Element('#document'); let at = root;
  const tokens = html.replace(/<!--[\s\S]*?-->|<!doctype[^>]*>/gi, '').matchAll(/<(\/?)([a-z][\w-]*)((?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/gi);
  for (const [, close, tag, attributes, self, text] of tokens) {
    if (text !== undefined) { if (text.trim()) at.append(text); continue; }
    if (close) { while (at.tag !== tag && at.parentElement) at = at.parentElement; at = at.parentElement ?? root; continue; }
    const node = new Element(tag, Object.fromEntries([...attributes.matchAll(/([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)].map(([, k, a, b, c]) => [k, a ?? b ?? c ?? ''])));
    at.append(node); if (!self && !VOID.has(tag)) at = node;
  }
  return root;
}
/** Opens a page. serve(request) answers same-origin requests; the cookie jar and localStorage belong to one browser and may be reused. */
export async function openPage({serve, origin, script, search = '', hash = '', jar = {cookie: ''}, storage = new Map()}) {
  const root = parse(await readFile(new URL('index.html', PUBLIC), 'utf8')), requests = [], frames = [];
  const document = Object.assign(new Element('#document'), {activeElement: root.querySelector('body'), hidden: false, body: root.querySelector('body')});
  document.append(...root.children.splice(0));
  document.getElementById = id => document.all().find(e => e.id === id) ?? null;
  document.createElement = tag => new Element(tag); document.createElementNS = (_ns, tag) => new Element(tag);
  document.createDocumentFragment = () => new Element('#fragment');
  const storageOf = map => ({getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k)});
  page = {document, requests, jar, storage,
    fire(target, type, event) {
      const full = {type, target, preventDefault() {}, ...event}, results = [];
      for (let node = target; node; node = node.parentElement) for (const handler of node.listeners[type] ?? []) results.push(handler(full));
      return Promise.all(results);
    },
    /** A key press goes to whatever has focus, exactly like a real keyboard. */
    key(name) { return page.fire(document.activeElement, 'keydown', {key: name}); },
    $: id => document.getElementById(id),
    text: id => document.getElementById(id).textContent,
    async until(check, label = 'condition') {
      // setImmediate, not setTimeout, so a test may put the page's own timers on a mock clock.
      for (const end = performance.now() + 5000; performance.now() < end;) { if (await check()) return; await new Promise(r => setImmediate(r)); }
      throw new Error(`Timed out waiting for ${label}. Status: ${document.getElementById('game-status').textContent}`);
    },
    sent: (method, pattern) => requests.filter(r => r.method === method && pattern.test(r.path))};
  const opened = page; opened.urls = []; opened.windowListeners = {};
  const define = (name, value) => Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
  define('document', document); define('Node', Node_);
  define('location', {search, hash, pathname: '/', href: origin + '/' + search, reload() {}});
  define('history', {replaceState(_s, _t, url) { page.url = url; }, pushState(_s, _t, url) { opened.urls.push(url); }});
  define('addEventListener', (type, handler) => { if (opened) (opened.windowListeners[type] ??= []).push(handler); });
  define('localStorage', storageOf(storage)); define('sessionStorage', storageOf(new Map()));
  define('requestAnimationFrame', frame => { frames.push(frame); return frames.length; });
  define('confirm', () => true);
  define('fetch', async (path, {method = 'GET', headers = {}, body} = {}) => {
    const request = {method, path, body: body ? JSON.parse(body) : undefined}; opened.requests.push(request);
    const response = await serve(new Request(new URL(path, origin), {method, body, headers: {...headers, ...(jar.cookie ? {cookie: jar.cookie} : {}), ...(method === 'GET' ? {} : {origin})}}));
    request.status = response.status;
    const cookie = response.headers.get('set-cookie'); if (cookie) jar.cookie = cookie.split(';')[0];
    return response;
  });
  await import(new URL(`${script}?page=${++serial}`, PUBLIC).href);
  return opened;
}

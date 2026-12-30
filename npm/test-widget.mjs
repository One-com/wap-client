import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { describeChange } from '../preview/changes.mjs';
import { FakeWap, PreviewToken } from '../preview/fake-wap.mjs';
import { pageOptions, renderPage } from '../preview/page.mjs';
import { REPLIES, samplesReader } from '../preview/replies.mjs';
import { SCENARIOS } from '../preview/scenarios.mjs';
import { resolveStatic } from '../preview/static-path.mjs';
import { WordPressSource, readDefaultSuggestions, readGravityVersion, readI18nDefaults } from '../preview/wp-source.mjs';

const widgetSource = await readFile(new URL('../assets/wap-chat.js', import.meta.url), 'utf8');

// ── Strict HTML reader for renderer output ──────────────────────────────────

const VOID_TAGS = new Set(['img', 'hr', 'br']);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'noscript']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
const decodeEntities = (text) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ENTITIES[name]);
// Text has no raw "<" or ">", and "&" only starts one of the five entities.
const TEXT_RUN = /^(?:[^<>&]|&(?:amp|lt|gt|quot|#39);)+/;
const START_TAG = /^<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z][a-zA-Z0-9:-]*="(?:[^"<>&]|&(?:amp|lt|gt|quot|#39);)*")*)\s*(\/?)>/;
const END_TAG = /^<\/([a-zA-Z][a-zA-Z0-9-]*)>/;
const ATTRIBUTE = /\s+([a-zA-Z][a-zA-Z0-9:-]*)="([^"]*)"/g;

/**
 * Parse the renderer's HTML, accepting only unambiguous markup.
 *
 * Returns `{ tag: '#root', attrs, children }`, where a child is a decoded
 * string or a node of the same shape. Throws on anything a browser could read
 * in more than one way: raw `<`, `>` or `"` in an attribute value, unquoted
 * attributes, a stray `&`, raw-text elements, duplicate attributes, unbalanced
 * tags, a self-closing slash outside void elements and `<svg>` content, and the
 * private-use placeholders the renderer parks text behind. Tag and attribute
 * names are matched case-insensitively but keep their original case in the tree
 * (SVG's `viewBox`).
 *
 * It does not check the HTML content model: a nested `<a>` or a `<p>` inside a
 * `<p>` is accepted, so callers must not rely on it for that.
 *
 * @param {string} html Markup produced by the widget renderer.
 * @returns {{tag: string, attrs: Object<string, string>, children: Array}} The tree.
 */
export function parseRendererHtml(html) {
    if (/[\ue000-\ue003]/.test(html)) throw new Error('leaked placeholder character in the output');
    const root = { tag: '#root', attrs: {}, children: [] };
    const stack = [root];
    let i = 0;
    while (i < html.length) {
        const rest = html.slice(i);
        let match;
        if ((match = rest.match(TEXT_RUN))) {
            stack.at(-1).children.push(decodeEntities(match[0]));
            i += match[0].length;
            continue;
        }
        if ((match = rest.match(START_TAG))) {
            const tag = match[1];
            const name = tag.toLowerCase();
            if (RAW_TEXT_TAGS.has(name)) throw new Error(`raw-text element <${tag}> at ${i}`);
            const attrs = {};
            const seen = new Set();
            for (const attr of match[2].matchAll(ATTRIBUTE)) {
                if (seen.has(attr[1].toLowerCase())) throw new Error(`duplicate attribute ${attr[1]} at ${i}`);
                seen.add(attr[1].toLowerCase());
                attrs[attr[1]] = decodeEntities(attr[2]);
            }
            const isVoid = VOID_TAGS.has(name);
            const inSvg = name === 'svg' || stack.some((open) => open.tag.toLowerCase() === 'svg');
            if (match[3] && !isVoid && !inSvg) throw new Error(`self-closing <${tag}> at ${i}`);
            const node = { tag, attrs, children: [] };
            stack.at(-1).children.push(node);
            if (!isVoid && !match[3]) stack.push(node);
            i += match[0].length;
            continue;
        }
        if ((match = rest.match(END_TAG))) {
            if (stack.at(-1).tag.toLowerCase() !== match[1].toLowerCase()) throw new Error(`</${match[1]}> closes <${stack.at(-1).tag}> at ${i}`);
            stack.pop();
            i += match[0].length;
            continue;
        }
        throw new Error(`ambiguous HTML at ${i}: ${JSON.stringify(rest.slice(0, 60))}`);
    }
    if (stack.length !== 1) throw new Error(`unclosed <${stack.at(-1).tag}>`);
    return root;
}

// Every non-empty innerHTML the widget writes, parsed: `{ node, html, tree }`.
// The fake DOM keeps the string and builds no nodes from it, so a test that
// needs the structure reads it here. That includes streamed replies, which
// reconcileMarkdown writes into a scratch element. Cleared after each test.
const htmlWrites = [];
// Writes parseRendererHtml refused. The setter throws as well, but the widget
// may catch that error, so the hook below fails the test that made the write.
const refusedHtml = [];

afterEach(() => {
    htmlWrites.length = 0;
    assert.deepEqual(refusedHtml.splice(0), [], 'the widget wrote HTML a browser could read in more than one way');
});

class FakeClassList {
    constructor(node) { this.node = node; }
    _set() { return new Set(this.node.className.split(/\s+/).filter(Boolean)); }
    _write(values) { this.node.className = Array.from(values).join(' '); }
    add(...names) { const values = this._set(); names.forEach((name) => values.add(name)); this._write(values); }
    remove(...names) { const values = this._set(); names.forEach((name) => values.delete(name)); this._write(values); }
    contains(name) { return this._set().has(name); }
    toggle(name, force) {
        const values = this._set();
        const enabled = force === undefined ? !values.has(name) : !!force;
        enabled ? values.add(name) : values.delete(name);
        this._write(values);
        return enabled;
    }
}

class FakeNode {
    constructor(tagName = '', nodeType = 1) {
        this.tagName = tagName.toUpperCase();
        this.nodeType = nodeType;
        this.parentNode = null;
        this.childNodes = [];
        this.attributes = new Map();
        this.listeners = new Map();
        this.className = '';
        this.classList = new FakeClassList(this);
        this.style = {
            setProperty: (name, value) => { this.style[name] = value; },
            removeProperty: (name) => { delete this.style[name]; },
        };
        this._text = '';
        this._value = '';
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        this.selected = false;
        this.scrollHeight = 0;
        this.clientHeight = 0;
        this.scrollTop = 0;
        this.offsetWidth = 0;
    }

    get children() { return this.childNodes.filter((node) => node.nodeType === 1); }
    get firstChild() { return this.childNodes[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get options() { return this.children.filter((node) => node.tagName === 'OPTION'); }
    get text() { return this.textContent; }
    get value() {
        if (this.tagName !== 'SELECT') return this._value;
        const selected = this.options.find((option) => option.selected);
        return (selected || this.options[0] || { value: '' }).value;
    }
    set value(value) {
        if (this.tagName !== 'SELECT') {
            this._value = String(value);
            return;
        }
        this.options.forEach((option) => { option.selected = option.value === String(value); });
    }
    get textContent() {
        return this._text + this.childNodes.map((node) => node.textContent).join('');
    }
    set textContent(value) {
        this.childNodes = [];
        this._text = String(value ?? '');
    }
    get innerHTML() { return this._html || ''; }
    set innerHTML(value) {
        const html = String(value);
        let tree;
        try {
            tree = parseRendererHtml(html);
        } catch (error) {
            refusedHtml.push(`${error.message} in ${JSON.stringify(html)}`);
            throw error;
        }
        if (html) htmlWrites.push({ node: this, html, tree });
        this.childNodes = [];
        this._html = html;
        this._text = html.replace(/<[^>]*>/g, '');
    }

    appendChild(node) {
        // As in the DOM, appending a fragment moves its children in, not the fragment.
        if (node.nodeType === 11) {
            [...node.childNodes].forEach((child) => this.appendChild(child));
            return node;
        }
        if (node.parentNode) node.parentNode.removeChild(node);
        this._text = '';
        this.childNodes.push(node);
        node.parentNode = this;
        return node;
    }
    removeChild(node) {
        const index = this.childNodes.indexOf(node);
        if (index !== -1) this.childNodes.splice(index, 1);
        node.parentNode = null;
        return node;
    }
    insertBefore(node, reference) {
        if (!reference) return this.appendChild(node);
        if (node.parentNode) node.parentNode.removeChild(node);
        const index = this.childNodes.indexOf(reference);
        this.childNodes.splice(index === -1 ? this.childNodes.length : index, 0, node);
        this._text = '';
        node.parentNode = this;
        return node;
    }
    replaceWith(node) {
        this.parentNode.insertBefore(node, this);
        this.remove();
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    contains(node) {
        for (let current = node; current; current = current.parentNode) if (current === this) return true;
        return false;
    }
    setAttribute(name, value) {
        this.attributes.set(name, String(value));
        if (name === 'class') this.className = String(value);
        if (name === 'id') this.id = String(value);
    }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }
    removeEventListener(type, listener) {
        const listeners = this.listeners.get(type) || [];
        this.listeners.set(type, listeners.filter((candidate) => candidate !== listener));
    }
    dispatchEvent(event) {
        event.target ||= this;
        event.preventDefault ||= function () {};
        event.stopPropagation ||= function () {};
        for (const listener of this.listeners.get(event.type) || []) listener.call(this, event);
        return true;
    }
    click() { this.dispatchEvent({ type: 'click', detail: 1 }); }
    focus() {
        let top = this;
        while (top.parentNode) top = top.parentNode;
        if (top.nodeType === 9) top.activeElement = this;
    }
    setSelectionRange() {}
    scrollTo({ top }) { this.scrollTop = top; }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
        const selectors = selector.split(',').map((part) => part.trim());
        const matches = [];
        const visit = (node) => {
            for (const child of node.childNodes) {
                if (child.nodeType === 1 && selectors.some((part) => matchesSelector(child, part))) {
                    matches.push(child);
                }
                visit(child);
            }
        };
        visit(this);
        return matches;
    }
}

function matchesSelector(node, selector) {
    const classMatch = selector.match(/^([a-z0-9-]+)?\.([a-z0-9_-]+)$/i);
    if (classMatch) {
        return (!classMatch[1] || node.tagName === classMatch[1].toUpperCase())
            && node.classList.contains(classMatch[2]);
    }
    if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
    return node.tagName === selector.toUpperCase();
}

class FakeDocument extends FakeNode {
    constructor() {
        super('#document', 9);
        this.head = new FakeNode('head');
        this.body = new FakeNode('body');
        this.appendChild(this.head);
        this.appendChild(this.body);
        this.activeElement = null;
        // applyColumnPush() reads and writes custom properties on <html>.
        this.documentElement = new FakeNode('html');
    }
    createElement(tag) { return new FakeNode(tag); }
    createDocumentFragment() { return new FakeNode('#document-fragment', 11); }
    // The visual renderers draw SVG. The fake tree does not model namespaces,
    // so an element is an element — what the tests assert is the shape drawn.
    createElementNS(namespace, tag) {
        const node = new FakeNode(tag);
        node.namespaceURI = namespace;
        return node;
    }
    createTextNode(text) {
        const node = new FakeNode('#text', 3);
        node.textContent = text;
        return node;
    }
    getElementById(id) {
        return this.querySelectorAll('*').find((node) => node.id === id) || null;
    }
    getElementsByTagName(tag) { return this.querySelectorAll(tag); }
}

// A handoff confirmation always offers two choices — switch, or stay with the
// current agent (see AgentHandoffTool in app/lib/agent_runtime/tools.py). The
// widget only renders a picker above 2 real choices (WPIN-8940); a one-choice
// question degrades to a bare free-text composer with no row to click, so the
// tests below have to send both. 'accept' stays first: they click the first option.
const HANDOFF_CHOICES = ['accept', 'decline'];

function json(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function sse(events, done = true) {
    const chunks = events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
    if (done) chunks.push('data: [DONE]\n\n');
    return new Response(chunks.join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
    });
}

async function waitFor(predicate, message) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.fail(message);
}

function find(root, tagName, text) {
    return root.querySelectorAll(tagName).find((node) => node.textContent.includes(text));
}

function mount(fetchImpl, options = {}) {
    const document = new FakeDocument();
    // A nonce-CSP host (partners.one) loads the widget from a <script nonce>.
    if (options.hostNonce) document.currentScript = { nonce: options.hostNonce };
    const root = new FakeNode('div');
    document.body.appendChild(root);
    const windowListeners = new Map();
    const window = {
        WapClientConfig: {},
        console,
        // The column's debounced preference write goes through window.setTimeout.
        setTimeout,
        clearTimeout,
        matchMedia: options.matchMedia || (() => ({ matches: false })),
        customElements: { get: () => null },
        // Streamed text is painted on a frame callback (see scheduleRender in
        // wap-chat.js). Without these, the first text_delta throws and the rest
        // of the SSE stream is never processed.
        requestAnimationFrame: (callback) => setTimeout(() => callback(Date.now()), 0),
        cancelAnimationFrame: (handle) => clearTimeout(handle),
        addEventListener(type, listener) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(listener);
        },
        removeEventListener(type, listener) {
            const listeners = windowListeners.get(type) || [];
            windowListeners.set(type, listeners.filter((candidate) => candidate !== listener));
        },
        dispatchEvent(event) {
            for (const listener of windowListeners.get(event.type) || []) listener.call(window, event);
            return true;
        },
    };
    const context = {
        AbortController,
        console,
        CustomEvent,
        document,
        Event,
        fetch: fetchImpl,
        getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', getPropertyValue: () => '' }),
        // The widget's 45 second session timeout must not keep the test process running.
        setTimeout: (callback, ms) => {
            const timer = setTimeout(callback, ms);
            if (ms >= 45000) timer.unref();
            return timer;
        },
        clearTimeout,
        // No-op: the only interval refreshes "5 minutes ago" labels, and a live
        // one would keep the test process running.
        setInterval: () => 0,
        clearInterval: () => {},
        TextDecoder,
        URL,
        URLSearchParams,
        window,
        ...(options.context || {}),
    };
    // Runs before the widget script, e.g. to give the window a custom element registry.
    if (options.prepare) options.prepare({ document, window });
    vm.runInNewContext(widgetSource, context, { filename: 'wap-chat.js' });
    if (options.autoStart) return { document, root, window };
    const initOptions = Object.assign({
        root,
        loadGravity: false,
        wapBrowserUrl: 'https://wap.test',
        conversationId: 'source-thread',
        getSession: ({ forceNew }) => options.getSession
            ? options.getSession(forceNew)
            : Promise.resolve({ token: forceNew ? 'fresh-token' : 'token' }),
        layout: Object.assign({
            width: 'fluid',
            expandToggle: 'off',
            showHeader: false,
            showNewChat: false,
            showSettings: false,
            showDeleteData: false,
        }, options.layout),
        ...(options.init || {}),
    }, options.consent ? { consent: options.consent } : {});
    // options.column mounts through WapChat.mount() so the test gets the
    // expand()/collapse() handle; everything else uses plain init().
    if (options.column) {
        delete initOptions.root;
        const handle = window.WapChat.mount(document.body, Object.assign(initOptions, { column: options.column }));
        return { document, root: handle.root, window, column: handle };
    }
    window.WapChat.init(initOptions);
    return { document, root, window };
}

// ── Permissions section (RKM-2081) ───────────────────────────────────────────

const PERMISSION_ROWS = [
    {
        id: 'manage-plugin',
        label: 'Manage your Rank Math plugin',
        options: [{ value: 'allow', label: 'Allow' }, { value: 'deny', label: 'Deny' }],
        defaultValue: 'deny',
    },
    {
        id: 'manage-site',
        label: 'Manage your WordPress website',
        options: [{ value: 'deny', label: 'Deny' }],
        defaultValue: 'deny',
    },
];

/** Mount with the settings gear enabled, open the sheet, and return its card. */
async function openSettingsSheet(init, mountOptions = {}) {
    const harness = mount(
        () => json({}),
        Object.assign({ layout: { showHeader: true, showSettings: true }, init }, mountOptions),
    );
    const gear = harness.root
        .querySelectorAll('button')
        .find((node) => node.getAttribute('aria-label') === 'Chat settings');
    assert.ok(gear, 'settings gear should be rendered');
    gear.click();

    const card = harness.root.querySelector('.wap-settings__card');
    assert.ok(card, 'settings sheet should open');
    return Object.assign({ card, gear }, harness);
}

/**
 * Each row's control: its <select>, or for an allow/deny row a view of its toggle
 * that reads and writes the same 'allow'/'deny' values a select would.
 */
function permissionControls(card) {
    return card.querySelectorAll('.wap-settings__row--permission').map((row) => {
        const select = row.querySelector('select');
        if (select) return select;
        const input = row.querySelector('input');
        return {
            toggle: true,
            get value() { return input.checked ? 'allow' : 'deny'; },
            set value(next) { input.checked = next === 'allow'; },
            get disabled() { return input.disabled; },
            dispatchEvent: (event) => input.dispatchEvent(event),
        };
    });
}

test('the right-most header action gets a right-aligned tooltip', async () => {
    const { root } = mount(() => json({}), { layout: { showHeader: true, showNewChat: true, showSettings: true } });
    const tips = root.querySelector('.wap-chat__actions').children;

    assert.equal(tips.length, 2);
    assert.ok(!tips[0].classList.contains('wap-tip--end'), 'New chat keeps its centred tooltip');
    assert.ok(tips[1].classList.contains('wap-tip--end'), 'Settings, at the edge, is right-aligned');
    assert.ok(tips[1].querySelector('.gv-tooltip').classList.contains('gv-arrow-top-right'));
});

test('the header New chat button shows the add icon', async () => {
    const { root } = mount(() => json({}), { layout: { showHeader: true, showNewChat: true } });
    const button = root.querySelector('.wap-chat__actions').querySelectorAll('button')
        .find((node) => node.getAttribute('aria-label') === 'New chat');

    assert.ok(/\/add\.svg$/.test(button.querySelector('gv-icon').getAttribute('src')));
});

test('a click on the empty part of the composer focuses the textarea, but not one on Send', async () => {
    const { root } = mount(() => json({}));
    const textarea = root.querySelector('textarea');
    let focused = 0;
    textarea.focus = () => { focused += 1; };
    const box = root.querySelector('.gv-input-textarea');

    // The fake DOM doesn't bubble, so dispatch on the box with the real target.
    box.dispatchEvent({ type: 'mousedown', target: box.querySelector('.gv-input-toolbar') });
    assert.equal(focused, 1, 'the toolbar strip under the text focuses the textarea');

    const send = box.querySelector('button.gv-button-primary');
    box.dispatchEvent({ type: 'mousedown', target: send });
    assert.equal(focused, 1, 'Send keeps its own click');
});

// ── Message length cap (WAP-26) ──────────────────────────────────────────────

const MAX_MESSAGE_LENGTH = 16000;

async function mountComposer() {
    const requests = [];
    const { root } = mount(async (url, init = {}) => {
        requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
        if (url.endsWith('/api/v1/chat/stream')) return sse([{ type: 'message_end' }]);
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        return json({});
    });
    await waitFor(() => !!root.querySelector('textarea'), 'composer');
    const textarea = root.querySelector('textarea');
    const notice = root.querySelector('.wap-quota-notice');
    const type = (value) => { textarea.value = value; textarea.dispatchEvent({ type: 'input' }); };
    return { root, requests, textarea, notice, type };
}

test('the composer stops input at the backend message cap', async () => {
    const { textarea } = await mountComposer();
    assert.equal(textarea.maxLength, MAX_MESSAGE_LENGTH);
});

test('a message at the cap explains the limit and still sends', async () => {
    const { root, requests, notice, type } = await mountComposer();

    type('x'.repeat(MAX_MESSAGE_LENGTH - 1));
    assert.equal(notice.hidden, true, 'no notice below the cap');

    type('x'.repeat(MAX_MESSAGE_LENGTH));
    assert.equal(notice.hidden, false);
    assert.ok(notice.classList.contains('gv-notice-warning'));
    assert.match(notice.textContent, /up to 16,000 characters/);

    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => requests.some((r) => r.url.endsWith('/chat/stream')), 'stream request');
    assert.equal(requests.find((r) => r.url.endsWith('/chat/stream')).body.message.length, MAX_MESSAGE_LENGTH);
    assert.equal(notice.hidden, true, 'the notice goes once the composer empties');
});

test('a message over the cap set from script is not sent', async () => {
    const { root, requests, textarea, notice } = await mountComposer();

    textarea.value = 'x'.repeat(MAX_MESSAGE_LENGTH + 1); // no input event: maxlength doesn't apply
    root.querySelector('button.gv-button-primary').click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.ok(!requests.some((r) => r.url.endsWith('/chat/stream')), 'nothing reaches the backend');
    assert.equal(textarea.value.length, MAX_MESSAGE_LENGTH + 1, 'the text is kept for the user to shorten');
    assert.equal(notice.hidden, false);
});

test('no permissions configured leaves the settings sheet untouched', async () => {
    const { card } = await openSettingsSheet({});
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(card.querySelectorAll('.wap-settings__rows').length, 0);
    assert.ok(!card.textContent.includes('Permissions'));
});

test('permission rows render, and a single-option row is read-only', async () => {
    const { card } = await openSettingsSheet({
        permissions: PERMISSION_ROWS,
        permissionState: { get: () => Promise.resolve(null), set: () => Promise.resolve() },
    });
    await waitFor(() => permissionControls(card).length === 2, 'both permission rows should render');

    const [plugin, site] = permissionControls(card);
    assert.equal(plugin.toggle, true, 'an allow/deny row is a toggle');
    assert.equal(plugin.disabled, false, 'a two-option row stays interactive');
    assert.equal(site.disabled, true, 'a single-option row is read-only');
    assert.ok(card.textContent.includes('Manage your Rank Math plugin'));
});

test('a row with a value besides allow/deny keeps the select, and a badge shows next to its label', async () => {
    const { card } = await openSettingsSheet({
        permissions: [
            Object.assign({}, PERMISSION_ROWS[0], {
                options: [
                    { value: 'allow', label: 'Allow' },
                    { value: 'ask', label: 'Ask permission' },
                    { value: 'deny', label: 'Deny' },
                ],
            }),
            Object.assign({}, PERMISSION_ROWS[1], { badge: 'Coming soon' }),
        ],
        permissionState: { get: () => Promise.resolve('ask'), set: () => Promise.resolve() },
    });
    await waitFor(() => permissionControls(card).length === 2, 'both rows should render');

    const [plugin, site] = permissionControls(card);
    assert.equal(plugin.tagName, 'SELECT');
    assert.equal(plugin.options.length, 3);
    assert.equal(plugin.value, 'ask');
    assert.equal(site.toggle, true);
    assert.equal(card.querySelector('.wap-settings__badge').textContent, 'Coming soon');
});

test('Delete my data sits in the settings page, not in the header', async () => {
    const { root, card } = await openSettingsSheet({}, { layout: { showHeader: true, showSettings: true, showDeleteData: true } });

    assert.ok(card.querySelector('.wap-settings__delete'), 'the delete action is a settings row');
    assert.equal(
        root.querySelectorAll('button').filter((node) => node.getAttribute('aria-label') === 'Delete my data').length,
        0,
        'no header delete icon next to the gear',
    );
});

/** Click Delete my data in the settings sheet and confirm; resolves with the admin-ajax form the widget posted, if any. */
async function runDeleteMyData(init) {
    const requests = [];
    const harness = mount(
        (url, request = {}) => {
            requests.push({ url: String(url), body: request.body ? String(request.body) : '' });
            return Promise.resolve(String(url).includes('/me/data/erase') ? new Response(null, { status: 204 }) : json({ success: true, data: {} }));
        },
        { layout: { showHeader: true, showSettings: true, showDeleteData: true }, init: Object.assign({ ajaxUrl: AJAX_URL, deleteDataNonce: 'nonce-del', sessionToken: 'token' }, init) },
    );
    harness.root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'Chat settings').click();
    harness.root.querySelector('.wap-settings__delete').click();
    harness.root.querySelector('.gv-button-destructive').click();
    await waitFor(() => requests.some((r) => r.url.includes('/me/data/erase')), 'the WAP erasure request');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ajax = requests.find((r) => r.url === AJAX_URL);
    return ajax ? new URLSearchParams(ajax.body) : null;
}

test('Delete my data posts the product of the chat that ran it to admin-ajax', async () => {
    const form = await runDeleteMyData({ product: 'rankmath' });

    assert.ok(form, 'the local cleanup is requested');
    assert.equal(form.get('action'), 'wap_client_delete_data');
    assert.equal(form.get('_ajax_nonce'), 'nonce-del');
    assert.equal(form.get('product'), 'rankmath');
});

test('Delete my data omits the product when the widget has none', async () => {
    const form = await runDeleteMyData({ product: '' });

    assert.ok(form, 'the local cleanup is requested');
    assert.equal(form.has('product'), false);
});

/** Delete my data against a WAP erase that answers `status`; resolves with the alert text and every URL requested. */
async function runRefusedDeleteMyData(status) {
    const urls = [];
    const harness = mount(
        (url) => {
            urls.push(String(url));
            return Promise.resolve(String(url).includes('/me/data/erase') ? json({ detail: { error: 'refused' } }, status) : json({ success: true, data: {} }));
        },
        { layout: { showHeader: true, showSettings: true, showDeleteData: true }, init: { ajaxUrl: AJAX_URL, deleteDataNonce: 'nonce-del', sessionToken: 'token' } },
    );
    harness.root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'Chat settings').click();
    harness.root.querySelector('.wap-settings__delete').click();
    harness.root.querySelector('.gv-button-destructive').click();
    await waitFor(() => harness.root.querySelectorAll('.gv-notice-alert').length > 0, 'the erase failure shows');
    const text = harness.root.querySelectorAll('.gv-notice-alert').pop().querySelector('.gv-notice-content').textContent;
    return { text, urls };
}

test('a failed erase asks to try again and keeps the local data', async () => {
    const { text, urls } = await runRefusedDeleteMyData(500);

    assert.equal(text, 'Your data could not be deleted. Please try again.');
    assert.equal(urls.includes(AJAX_URL), false, 'no local cleanup when WAP did not confirm the erase');
});

test('a rate-limited erase asks to wait before trying again', async () => {
    const { text, urls } = await runRefusedDeleteMyData(429);

    assert.equal(text, 'You asked to delete your data several times in a short time. Please wait a few minutes and try again.');
    assert.equal(urls.includes(AJAX_URL), false, 'no local cleanup when WAP did not confirm the erase');
});

test('stored values win over defaults, and unknown stored values fall back', async () => {
    const stored = { 'manage-plugin': 'allow', 'manage-site': 'something-else' };
    const { card } = await openSettingsSheet({
        permissions: PERMISSION_ROWS,
        permissionState: { get: (id) => Promise.resolve(stored[id]), set: () => Promise.resolve() },
    });
    await waitFor(() => permissionControls(card).length === 2, 'rows should render');

    const [plugin, site] = permissionControls(card);
    assert.equal(plugin.value, 'allow', 'the stored value is selected');
    assert.equal(site.value, 'deny', 'a value the row does not offer falls back to the default');
});

test('a read failure never throws out of the sheet; the row shows its default', async () => {
    const { card } = await openSettingsSheet({
        permissions: PERMISSION_ROWS,
        permissionState: { get: () => Promise.reject(new Error('store down')), set: () => Promise.resolve() },
    });
    await waitFor(() => permissionControls(card).length === 2, 'rows should still render');

    assert.equal(permissionControls(card)[0].value, 'deny');
});

test('changing a permission saves once and re-mints the session without forceNew', async () => {
    const sets = [];
    const sessions = [];
    const { card } = await openSettingsSheet(
        {
            permissions: PERMISSION_ROWS,
            permissionState: {
                get: () => Promise.resolve('deny'),
                set: (id, value) => { sets.push([id, value]); return Promise.resolve(); },
            },
        },
        {
            getSession: (forceNew) => {
                sessions.push(forceNew);
                return Promise.resolve({ token: 'token-' + sessions.length });
            },
        },
    );
    await waitFor(() => permissionControls(card).length === 2, 'rows should render');
    sessions.length = 0; // drop the mount's own auth

    const plugin = permissionControls(card)[0];
    plugin.value = 'allow';
    plugin.dispatchEvent({ type: 'change' });

    await waitFor(() => sessions.length === 1, 'the session should be re-minted exactly once');
    assert.deepEqual(sets, [['manage-plugin', 'allow']], 'set() is called exactly once');
    assert.deepEqual(
        sessions,
        [false],
        'forceNew must stay false — it revokes and re-mints the Application Password and is throttled',
    );
});

test('a rejected save reverts the control and leaves the session alone', async () => {
    const sessions = [];
    const { card } = await openSettingsSheet(
        {
            permissions: PERMISSION_ROWS,
            permissionState: {
                get: () => Promise.resolve('deny'),
                set: () => Promise.reject(new Error('nope')),
            },
        },
        {
            getSession: (forceNew) => {
                sessions.push(forceNew);
                return Promise.resolve({ token: 'token' });
            },
        },
    );
    await waitFor(() => permissionControls(card).length === 2, 'rows should render');
    sessions.length = 0;

    const plugin = permissionControls(card)[0];
    plugin.value = 'allow';
    plugin.dispatchEvent({ type: 'change' });

    await waitFor(
        () => card.querySelector('.wap-settings__error') && !card.querySelector('.wap-settings__error').hidden,
        'the error notice should appear',
    );
    assert.equal(plugin.value, 'deny', 'the selection reverts to what is actually stored');
    assert.equal(plugin.disabled, false, 'the control is usable again');
    assert.deepEqual(sessions, [], 'a failed save must not re-mint the session');
});

// The WordPress adapter itself (no permissionState hook): admin-ajax replies as WordPress sends them.
const AJAX_URL = 'https://site.test/wp-admin/admin-ajax.php';

async function openWordPressPermissions(setReply) {
    const posts = [];
    const sessions = [];
    const fetchImpl = (url, request = {}) => {
        if (url !== AJAX_URL) return Promise.resolve(json({}));
        const body = Object.fromEntries(new URLSearchParams(request.body));
        posts.push(body);
        if (body.op === 'get') return Promise.resolve(json({ success: true, data: { value: 'deny' } }));
        return Promise.resolve(setReply(body));
    };
    const harness = mount(fetchImpl, {
        layout: { showHeader: true, showSettings: true },
        init: { permissions: PERMISSION_ROWS, ajaxUrl: AJAX_URL, permissionNonce: 'nonce-1', product: 'rankmath' },
        getSession: (forceNew) => {
            sessions.push(forceNew);
            return Promise.resolve({ token: 'token' });
        },
    });
    harness.root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'Chat settings').click();
    const card = harness.root.querySelector('.wap-settings__card');
    await waitFor(() => permissionControls(card).length === 2 && !permissionControls(card)[0].disabled, 'rows should load');
    sessions.length = 0;

    const plugin = permissionControls(card)[0];
    plugin.value = 'allow';
    plugin.dispatchEvent({ type: 'change' });
    return { card, plugin, posts, sessions };
}

async function assertSaveRejected({ card, plugin, sessions }, message) {
    const notice = () => card.querySelector('.wap-settings__error');
    await waitFor(() => notice() && !notice().hidden, 'the error notice should appear');
    assert.equal(plugin.value, 'deny', 'the selection reverts to what is actually stored');
    assert.equal(plugin.disabled, false, 'the control is usable again');
    assert.deepEqual(sessions, [], 'a failed save must not re-mint the session');
    assert.equal(card.querySelector('.wap-settings__error').textContent.includes(message), true);
}

test('WordPress save: success posts the change and re-mints the session', async () => {
    const opened = await openWordPressPermissions(() => json({ success: true, data: { value: 'allow' } }));
    await waitFor(() => opened.sessions.length === 1, 'the session should be re-minted once');
    const set = opened.posts.find((body) => body.op === 'set');
    assert.deepEqual(
        { action: set.action, nonce: set._ajax_nonce, product: set.product, id: set.id, value: set.value },
        { action: 'wap_client_permission_state', nonce: 'nonce-1', product: 'rankmath', id: 'manage-plugin', value: 'allow' },
    );
    assert.equal(opened.plugin.value, 'allow');
});

test('WordPress save: an expired nonce ("-1", 403) is a failure, not a silent success', async () => {
    const opened = await openWordPressPermissions(() => new Response('-1', { status: 403 }));
    await assertSaveRejected(opened, 'Could not save that setting');
});

test('WordPress save: a logged-out reply ("0", 400) is a failure', async () => {
    const opened = await openWordPressPermissions(() => new Response('0', { status: 400 }));
    await assertSaveRejected(opened, 'Could not save that setting');
});

test('WordPress save: the server error message is shown', async () => {
    const opened = await openWordPressPermissions(
        () => json({ success: false, data: { message: 'Insufficient permissions.' } }, 403),
    );
    await assertSaveRejected(opened, 'Insufficient permissions.');
});

test('WordPress save: a 200 reply without success: true is a failure', async () => {
    const opened = await openWordPressPermissions(() => json({ data: { value: 'allow' } }));
    await assertSaveRejected(opened, 'Could not save that setting');
});

test('permission rows without a state hook render read-only', async () => {
    const { card } = await openSettingsSheet({ permissions: PERMISSION_ROWS });
    await waitFor(() => permissionControls(card).length === 2, 'rows should render');

    assert.deepEqual(permissionControls(card).map((node) => node.disabled), [true, true]);
});

test('malformed permission rows are dropped rather than breaking the sheet', async () => {
    const { card } = await openSettingsSheet({
        permissions: [
            { id: 'GOOD-ID', label: 'Uppercase id', options: [{ value: 'a', label: 'A' }], defaultValue: 'a' },
            { id: 'no-options', label: 'No options', options: [], defaultValue: 'a' },
            { id: 'bad-default', label: 'Default off-menu', options: [{ value: 'a', label: 'A' }], defaultValue: 'z' },
            { id: 'dupe', label: 'First wins', options: [{ value: 'a', label: 'A' }], defaultValue: 'a' },
            { id: 'dupe', label: 'Second loses', options: [{ value: 'b', label: 'B' }], defaultValue: 'b' },
        ],
        permissionState: { get: () => Promise.resolve(null), set: () => Promise.resolve() },
    });
    await waitFor(() => permissionControls(card).length === 1, 'only the one valid row survives');

    assert.ok(card.textContent.includes('First wins'));
    assert.ok(!card.textContent.includes('Second loses'));
});

test('configuring permissions with the settings gear hidden warns and renders nothing', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    try {
        const harness = mount(() => json({}), {
            layout: { showHeader: true, showSettings: false },
            init: { permissions: PERMISSION_ROWS },
        });
        const gear = harness.root
            .querySelectorAll('button')
            .find((node) => node.getAttribute('aria-label') === 'Chat settings');
        assert.equal(gear, undefined, 'the gear stays hidden — showSettings is not overridden');
    } finally {
        console.warn = originalWarn;
    }

    assert.ok(
        warnings.some((line) => line.includes('layout.showSettings is false')),
        'the unreachable-section warning should be emitted, got: ' + JSON.stringify(warnings),
    );
});


const agents = [
    {
        role: 'wp-rocket:standard',
        agentId: 'source-id',
        name: 'Assistant',
        displayName: 'WP Rocket Assistant',
        current: true,
    },
    {
        role: 'wp-rocket:performance',
        agentId: 'target-id',
        name: 'Performance Analyst',
        displayName: 'WP Rocket Performance Analyst',
        current: false,
    },
];

const otherAgent = {
    role: 'wp-rocket:seo',
    agentId: 'other-id',
    name: 'SEO Analyst',
    displayName: 'WP Rocket SEO Analyst',
    current: false,
};

// ── Permission card (RKM-2010) ───────────────────────────────────────────────

const APPROVE_VALUE = 'approve:0123456789abcdef';

function permissionQuestionEvent(actions) {
    return {
        type: 'question',
        question: 'English fallback question',
        choices: [{ label: 'Allow', value: APPROVE_VALUE }, { label: "Don't allow", value: 'reject' }],
        multi_select: false,
        allow_free_text: false,
        presentation: { kind: 'permission_request', actions, approveValue: APPROVE_VALUE, rejectValue: 'reject' },
    };
}

// event: the question event, or the whole list of stream events ending in one.
async function askPermission(event, i18n) {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
        if (url.endsWith('/api/v1/chat/stream')) return sse(Array.isArray(event) ? event : [event]);
        if (url.endsWith('/api/v1/chat/resume')) return sse([]);
        return json({});
    };
    const { root } = mount(fetchImpl, i18n ? { init: { i18n } } : {});
    await waitFor(() => !!root.querySelector('textarea'), 'composer');
    root.querySelector('textarea').value = 'fix my SEO';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!root.querySelector('.wap-chat__question-text'), 'the question should render');
    return { root, requests };
}

const GERMAN = {
    permissionAskOne: 'Der Assistent möchte {action} auf deiner Website ausführen. Erlauben?',
    permissionAskMany: 'Der Assistent möchte diese Aktionen ausführen:',
    permissionAskManyConfirm: 'Erlauben?',
    permissionAllow: 'Erlauben',
    permissionDeny: 'Nicht erlauben',
};

test('a permission card is worded from the widget translations, not the server text', async () => {
    const { root, requests } = await askPermission(permissionQuestionEvent(['rank-math/fix-site-seo']), GERMAN);
    const text = root.querySelector('.wap-chat__question-text').textContent;

    assert.equal(text, 'Der Assistent möchte rank-math/fix-site-seo auf deiner Website ausführen. Erlauben?');
    assert.equal(root.querySelector('.wap-chat__question-text').querySelector('code').textContent, 'rank-math/fix-site-seo');
    assert.ok(find(root, 'span', 'Nicht erlauben'), 'the Don\'t allow label is translated');

    root.querySelector('.wap-reply__option').click(); // the first choice is Allow
    await waitFor(() => requests.some((r) => r.url.endsWith('/chat/resume')), 'resume request');
    const resume = requests.find((r) => r.url.endsWith('/chat/resume'));
    assert.equal(resume.body.answer, APPROVE_VALUE, 'Allow resumes with the fingerprinted value, not "approve"');
});

test('a multi-action permission card lists every action as text, never as markup', async () => {
    const actions = ['rank-math/a', 'rank-math/b', '<img src=x onerror=alert(1)>'];
    const { root } = await askPermission(permissionQuestionEvent(actions));
    const question = root.querySelector('.wap-chat__question-text');
    const items = question.querySelectorAll('li').map((li) => li.textContent);

    assert.deepEqual(items, actions);
    assert.equal(question.querySelectorAll('img').length, 0);
    assert.ok(root.querySelector('.wap-chat__question-text').textContent.endsWith('Allow them?'));
});

/**
 * Ask on a page whose layout engine reports `height` pixels of actions in a 240px box:
 * the fake DOM has none, so its ResizeObserver sets both before it reports.
 */
async function askWithActionsHeight(actions, height) {
    let resize = null;
    const event = permissionQuestionEvent(actions);
    const { root } = mount(async (url) => (url.endsWith('/api/v1/chat/stream') ? sse([event]) : json({})), {
        prepare: ({ window }) => {
            window.ResizeObserver = class {
                constructor(callback) { this.callback = callback; }
                observe(node) {
                    if (!node.classList.contains('wap-chat__question-actions')) return;
                    resize = (contentHeight) => {
                        node.clientHeight = Math.min(contentHeight, 240);
                        node.scrollHeight = contentHeight;
                        this.callback();
                    };
                }
            };
        },
    });
    await waitFor(() => !!root.querySelector('textarea'), 'composer');
    root.querySelector('textarea').value = 'turn it on everywhere';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!root.querySelector('.wap-reply'), 'the card should render');
    resize(height);
    return { root, resize, box: root.querySelector('.wap-chat__question-actions') };
}

const FIFTY_SITES = Array.from({ length: 50 }, (_, i) => `site-${i + 1}.example.com: change settings (delay js on)`);

test('every one of 50 actions is a row of the scrolling box, as text', async () => {
    const actions = [...FIFTY_SITES.slice(1), '<b>x</b>.example.com: change settings'];
    const { root } = await askPermission(permissionQuestionEvent(actions));
    const box = root.querySelector('.wap-chat__question-actions');

    assert.deepEqual(box.querySelectorAll('li').map((li) => li.textContent), actions);
    assert.equal(box.querySelectorAll('b').length, 0);
    assert.ok(!box.textContent.includes('Allow them?'), 'the question itself stays in view, outside the box');
});

test('the sentence above the list says how many actions the answer covers, in any language', async () => {
    for (const [i18n, sentence] of [[undefined, 'The assistant wants to run these actions:'], [GERMAN, GERMAN.permissionAskMany]]) {
        const { root } = await askPermission(permissionQuestionEvent(FIFTY_SITES.slice(0, 12)), i18n);
        const question = root.querySelector('.wap-chat__question-text');

        assert.equal(question.querySelector('p').textContent, `${sentence} (12)`);
        assert.equal(question.querySelector('.wap-chat__question-count').textContent, ' (12)');
        // The card is named by its question, so a screen reader announces the number with it.
        assert.equal(root.querySelector('.wap-reply').getAttribute('aria-labelledby'), question.id);
    }
});

test('the list shows that it goes on until its end is reached', async () => {
    const { box, resize } = await askWithActionsHeight(FIFTY_SITES, 2800);
    const goesOn = () => box.classList.contains('wap-chat__question-actions--more');
    const scrollTo = (top) => { box.scrollTop = top; box.dispatchEvent({ type: 'scroll' }); };

    assert.ok(goesOn());
    scrollTo(2800 - 240);
    assert.ok(!goesOn(), 'nothing is left below');
    scrollTo(100);
    assert.ok(goesOn());

    scrollTo(0);
    resize(80);
    assert.ok(!goesOn(), 'a list that fits shows no sign');
});

test('a single action is in the scrolling box too, with its whole sentence', async () => {
    const { root } = await askPermission(permissionQuestionEvent([FIFTY_SITES[0]]));
    assert.equal(
        root.querySelector('.wap-chat__question-actions').textContent,
        `The assistant wants to run ${FIFTY_SITES[0]}. Allow it?`,
    );
});

test('the actions take the focus only while they overflow', async () => {
    const { box, resize } = await askWithActionsHeight(FIFTY_SITES, 2800);
    assert.equal(box.getAttribute('tabindex'), '0', 'a keyboard can reach and scroll the list');

    resize(80);
    assert.equal(box.getAttribute('tabindex'), null, 'a list that fits is not a stop');
});

test('Up/Down scroll the actions when they have the focus, and still reach Allow from the card', async () => {
    const { root, box } = await askWithActionsHeight(FIFTY_SITES, 2800);
    const card = root.querySelector('.wap-reply');
    const doc = docOf(root);
    const press = (key, target) => {
        let prevented = false;
        card.dispatchEvent({ type: 'keydown', key, target, preventDefault: () => { prevented = true; } });
        return prevented;
    };

    box.focus();
    assert.equal(press('ArrowDown', box), false, 'the browser scrolls the box');
    assert.equal(press('ArrowUp', box), false);
    assert.equal(doc.activeElement, box, 'the focus stays on it');

    assert.equal(press('ArrowDown', card), true);
    assert.equal(doc.activeElement, root.querySelector('.wap-reply__option'), 'Down from the card goes to Allow');
});

test('a question without the permission presentation keeps the server text', async () => {
    const event = permissionQuestionEvent(['rank-math/x']);
    delete event.presentation;
    const { root } = await askPermission(event, GERMAN);

    assert.ok(root.querySelector('.wap-chat__question-text').textContent.includes('English fallback question'));
    assert.ok(find(root, 'span', 'Allow'), 'labels come from the server when there is no presentation');
});

// ── Markdown lists (RKM-2088) ───────────────────────────────────────────────

/** Render markdown through the widget: an ask_user question is set as innerHTML. */
async function renderedMarkdown(markdown) {
    const { root } = await askPermission({ type: 'question', question: markdown, choices: [] });
    return root.querySelector('.wap-chat__question-text').innerHTML;
}

test('numbered sections keep their numbering and hold their own paragraphs and steps', async () => {
    const html = await renderedMarkdown([
        '1. **Check your email**',
        '   An invoice is sent automatically.',
        '',
        '2. **Download it**',
        '   1. Log in',
        '   2. Open Invoices',
        '',
        'Done.',
    ].join('\n'));

    assert.equal(html,
        '<ol><li><strong>Check your email</strong><p>An invoice is sent automatically.</p></li>' +
        '<li><strong>Download it</strong><ol><li>Log in</li><li>Open Invoices</li></ol></li></ol>' +
        '<p>Done.</p>');
});

test('an ordered list split by unindented text resumes at its own number', async () => {
    const html = await renderedMarkdown('1. First\n\nAn aside.\n\n2. Second');

    assert.equal(html, '<ol><li>First</li></ol><p>An aside.</p><ol start="2"><li>Second</li></ol>');
});

// ── Step checklist ───────────────────────────────────────────────────────────

const STEP_I18N = {
    searching: 'Searching the web…',
    reading: 'Reading a page…',
    applying: 'Interacting with WordPress…',
    applyingProduct: 'Interacting with {product}…',
};

async function streamSteps(events, i18n = STEP_I18N) {
    const fetchImpl = async (url) => {
        if (url.endsWith('/api/v1/chat/stream')) return sse(events);
        return json({});
    };
    const { root } = mount(fetchImpl, { init: { i18n } });
    await waitFor(() => !!root.querySelector('textarea'), 'composer');
    root.querySelector('textarea').value = 'research this';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!root.querySelector('.gv-step-done') && !root.querySelector('.gv-step-working'), 'the sealed checklist');
    return root;
}

const stepLabels = (loader) => loader.querySelectorAll('span')
    .filter((node) => node.hasAttribute('data-label'))
    .map((node) => node.getAttribute('data-label'));

test('several steps collapse to the latest one, with a caret to show them all', async () => {
    const root = await streamSteps([
        { type: 'status', key: 'searching' },
        { type: 'status', key: 'reading' },
        { type: 'status', key: 'searching' },
        { type: 'message_end' },
    ]);
    const loader = root.querySelector('.gv-stream-loader');

    assert.deepEqual(stepLabels(loader), ['Searching the web…', 'Reading a page…'], 'each label once, in first-seen order');
    assert.ok(loader.classList.contains('wap-steps--many'));
    const latest = loader.querySelectorAll('.wap-step--latest');
    assert.equal(latest.length, 1);
    assert.equal(latest[0].getAttribute('data-label'), 'Searching the web…', 're-activating a step makes it the latest');
    assert.ok(latest[0].classList.contains('gv-step-done'), 'sealed when the turn ends');

    const toggle = loader.querySelector('.wap-steps__toggle');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    toggle.click();
    assert.ok(loader.classList.contains('wap-steps--open'));
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(toggle.getAttribute('aria-label'), 'Hide details');
    toggle.click();
    assert.ok(!loader.classList.contains('wap-steps--open'));
    assert.equal(toggle.getAttribute('aria-label'), 'Show details');
});

test("an ability step names the product WAP sends", async () => {
    const root = await streamSteps([
        { type: 'status', key: 'applying', product: 'WP Rocket' },
        { type: 'message_end' },
    ]);
    assert.deepEqual(stepLabels(root.querySelector('.gv-stream-loader')), ['Interacting with WP Rocket…']);
});

test('an ability step without a product keeps the WordPress wording', async () => {
    const root = await streamSteps([
        { type: 'status', key: 'applying' },
        { type: 'message_end' },
    ]);
    assert.deepEqual(stepLabels(root.querySelector('.gv-stream-loader')), ['Interacting with WordPress…']);
});

test('a host without the applyingProduct string keeps the WordPress wording', async () => {
    const { applyingProduct, ...withoutProduct } = STEP_I18N;
    const root = await streamSteps([
        { type: 'status', key: 'applying', product: 'WP Rocket' },
        { type: 'message_end' },
    ], withoutProduct);
    assert.deepEqual(stepLabels(root.querySelector('.gv-stream-loader')), ['Interacting with WordPress…']);
});

test('a single step has no caret', async () => {
    const root = await streamSteps([
        { type: 'status', key: 'searching' },
        { type: 'message_end' },
    ]);
    const loader = root.querySelector('.gv-stream-loader');

    assert.deepEqual(stepLabels(loader), ['Searching the web…'], 'the Thinking placeholder is relabelled in place');
    assert.equal(loader.querySelector('.wap-steps__toggle'), null);
    assert.ok(!loader.classList.contains('wap-steps--many'));
});

test('the checklist goes once the answer streams, and comes back for a later tool step', async () => {
    let push;
    const fetchImpl = async (url) => {
        if (!url.endsWith('/api/v1/chat/stream')) return json({});
        const body = new ReadableStream({ start(controller) { push = controller; } });
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    };
    const { root } = mount(fetchImpl, { init: { i18n: STEP_I18N } });
    await waitFor(() => !!root.querySelector('textarea'), 'composer');
    root.querySelector('textarea').value = 'research this';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!push, 'the stream opens');

    const send = (event) => push.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    send({ type: 'status', key: 'searching' });
    await waitFor(() => !!root.querySelector('.gv-step-working'), 'the first step');

    send({ type: 'text_delta', delta: 'Let me check one more page.' });
    await waitFor(() => !root.querySelector('.gv-stream-loader'), 'the checklist goes with the first text');

    send({ type: 'status', key: 'reading' });
    await waitFor(() => !!root.querySelector('.gv-stream-loader'), 'a later step brings it back');
    assert.deepEqual(stepLabels(root.querySelector('.gv-stream-loader')), ['Reading a page…']);

    send({ type: 'text_delta', delta: ' Done.' });
    await waitFor(() => !root.querySelector('.gv-stream-loader'), 'and the next text drops it again');
    send({ type: 'message_end' });
    push.close();
});

test('a live reply gets its time only once the stream has ended', async () => {
    let push;
    const fetchImpl = async (url) => {
        if (!url.endsWith('/api/v1/chat/stream')) return json({});
        const body = new ReadableStream({ start(controller) { push = controller; } });
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    };
    const { root } = mount(fetchImpl, { init: { i18n: STEP_I18N } });
    await waitFor(() => !!root.querySelector('textarea'), 'composer');
    root.querySelector('textarea').value = 'research this';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!push, 'the stream opens');

    const send = (chunk) => push.enqueue(new TextEncoder().encode(chunk));
    send(`data: ${JSON.stringify({ type: 'status', key: 'searching' })}\n\n`);
    send(`data: ${JSON.stringify({ type: 'text_delta', delta: 'Half an answer' })}\n\n`);
    await waitFor(() => !root.querySelector('.gv-stream-loader'), 'the answer starts');
    assert.equal(root.querySelector('.wap-msg-time'), null, 'no time while the reply is still streaming');

    send('data: [DONE]\n\n');
    push.close();
    await waitFor(() => !!root.querySelector('.wap-msg-time'), 'the time appears when the turn ends');
    assert.equal(root.querySelectorAll('.wap-msg-time').length, 1);
});

// ── Response selector (RKM-2088) ─────────────────────────────────────────────

function auditQuestion(choices) {
    return {
        type: 'question',
        question: 'Do you want me to run a full SEO audit now?',
        choices,
        multi_select: false,
        allow_free_text: true,
    };
}

const optionLabels = (root) => root.querySelectorAll('.wap-reply__option').map((node) => node.querySelector('.wap-reply__label').textContent);

test('a question the model also wrote as text before calling ask_user shows once', async () => {
    const question = 'Which part would you like to dig into?';
    const { root } = await askPermission([
        { type: 'text_delta', delta: question },
        // The tool call is announced between the text and the question.
        { type: 'tool_use', tool: 'ask_user', input: { question } },
        { type: 'status', phase: 'tool', key: 'working' },
        { ...auditQuestion(['Focus keywords', 'Content score']), question },
    ]);
    const bubble = root.querySelectorAll('.gv-chat-incoming').pop();

    assert.equal(bubble.querySelectorAll('.wap-chat-message-text').length, 0, 'the streamed copy is dropped');
    root.querySelector('.wap-reply__option').click();
    assert.equal(bubble.querySelectorAll('.wap-chat__question-text').length, 1, 'one copy stays in the transcript');
    assert.equal(bubble.querySelectorAll('.wap-chat-message-text').length, 0);
});

test('text before a tool call that is not the question is kept', async () => {
    const { root } = await askPermission([
        { type: 'text_delta', delta: 'Let me check your settings first.' },
        { type: 'tool_use', tool: 'ask_user', input: {} },
        auditQuestion(['Yes, run it', 'Not now']),
    ]);
    const bubble = root.querySelectorAll('.gv-chat-incoming').pop();

    assert.equal(bubble.querySelectorAll('.wap-chat-message-text').length, 1);
});

test('a model-written catch-all option is dropped, leaving the free-text row as the only "else"', async () => {
    const { root } = await askPermission(auditQuestion(['Yes, run it', 'Not now', 'Other (please specify)']));

    assert.deepEqual(optionLabels(root), ['Yes, run it', 'Not now']);
    assert.deepEqual(root.querySelectorAll('.wap-reply__key').map((node) => node.textContent), ['1', '2']);
    assert.ok(root.querySelector('.wap-reply__else').querySelector('input'), 'the free-text row is offered');
});

test('a catch-all option is kept when free text is off, and real options starting with "Other" are kept', async () => {
    const event = auditQuestion(['Other plugins', 'Something else']);
    event.allow_free_text = false;
    const { root } = await askPermission(event);

    assert.deepEqual(optionLabels(root), ['Other plugins', 'Something else']);
    assert.equal(root.querySelector('.wap-reply__else'), null);
});

test('typing in the selector answers with that text instead of a choice', async () => {
    const { root, requests } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    const input = root.querySelector('.wap-reply__else').querySelector('input');
    input.value = 'Only the homepage';
    input.dispatchEvent({ type: 'keydown', key: 'Enter' });

    await waitFor(() => requests.some((r) => r.url.endsWith('/chat/resume')), 'resume request');
    assert.equal(requests.find((r) => r.url.endsWith('/chat/resume')).body.answer, 'Only the homepage');
    assert.equal(root.querySelector('.wap-reply'), null, 'the card is gone');
    assert.ok(find(root, 'li', 'Do you want me to run a full SEO audit now?'), 'the question stays in the transcript');
});

test('the typed answer stops at the backend answer cap', async () => {
    const { root } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    assert.equal(root.querySelector('.wap-reply__else').querySelector('input').maxLength, 8192);
});

test('Skip resumes the run with a skip answer', async () => {
    const { root, requests } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    root.querySelector('.wap-reply__skip').click();

    await waitFor(() => requests.some((r) => r.url.endsWith('/chat/resume')), 'resume request');
    assert.equal(requests.find((r) => r.url.endsWith('/chat/resume')).body.answer, 'The user skipped this question.');
});

function docOf(node) {
    while (node.parentNode) node = node.parentNode;
    return node;
}

test('the selector card takes focus, not its first option', async () => {
    const { root } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    const card = root.querySelector('.wap-reply');
    await waitFor(() => docOf(root).activeElement === card, 'the card focused');

    assert.equal(card.getAttribute('tabindex'), '-1');
});

test('Up/Down step through the options and the free-text field, wrapping at the ends', async () => {
    const { root } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    const card = root.querySelector('.wap-reply');
    const [yes, no] = root.querySelectorAll('.wap-reply__option');
    const input = root.querySelector('.wap-reply__else').querySelector('input');
    const doc = docOf(root);
    const press = (key) => card.dispatchEvent({ type: 'keydown', key, target: doc.activeElement });

    card.focus();
    press('ArrowDown');
    assert.equal(doc.activeElement, yes, 'Down from the card starts at the top');
    press('ArrowDown');
    assert.equal(doc.activeElement, no);
    press('ArrowDown');
    assert.equal(doc.activeElement, input, 'the free-text field is the last stop');
    press('ArrowDown');
    assert.equal(doc.activeElement, yes, 'and wraps to the top');
    press('ArrowUp');
    assert.equal(doc.activeElement, input, 'Up wraps to the bottom');

    root.querySelector('.wap-reply__skip').focus();
    press('ArrowUp');
    assert.equal(doc.activeElement, no, 'Skip counts as the free-text row');

    card.focus();
    press('ArrowUp');
    assert.equal(doc.activeElement, input, 'Up from the card starts at the bottom');
});

test('the selector opens expanded, with a minimize toggle in place of close', async () => {
    const { root } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    const card = root.querySelector('.wap-reply');
    const toggle = root.querySelector('.wap-reply__toggle');

    assert.equal(root.querySelector('.wap-reply__close'), null, 'there is no close button');
    assert.ok(!card.classList.contains('wap-reply--minimized'));
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(toggle.getAttribute('aria-label'), 'Hide options');
    assert.equal(toggle.getAttribute('aria-controls'), root.querySelector('.wap-reply__options').id);
    assert.ok(toggle.querySelector('gv-icon').getAttribute('src').endsWith('expand_more.svg'));
});

test('minimizing keeps the question and the run, expanding brings the same options back', async () => {
    const { root, requests } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    const card = root.querySelector('.wap-reply');
    const toggle = root.querySelector('.wap-reply__toggle');
    const before = optionLabels(root);

    toggle.click();
    assert.ok(card.classList.contains('wap-reply--minimized'));
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(toggle.getAttribute('aria-label'), 'Show options');
    assert.ok(toggle.querySelector('gv-icon').getAttribute('src').endsWith('expand_less.svg'));
    assert.ok(find(card, 'div', 'Do you want me to run a full SEO audit now?'), 'the question stays on the card');
    assert.equal(root.querySelector('textarea').disabled, false, 'the composer stays usable');
    assert.equal(requests.filter((r) => r.url.endsWith('/chat/resume')).length, 0, 'minimizing does not answer');

    toggle.click();
    assert.ok(!card.classList.contains('wap-reply--minimized'));
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(optionLabels(root), before);

    root.querySelector('.wap-reply__option').click();
    await waitFor(() => requests.some((r) => r.url.endsWith('/chat/resume')), 'resume request');
    assert.equal(requests.find((r) => r.url.endsWith('/chat/resume')).body.answer, 'Yes, run it');
});

test('Escape minimizes the selector and moves focus to the toggle', async () => {
    const { root } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    const card = root.querySelector('.wap-reply');
    const toggle = root.querySelector('.wap-reply__toggle');
    const doc = docOf(root);

    root.querySelector('.wap-reply__else').querySelector('input').focus();
    card.dispatchEvent({ type: 'keydown', key: 'Escape', target: doc.activeElement });

    assert.ok(card.classList.contains('wap-reply--minimized'));
    assert.ok(root.querySelector('.wap-reply'), 'the card stays');
    assert.equal(doc.activeElement, toggle);
});

test('a minimized selector ignores the number and arrow keys', async () => {
    const { root, requests } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    const card = root.querySelector('.wap-reply');
    const toggle = root.querySelector('.wap-reply__toggle');
    const doc = docOf(root);
    await waitFor(() => doc.activeElement === card, 'the card focused');

    toggle.click();
    toggle.focus();
    card.dispatchEvent({ type: 'keydown', key: '1', target: toggle });
    card.dispatchEvent({ type: 'keydown', key: 'ArrowDown', target: toggle });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(doc.activeElement, toggle, 'focus does not move onto a hidden row');
    assert.equal(requests.filter((r) => r.url.endsWith('/chat/resume')).length, 0, 'no hidden option is picked');
});

test('typing in the composer while the selector is minimized answers the question', async () => {
    const { root, requests } = await askPermission(auditQuestion(['Yes, run it', 'Not now']));
    root.querySelector('.wap-reply__toggle').click();

    root.querySelector('textarea').value = 'only the homepage';
    root.querySelector('button.gv-button-primary').click();

    assert.equal(root.querySelector('.wap-reply'), null, 'the card is gone');
    assert.ok(find(root, 'li', 'Do you want me to run a full SEO audit now?'), 'the question stays in the transcript');
    assert.equal(requests.filter((r) => r.url.endsWith('/chat/resume')).length, 0, 'it is sent as a normal message');
});

test('widget advertises handoffs and submits object choice values without displaying them', async () => {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/api/v1/chat/source-thread/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/api/v1/chat/resume')) return sse([]);
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: [
                    { label: 'Yes, switch', value: 'handoff-confirm:source-id:target-id' },
                    { label: 'Include diagnostics', value: 'include-diagnostics' },
                ],
                multi_select: true,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'Yes, switch'), 'object choice label');
    const choices = root.querySelectorAll('.wap-reply__option');
    choices[0].click();
    choices[1].click();
    find(root, 'button', 'Confirm').click();
    await waitFor(() => requests.some((request) => request.url.endsWith('/chat/resume')), 'resume request');

    const resume = requests.find((request) => request.url.endsWith('/chat/resume'));
    assert.equal(resume.body.answer, 'handoff-confirm:source-id:target-id, include-diagnostics');
    assert.ok(find(root, 'li', 'Yes, switch, Include diagnostics'));
    assert.equal(find(root, 'li', 'handoff-confirm:source-id:target-id'), undefined);
    assert.equal(find(root, 'li', 'include-diagnostics'), undefined);
    assert.ok(requests.some((request) => request.url.includes('/source-thread/history')));
});

test('accepted handoff switches first and retries the exact target request once', async () => {
    const requests = [];
    let targetAttempts = 0;
    const authCalls = [];
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body, authorization: init.headers && init.headers.Authorization });
        if (url.includes('/api/v1/chat/source-thread/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) {
            return json(body ? {} : { welcomeTitle: '', welcomeMessage: '', promptSuggestions: [] });
        }
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/history')) {
            return json({ messages: [
                { role: 'handoff', sourceAgent: 'Older Assistant', content: '<older brief>' },
                { role: 'assistant', content: 'Earlier target reply' },
            ] });
        }
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: '<keep this as text>',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            targetAttempts++;
            if (targetAttempts === 1) return json({ detail: { error: 'expired' } }, 401);
            return sse([
                { type: 'message_start', agentName: 'WP Rocket Performance Analyst' },
                { type: 'text_delta', delta: 'Target reply' },
                { type: 'message_end', usage: {} },
            ]);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: ['handoff-confirm:source-id:target-id', 'decline'],
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl, {
        getSession: (forceNew) => {
            authCalls.push(forceNew);
            return Promise.resolve({ token: forceNew ? 'fresh-token' : 'token' });
        },
    });
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');

    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'handoff-confirm:source-id:target-id'), 'question choice');

    const choice = root.querySelector('.wap-reply__option');
    choice.click();
    await waitFor(() => targetAttempts === 2, 'target retry');

    const resume = requests.find((request) => request.url.endsWith('/api/v1/chat/resume'));
    assert.equal(resume.body.answer, 'handoff-confirm:source-id:target-id');
    const targetRequests = requests.filter((request) => request.body && request.body.handoff_token);
    assert.equal(targetRequests.length, 2);
    const expectedTargetBody = {
        handoff_token: 'sealed-token',
        agent_role: 'wp-rocket:performance',
    };
    assert.deepEqual(targetRequests.map((request) => request.body), [
        expectedTargetBody,
        expectedTargetBody,
    ]);
    assert.deepEqual(targetRequests.map((request) => request.authorization), [
        'Bearer token',
        'Bearer fresh-token',
    ]);
    assert.deepEqual(authCalls, [false, true]);

    const historyUrls = requests.filter((request) => request.url.includes('/history')).map((request) => request.url);
    assert.ok(historyUrls.some((url) => url.includes('/source-thread/history')));
    assert.ok(historyUrls.some((url) => url.includes('/chat/history')
        && url.includes('agent_role=wp-rocket%3Aperformance')));
    assert.ok(find(root, 'li', 'Handoff from WP Rocket Assistant'));
    assert.ok(find(root, 'li', '<keep this as text>'));
    assert.ok(find(root, 'li', 'Handoff from Older Assistant'));
    assert.ok(find(root, 'li', '<older brief>'));

    const earlierReply = find(root, 'li', 'Earlier target reply');
    assert.equal(earlierReply.querySelector('.wap-meta-author').textContent, 'WP Rocket Performance Analyst');
});

test('accepted handoff does not paint the welcome screen in the target thread (WPIN-8947)', async () => {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/api/v1/chat/source-thread/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) {
            return json({ welcomeTitle: '', welcomeMessage: '', promptSuggestions: [] });
        }
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/history')) {
            return json({ messages: [] });
        }
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: '<keep this as text>',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            return sse([
                { type: 'message_start', agentName: 'WP Rocket Performance Analyst' },
                { type: 'message_end', usage: {} },
            ]);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: ['accept', 'decline'],
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');

    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');

    const choice = root.querySelector('.wap-reply__option');
    choice.click();
    await waitFor(() => requests.some((request) => request.body && request.body.handoff_token), 'target request');

    const brief = find(root, 'li', 'Handoff from WP Rocket Assistant');
    assert.ok(brief, 'handoff brief should be the first item in the target thread');
    assert.equal(root.querySelectorAll('li.wap-welcome').length, 0,
        'no welcome screen should be painted when a handoff transition supplies the first item');
});

test('manual selector change to an empty agent still shows the welcome screen', async () => {
    const requests = [];
    const allAgents = agents.concat(otherAgent);
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/api/v1/chat/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) {
            return json({ welcomeTitle: '', welcomeMessage: '', promptSuggestions: ['Try me'] });
        }
        if (url.includes('/api/v1/chat/agents')) return json({ agents: allAgents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root, window } = mount(fetchImpl);
    await waitFor(() => root.querySelector('select') && root.querySelector('select').options.length === 3, 'agent options');

    const events = [];
    window.addEventListener('wap:agentchange', (event) => events.push(event.detail));

    const select = root.querySelector('select');
    select.value = otherAgent.role;
    select.dispatchEvent({ type: 'change' });
    await waitFor(() => events.length === 1, 'agentchange event');
    await waitFor(() => requests.some((request) => request.url.includes('agent_role=wp-rocket%3Aseo')), 'target history request');
    await waitFor(() => {
        const list = root.querySelector('ul.gv-chat-list');
        return list && list.querySelectorAll('.wap-loading').length === 0;
    }, 'initial load to settle');

    const welcome = root.querySelectorAll('li.wap-welcome')[0];
    assert.ok(welcome, 'welcome screen should still appear for a manual switch to an empty agent');
    assert.equal(welcome.querySelector('.gv-chip').textContent, 'Try me');
});

test('clicking a suggested prompt sends it right away', async () => {
    const streams = [];
    const fetchImpl = async (url, init = {}) => {
        if (url.includes('/api/v1/chat/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) {
            return json({ welcomeTitle: '', welcomeMessage: '', promptSuggestions: ['How to add multiple keywords?'] });
        }
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: agents[0].role });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        if (url.includes('/api/v1/chat/stream')) {
            streams.push(JSON.parse(init.body));
            return sse([{ type: 'message_start' }, { type: 'text_delta', text: 'Sure.' }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => root.querySelector('.gv-chip'), 'suggestion chip');
    root.querySelector('.gv-chip').click();

    await waitFor(() => streams.length === 1, 'the prompt should be streamed without pressing Send');
    assert.equal(streams[0].message, 'How to add multiple keywords?');
    assert.equal(root.querySelector('textarea').value, '', 'the composer is left empty');
    assert.equal(root.querySelectorAll('li.wap-welcome').length, 0, 'the welcome screen is cleared');
});

test('the picker sits in the left toolbar slot and the legal notice under the composer', async () => {
    const fetchImpl = async (url) => {
        if (url.includes('/api/v1/chat/history')) return json({ messages: [] });
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: agents[0].role });
        return json({});
    };
    const { root } = mount(fetchImpl, { init: { termsUrl: 'https://example.test/terms', privacyUrl: 'https://example.test/privacy' } });
    await waitFor(() => root.querySelector('select') && root.querySelector('select').options.length > 0, 'agent options');

    assert.ok(root.querySelector('.gv-toolbar-content').querySelector('.wap-agent-select'), 'picker is in the left slot');
    assert.equal(root.querySelector('.gv-toolbar-end').querySelector('.wap-agent-select'), null);
    const notice = root.querySelector('.gv-input-ai').querySelector('.wap-legal-notice');
    assert.ok(notice, 'the legal notice belongs to the composer');
    assert.ok(notice.querySelectorAll('a').some((a) => a.href === 'https://example.test/privacy'));
    assert.equal(root.querySelector('.wap-chat__meta-bar'), null, 'no separate footer bar');
});

test('a reply shows a relative time and keeps its author for screen readers only', async () => {
    const fetchImpl = async (url) => {
        if (url.includes('/history')) {
            return json({ messages: [
                { role: 'user', content: 'Hi', timestamp: Date.now() - 5 * 60 * 1000 },
                { role: 'assistant', content: 'Hello', timestamp: Date.now() - 5 * 60 * 1000 },
            ] });
        }
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: agents[0].role });
        return json({});
    };
    const { root } = mount(fetchImpl, { init: { locale: 'en_US' } });
    await waitFor(() => root.querySelector('.wap-msg-time'), 'history should render');

    const reply = root.querySelector('li.gv-chat-incoming');
    assert.equal(reply.querySelector('.wap-msg-time').textContent, '5 minutes ago');
    assert.ok(reply.querySelector('.wap-meta-author').className.includes('gv-sr-only'));
    const question = root.querySelector('li.gv-chat-outgoing');
    assert.equal(question.querySelector('.wap-msg-time'), null, 'questions carry no timestamp');
});

test('a reply from history without a timestamp shows no time rather than "now"', async () => {
    const fetchImpl = async (url) => {
        if (url.includes('/history')) return json({ messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }] });
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: agents[0].role });
        return json({});
    };
    const { root } = mount(fetchImpl);
    await waitFor(() => find(root, 'li', 'Hello'), 'history should render');

    assert.equal(root.querySelectorAll('.wap-msg-time').length, 0);
});

test('target authorization retries once and a second 401 is terminal', async () => {
    const requests = [];
    let targetAttempts = 0;
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body, authorization: init.headers && init.headers.Authorization });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: 'Do not send this brief.',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            targetAttempts++;
            if (targetAttempts <= 2) {
                return json({
                    detail: { error: 'unauthorized', message: 'Still unauthorized.' },
                }, 401);
            }
            return sse([{ type: 'message_start' }, { type: 'message_end', usage: {} }]);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl, {
        getSession: (forceNew) => Promise.resolve({ token: forceNew ? 'fresh-token' : 'token' }),
    });
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => !!find(root, 'li', 'Still unauthorized.'), 'terminal target failure');
    await new Promise((resolve) => setTimeout(resolve, 10));

    const targetRequests = requests.filter((request) => request.body && request.body.handoff_token);
    assert.equal(targetAttempts, 2);
    assert.equal(targetRequests.length, 2);
    assert.deepEqual(targetRequests.map((request) => request.authorization), [
        'Bearer token',
        'Bearer fresh-token',
    ]);
    assert.equal(root.querySelector('select').value, 'wp-rocket:standard');
});

test('a remapped target is rejected instead of falling back by role', async () => {
    const requests = [];
    let targetStarts = 0;
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'stale-target-id',
                targetAgent: 'Old Performance Analyst',
                brief: 'brief',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            targetStarts++;
            return sse([]);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => requests.some((request) => request.url.endsWith('/chat/resume')), 'resume request');
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(targetStarts, 0);
    assert.equal(root.querySelector('select').value, 'wp-rocket:standard');
    assert.ok(find(root, 'li', 'An error occurred. Please try again.'));
    assert.equal(root.querySelector('.gv-step-working'), null);
});

for (const [name, resumeResponse] of [
    ['unexpected EOF', () => sse([{
        type: 'agent_handoff',
        sourceRole: 'wp-rocket:standard',
        sourceAgentId: 'source-id',
        sourceAgent: 'WP Rocket Assistant',
        targetRole: 'wp-rocket:performance',
        targetAgentId: 'target-id',
        targetAgent: 'WP Rocket Performance Analyst',
        brief: 'brief',
        handoffToken: 'sealed-token',
    }], false)],
    ['error followed by DONE', () => sse([{
        type: 'agent_handoff',
        sourceRole: 'wp-rocket:standard',
        sourceAgentId: 'source-id',
        sourceAgent: 'WP Rocket Assistant',
        targetRole: 'wp-rocket:performance',
        targetAgentId: 'target-id',
        targetAgent: 'WP Rocket Performance Analyst',
        brief: 'brief',
        handoffToken: 'sealed-token',
    }, { type: 'error', code: 'stream_failed', message: 'Source failed' }])],
]) {
    test(`source ${name} does not switch to the target`, async () => {
        const requests = [];
        let targetStarts = 0;
        const fetchImpl = async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            requests.push({ url, body });
            if (url.includes('/history')) return json({ messages: [] });
            if (url.includes('/api/v1/agents/welcome')) return json({});
            if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
            if (url.endsWith('/api/v1/chat/resume')) return resumeResponse();
            if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
                targetStarts++;
                return sse([]);
            }
            if (url.endsWith('/api/v1/chat/stream')) {
                return sse([{
                    type: 'question',
                    question: 'Switch assistants?',
                    choices: HANDOFF_CHOICES,
                    multi_select: false,
                    allow_free_text: false,
                }]);
            }
            throw new Error(`Unexpected request: ${url}`);
        };

        const { root } = mount(fetchImpl);
        await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
        const textarea = root.querySelector('textarea');
        textarea.value = 'Please help';
        root.querySelector('button.gv-button-primary').click();
        await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
        root.querySelector('.wap-reply__option').click();
        await waitFor(() => requests.some((request) => request.url.endsWith('/chat/resume')), 'resume request');
        await new Promise((resolve) => setTimeout(resolve, 10));

        assert.equal(targetStarts, 0);
        assert.equal(root.querySelector('select').value, 'wp-rocket:standard');
    });
}

for (const [failureName, targetFailure] of [
    ['HTTP', () => json({
        detail: {
            error: 'handoff_mapping_changed',
            message: 'The selected assistant changed.',
        },
    }, 409)],
    ['SSE', () => sse([{
        type: 'error',
        code: 'handoff_mapping_changed',
        message: 'The selected assistant changed.',
    }])],
]) {
test(`target ${failureName} failure before message_start restores the exact source`, async () => {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: 'brief',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            return targetFailure();
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => requests.some((request) => request.body && request.body.handoff_token), 'target request');
    await waitFor(() => root.querySelector('select').value === 'wp-rocket:standard', 'source restore');

    assert.ok(find(root, 'li', 'The selected assistant changed.'));
    assert.ok(requests.some((request) => request.url.includes('/chat/history')
        && request.url.includes('agent_role=wp-rocket%3Astandard')));
});
}

test('target SSE failure after message_start remains on the target', async () => {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: 'brief',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            return sse([
                { type: 'message_start', agentName: 'WP Rocket Performance Analyst' },
                { type: 'error', code: 'stream_failed', message: 'Target failed after starting.' },
            ]);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => requests.some((request) => request.body && request.body.handoff_token), 'target request');
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(root.querySelector('select').value, 'wp-rocket:performance');
    assert.ok(find(root, 'li', 'Target failed after starting.'));
    // Quota is polled after every turn regardless of role, so it's excluded here —
    // this assertion is about not restoring the source, i.e. no history/welcome
    // refetch for the source role.
    assert.equal(
        requests.filter((request) =>
            request.url.includes('agent_role=wp-rocket%3Astandard') && !request.url.includes('/chat/quota')
        ).length,
        0,
    );
});

test('manual selector change cancels a pending automatic continuation', async () => {
    const requests = [];
    let agentLoads = 0;
    let resolveRefresh;
    let targetStarts = 0;
    const refresh = new Promise((resolve) => { resolveRefresh = resolve; });
    const allAgents = agents.concat(otherAgent);
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) {
            agentLoads++;
            if (agentLoads === 2) return refresh;
            return json({ agents: allAgents, current: 'wp-rocket:standard' });
        }
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: 'brief',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            targetStarts++;
            return sse([]);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => agentLoads === 1, 'initial agents');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => agentLoads === 2, 'automatic refresh');

    const select = root.querySelector('select');
    select.value = otherAgent.role;
    select.dispatchEvent({ type: 'change' });
    await waitFor(() => select.value === otherAgent.role, 'manual switch');
    resolveRefresh(json({ agents: allAgents, current: 'wp-rocket:standard' }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(select.value, otherAgent.role);
    assert.equal(targetStarts, 0);
});

test('Stop cancels automatic continuation while the target list refresh is pending', async () => {
    const requests = [];
    let agentLoads = 0;
    let resolveRefresh;
    let targetStarts = 0;
    const refresh = new Promise((resolve) => { resolveRefresh = resolve; });
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) {
            agentLoads++;
            if (agentLoads === 2) return refresh;
            return json({ agents, current: 'wp-rocket:standard' });
        }
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: 'brief',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            targetStarts++;
            return sse([]);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => agentLoads === 1, 'initial agents');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => agentLoads === 2, 'automatic refresh');

    const stopButton = root.querySelector('button.gv-button-primary');
    assert.equal(stopButton.title, 'Stop');
    stopButton.click();
    resolveRefresh(json({ agents, current: 'wp-rocket:standard' }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(root.querySelector('select').value, 'wp-rocket:standard');
    assert.equal(targetStarts, 0);
});

test('Stop cancels source restoration while its agent refresh is pending', async () => {
    const requests = [];
    let agentLoads = 0;
    let resolveRestoreRefresh;
    const restoreRefresh = new Promise((resolve) => { resolveRestoreRefresh = resolve; });
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) {
            agentLoads++;
            if (agentLoads === 3) return restoreRefresh;
            return json({ agents, current: 'wp-rocket:standard' });
        }
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: 'brief',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            return json({
                detail: { error: 'handoff_mapping_changed', message: 'Target failed.' },
            }, 409);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => agentLoads === 1, 'initial agents');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => agentLoads === 3, 'restore refresh');

    const stopButton = root.querySelector('button.gv-button-primary');
    assert.equal(stopButton.title, 'Stop');
    stopButton.click();
    resolveRestoreRefresh(json({ agents, current: 'wp-rocket:standard' }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(root.querySelector('select').value, 'wp-rocket:performance');
    // Quota is polled after every turn regardless of role, so it's excluded here —
    // this assertion is about the cancelled *restore*, i.e. no history/welcome
    // refetch for the source role.
    assert.equal(
        requests.filter((request) =>
            request.url.includes('agent_role=wp-rocket%3Astandard') && !request.url.includes('/chat/quota')
        ).length,
        0,
    );
});

test('Stop aborts an in-flight target stream without restoring the source', async () => {
    const requests = [];
    let targetStarted = false;
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: 'brief',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            targetStarted = true;
            return new Promise((resolve, reject) => {
                init.signal.addEventListener('abort', () => {
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
            });
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => targetStarted, 'target request');

    root.querySelector('button.gv-button-primary').click();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(root.querySelector('select').value, 'wp-rocket:performance');
});

test('a stale agent history response cannot overwrite a newer manual selection', async () => {
    const requests = [];
    let resolveTargetHistory;
    const targetHistory = new Promise((resolve) => { resolveTargetHistory = resolve; });
    const allAgents = agents.concat(otherAgent);
    const fetchImpl = async (url, init = {}) => {
        requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
        if (url.includes('/source-thread/history')) return json({ messages: [] });
        if (url.includes('agent_role=wp-rocket%3Aperformance') && url.includes('/history')) {
            return targetHistory;
        }
        if (url.includes('agent_role=wp-rocket%3Aseo') && url.includes('/history')) {
            return json({ messages: [{ role: 'assistant', content: 'Current SEO history' }] });
        }
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) {
            return json({ agents: allAgents, current: 'wp-rocket:standard' });
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl);
    await waitFor(() => root.querySelector('select').options.length === 3, 'agent options');
    const select = root.querySelector('select');
    select.value = 'wp-rocket:performance';
    select.dispatchEvent({ type: 'change' });
    await waitFor(() => requests.some((request) => request.url.includes('agent_role=wp-rocket%3Aperformance')
        && request.url.includes('/history')), 'target history request');

    select.value = otherAgent.role;
    select.dispatchEvent({ type: 'change' });
    await waitFor(() => !!find(root, 'li', 'Current SEO history'), 'newer history');
    resolveTargetHistory(json({ messages: [{ role: 'assistant', content: 'Stale target history' }] }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(select.value, otherAgent.role);
    assert.equal(find(root, 'li', 'Stale target history'), undefined);
    assert.ok(find(root, 'li', 'Current SEO history'));
});

test('switching agents fires wap:agentchange with the new role', async () => {
    // An embedding page (e.g. the admin chat tester's Connection panel) has no
    // other way to learn the widget switched agents — it doesn't own the
    // in-widget selector and a handoff switches without any user interaction
    // on that selector at all.
    const requests = [];
    const allAgents = agents.concat(otherAgent);
    const fetchImpl = async (url, init = {}) => {
        requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents: allAgents, current: 'wp-rocket:standard' });
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root, window } = mount(fetchImpl);
    await waitFor(() => root.querySelector('select').options.length === 3, 'agent options');

    const events = [];
    window.addEventListener('wap:agentchange', (event) => events.push(event.detail));

    const select = root.querySelector('select');
    select.value = otherAgent.role;
    select.dispatchEvent({ type: 'change' });
    await waitFor(() => events.length === 1, 'agentchange event');

    assert.equal(events[0].role, otherAgent.role);
    assert.equal(events[0].displayName, otherAgent.displayName);
});

test('re-mounting for a different role does not reuse the previous role selection', async () => {
    // The admin tester's Connection panel reconnects by replacing WapClientConfig
    // and calling WapChat.init() again. The module is never reloaded, so anything
    // init() forgets to reset leaks the previous role into the new mount.
    const requests = [];
    let current = 'wp-rocket:standard';
    const fetchImpl = async (url) => {
        requests.push(String(url));
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current });
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root, window } = mount(fetchImpl, { conversationId: '' });
    await waitFor(() => root.querySelector('select').options.length === 2, 'agent options');
    assert.equal(root.querySelector('select').value, 'wp-rocket:standard');

    requests.length = 0;
    current = 'wp-rocket:performance';
    window.WapChat.init();
    await waitFor(() => requests.some((url) => url.includes('/history')), 're-mount history');

    const history = requests.find((url) => url.includes('/history'));
    assert.ok(!history.includes('agent_role='), `re-mount pinned the previous role: ${history}`);
    await waitFor(() => root.querySelector('select').options.length === 2, 're-mount agent options');
    assert.equal(root.querySelector('select').value, 'wp-rocket:performance');
});

// -----------------------------------------------------------------------------
// layout.showAgentSelector (WPIN-9050)
// -----------------------------------------------------------------------------

test('showAgentSelector:false hides the picker but keeps the default agent working', async () => {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{ type: 'message_start' }, { type: 'message_end', usage: {} }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl, { layout: { showAgentSelector: false } });
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');

    // Not appended at all — an appended-but-hidden <select> is still a tab stop.
    assert.equal(root.querySelector('select'), null, 'no agent picker should be in the DOM');
    assert.equal(root.querySelectorAll('.wap-agent-select').length, 0);

    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => requests.some((request) => request.url.endsWith('/api/v1/chat/stream')), 'stream request');
    assert.ok(find(root, 'li', 'Please help'), 'the outgoing message should still render');

    // Hiding the picker must not strand the session without an agent_role.
    const stream = requests.find((request) => request.url.endsWith('/api/v1/chat/stream'));
    assert.equal(stream.body.agent_role, 'wp-rocket:standard');
});

test('showAgentSelector:false still completes a proactive handoff', async () => {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        if (url.endsWith('/api/v1/chat/resume')) {
            return sse([{
                type: 'agent_handoff',
                sourceRole: 'wp-rocket:standard',
                sourceAgentId: 'source-id',
                sourceAgent: 'WP Rocket Assistant',
                targetRole: 'wp-rocket:performance',
                targetAgentId: 'target-id',
                targetAgent: 'WP Rocket Performance Analyst',
                brief: 'Carried context',
                handoffToken: 'sealed-token',
            }]);
        }
        if (url.endsWith('/api/v1/chat/stream') && body && body.handoff_token) {
            return sse([
                { type: 'message_start', agentName: 'WP Rocket Performance Analyst' },
                { type: 'message_end', usage: {} },
            ]);
        }
        if (url.endsWith('/api/v1/chat/stream')) {
            return sse([{
                type: 'question',
                question: 'Switch assistants?',
                choices: HANDOFF_CHOICES,
                multi_select: false,
                allow_free_text: false,
            }]);
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    const { root } = mount(fetchImpl, { layout: { showAgentSelector: false } });
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
    assert.equal(root.querySelector('select'), null, 'no agent picker should be in the DOM');

    const textarea = root.querySelector('textarea');
    textarea.value = 'Please help';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(root, 'span', 'accept'), 'question choice');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => requests.some((request) => request.body && request.body.handoff_token), 'target request');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The picker's options must stay built even when never shown — switchAgent() resolves out of them.
    const target = requests.find((request) => request.body && request.body.handoff_token);
    assert.deepEqual(target.body, {
        handoff_token: 'sealed-token',
        agent_role: 'wp-rocket:performance',
    });
    assert.ok(find(root, 'li', 'Handoff from WP Rocket Assistant'));
    assert.ok(find(root, 'li', 'Carried context'));
});

for (const [name, layout] of [
    ['omitted', {}],
    ['explicitly true', { showAgentSelector: true }],
]) {
    test(`showAgentSelector ${name} renders the picker`, async () => {
        const requests = [];
        const fetchImpl = async (url) => {
            requests.push(String(url));
            if (url.includes('/history')) return json({ messages: [] });
            if (url.includes('/api/v1/agents/welcome')) return json({});
            if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
            if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
            throw new Error(`Unexpected request: ${url}`);
        };

        const { root } = mount(fetchImpl, { layout });
        await waitFor(() => root.querySelector('select') && root.querySelector('select').options.length === 2,
            'agent options');

        const wrap = root.querySelectorAll('.wap-agent-select')[0];
        assert.ok(wrap, 'picker wrapper should be mounted');
        assert.equal(wrap.hidden, false, 'picker should be revealed once agents arrive');
        assert.equal(root.querySelector('select').value, 'wp-rocket:standard');
    });
}

// layout.showVersion

for (const [name, layout, shown] of [
    ['omitted', {}, true],
    ['explicitly true', { showVersion: true }, true],
    ['false', { showVersion: false }, false],
]) {
    test(`showVersion ${name} ${shown ? 'renders' : 'omits'} the settings version note`, async () => {
        const { card } = await openSettingsSheet(
            { version: '9.8.7' },
            { layout: Object.assign({ showHeader: true, showSettings: true }, layout) },
        );
        const note = card.querySelectorAll('.wap-settings__note').find((node) => node.textContent.includes('Version 9.8.7'));
        assert.equal(Boolean(note), shown);
    });
}

// layout.showQuota

// quotaAnswers is consumed one per /chat/quota call; the last one repeats.
function mountQuota(quotaAnswers, options = {}) {
    let quotaCalls = 0;
    const { root } = mount(async (url) => {
        if (url.endsWith('/api/v1/chat/stream')) return sse([{ type: 'message_end' }]);
        if (url.includes('/api/v1/chat/quota')) {
            const answer = quotaAnswers[Math.min(quotaCalls++, quotaAnswers.length - 1)];
            return answer === 'fail' ? { ok: false, status: 500, json: async () => ({}) } : json(answer);
        }
        return json({});
    }, options);
    return { root, quotaCalls: () => quotaCalls };
}

const quotaLayout = { showQuota: true };

for (const [name, layout] of [['omitted', {}], ['false', { showQuota: false }], ['a non-boolean', { showQuota: 'true' }]]) {
    test(`showQuota ${name} renders no indicator`, async () => {
        const { root, quotaCalls } = mountQuota([{ enabled: true, remaining: 50, total: 100 }], { layout });
        await waitFor(() => quotaCalls() > 0, 'quota request');
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(root.querySelector('.wap-quota-indicator'), null);
    });
}

test('showQuota shows the remaining messages and refreshes after a send', async () => {
    const { root, quotaCalls } = mountQuota([
        { enabled: true, remaining: 50, total: 100 },
        { enabled: true, remaining: 49, total: 100 },
    ], { layout: quotaLayout });
    await waitFor(() => root.querySelector('.wap-quota-indicator')?.hidden === false, 'indicator visible');
    const indicator = root.querySelector('.wap-quota-indicator');
    assert.equal(indicator.textContent, '50 of 100 messages left this month');

    const textarea = root.querySelector('textarea');
    textarea.value = 'hello';
    textarea.dispatchEvent({ type: 'input' });
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => indicator.textContent === '49 of 100 messages left this month', 'indicator refreshed');
    assert.equal(quotaCalls(), 2);
});

for (const [name, answer] of [
    ['quota disabled', { enabled: false }],
    ['a failing quota request', 'fail'],
]) {
    test(`showQuota hides the indicator on ${name}`, async () => {
        const { root, quotaCalls } = mountQuota([answer], { layout: quotaLayout });
        await waitFor(() => quotaCalls() > 0, 'quota request');
        await new Promise((resolve) => setTimeout(resolve, 0));
        const indicator = root.querySelector('.wap-quota-indicator');
        assert.equal(indicator.hidden, true);
        assert.equal(root.querySelector('textarea').disabled, false, 'nothing is locked');
    });
}

for (const [name, remaining] of [['low', 5], ['spent', 0]]) {
    test(`showQuota yields to the notice when the quota is ${name}`, async () => {
        const { root } = mountQuota([{ enabled: true, remaining, total: 100 }], { layout: quotaLayout });
        const notice = root.querySelector('.wap-quota-notice');
        await waitFor(() => notice.hidden === false, 'notice shown');
        assert.equal(root.querySelector('.wap-quota-indicator').hidden, true);
    });
}

test('showQuota honours an i18n override', async () => {
    const { root } = mountQuota([{ enabled: true, remaining: 7, total: 10 }], {
        layout: quotaLayout,
        init: { i18n: { quotaRemaining: '{remaining}/{total} left' } },
    });
    await waitFor(() => root.querySelector('.wap-quota-indicator')?.hidden === false, 'indicator visible');
    assert.equal(root.querySelector('.wap-quota-indicator').textContent, '7/10 left');
});

// These tests pin the sequenced fix: consent is always resolved before
// getSession() is ever called (previously these ran in parallel and could race).

test('consent already granted: getSession only runs after consent.get() resolves, session loads, no modal', async () => {
    const requests = [];
    const fetchImpl = async (url) => {
        requests.push(String(url));
        if (url.includes('/history')) return json({ messages: [{ role: 'user', content: 'hi' }] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        throw new Error(`Unexpected request: ${url}`);
    };

    let getSessionCalls = 0;
    const { root } = mount(fetchImpl, {
        getSession: () => {
            getSessionCalls++;
            return Promise.resolve({ token: 'token' });
        },
        consent: {
            get: () => new Promise((resolve) => setTimeout(() => resolve(true), 5)),
            set: () => Promise.resolve(),
        },
    });

    // getSession() must not race ahead of the still-pending consent.get().
    assert.equal(getSessionCalls, 0, 'getSession must wait for consent.get() to resolve');

    await waitFor(() => getSessionCalls > 0, 'getSession eventually called');
    await waitFor(() => requests.some((r) => r.includes('/history')), 'history request');
    await waitFor(() => find(root, 'li', 'hi'), 'history rendered');

    assert.equal(root.querySelector('.wap-consent-modal'), null, 'no consent modal for an already-consented user');
    assert.equal(root.querySelector('textarea').disabled, false, 'composer is unlocked');
});

test('consent refused, then granted via the modal: session loads once, modal never reopens', async () => {
    const requests = [];
    const fetchImpl = async (url) => {
        requests.push(String(url));
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        throw new Error(`Unexpected request: ${url}`);
    };

    let getSessionCalls = 0;
    const { root } = mount(fetchImpl, {
        getSession: () => {
            getSessionCalls++;
            return Promise.resolve({ token: 'token' });
        },
        consent: {
            get: () => Promise.resolve(false),
            set: () => Promise.resolve(true),
        },
    });

    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'consent modal shown');
    assert.equal(getSessionCalls, 0, 'getSession must not run before consent is granted');
    assert.equal(root.querySelector('.wap-loading'), null, 'initial spinner must clear even though the gate is up');

    find(root, 'button', 'Agree and continue').click();

    await waitFor(() => getSessionCalls > 0, 'getSession called after Agree');
    await waitFor(() => requests.some((r) => r.includes('/history')), 'history request after consent');
    await waitFor(() => root.querySelector('.wap-consent-modal') === null, 'modal closes');

    // Give any late/duplicate resolution a turn to (wrongly) reopen the gate.
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(root.querySelector('.wap-consent-modal'), null, 'modal must not reopen after being accepted');
    assert.equal(root.querySelector('textarea').disabled, false, 'composer stays unlocked');
    assert.equal(getSessionCalls, 1, 'authenticate() only ran once');
});

// Before consent there is no session, so the welcome behind the gate can only be
// the host's default. Accepting must end on the agent's own, as a reload does.
test('consent granted via the modal: the welcome screen is the agent\'s, not the host default', async () => {
    const fetchImpl = async (url) => {
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) {
            return json({
                welcomeTitle: 'Your SEO assistant',
                welcomeMessage: 'Ask me about your rankings.',
                promptSuggestions: ['Audit my homepage'],
            });
        }
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        throw new Error(`Unexpected request: ${url}`);
    };

    // Held open, to look at the widget between Agree and the session arriving.
    let releaseSession;
    const sessionReady = new Promise((resolve) => { releaseSession = resolve; });
    const { root } = mount(fetchImpl, {
        getSession: () => sessionReady.then(() => ({ token: 'token' })),
        consent: { get: () => Promise.resolve(false), set: () => Promise.resolve(true) },
    });

    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'consent modal shown');
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => root.querySelector('.wap-consent-modal') === null, 'modal closes');

    assert.equal(root.querySelectorAll('li.wap-welcome').length, 0, 'the host-default welcome is gone once consent is given');
    assert.ok(root.querySelector('.wap-loading'), 'the loading state shows while the session and the agent\'s welcome load');

    releaseSession();
    await waitFor(() => !!find(root, 'h2', 'Your SEO assistant'), 'the agent\'s welcome title is shown');

    const welcomes = root.querySelectorAll('li.wap-welcome');
    assert.equal(welcomes.length, 1, 'one welcome screen');
    assert.equal(welcomes[0].querySelector('.wap-empty__subtitle').textContent, 'Ask me about your rankings.');
    assert.equal(welcomes[0].querySelector('.gv-chip').textContent, 'Audit my homepage');
    assert.equal(root.querySelector('.wap-loading'), null, 'the loading state is cleared');
});

// ── Consent access sentence: {link}…{/link} and {learnMore} ──────────────────

const SITE_ACCESS_URL = 'https://host.test/kb/site-access/';

// Open the consent modal with the given access sentence and return its message paragraph.
async function consentMessage(consentAccessText, siteAccessUrl) {
    const { root } = mount(async (url) => {
        throw new Error(`Unexpected request: ${url}`);
    }, {
        consent: { get: () => Promise.resolve(false), set: () => Promise.resolve(true) },
        init: { siteAccessUrl, i18n: { consentAccessText } },
    });
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'consent modal shown');
    return root.querySelector('.wap-consent-modal').querySelector('p');
}

test('consent access sentence links the {link}-wrapped words inline', async () => {
    const msg = await consentMessage(
        'Uses a safe {link}WordPress Application Password{/link} you can remove at any time.',
        SITE_ACCESS_URL
    );

    const link = find(msg, 'a', 'WordPress Application Password');
    assert.equal(link.href, SITE_ACCESS_URL);
    assert.equal(link.target, '_blank');
    assert.match(msg.textContent, /Uses a safe WordPress Application Password you can remove at any time\.$/);
    assert.doesNotMatch(msg.textContent, /\{\/?link\}/, 'no raw placeholder is shown');
    // One <br> separates the access sentence from the T&C one; none splits the link.
    assert.equal(msg.querySelectorAll('br').length, 1);
});

test('consent access sentence keeps the {link}-wrapped words as text when site_access_url is unset', async () => {
    const msg = await consentMessage('Uses a safe {link}WordPress Application Password{/link}.', '');

    assert.equal([...msg.querySelectorAll('a')].some((a) => a.textContent === 'WordPress Application Password'), false);
    assert.match(msg.textContent, /Uses a safe WordPress Application Password\.$/);
});

test('consent access sentence still puts {learnMore} on a line of its own', async () => {
    const msg = await consentMessage('Uses a safe password. {learnMore}', SITE_ACCESS_URL);

    assert.equal(find(msg, 'a', 'Learn more').href, SITE_ACCESS_URL);
    assert.equal(msg.querySelectorAll('br').length, 2);
});

// ── Consent reminder: {contact}…{/contact} and {docs}…{/docs} ─────────────────

const CONTACT_URL = 'https://host.test/contact/';
const DOCS_URL = 'https://host.test/docs/';

// Refuse consent through the modal's Cancel button and return the reminder's
// text paragraph, plus the harness for follow-up clicks.
async function consentReminder(init = {}) {
    const harness = mount(async (url) => {
        throw new Error(`Unexpected request: ${url}`);
    }, {
        consent: { get: () => Promise.resolve(false), set: () => Promise.resolve(true) },
        init,
    });
    await waitFor(() => !!harness.root.querySelector('.wap-consent-modal'), 'consent modal shown');
    find(harness.root.querySelector('.wap-consent-modal'), 'button', 'Cancel').click();
    await waitFor(() => !!harness.root.querySelector('.wap-consent-gate'), 'consent reminder shown');
    return { ...harness, content: harness.root.querySelector('.wap-consent-gate').querySelector('.gv-notice-content') };
}

const CONSENT_TEXT = 'Accept the terms, or {contact}contact support{/contact} or read {docs}the docs{/docs}.';

test('consent reminder links {contact} and {docs} in new tabs', async () => {
    const { content } = await consentReminder({
        contactUrl: CONTACT_URL,
        docsUrl: DOCS_URL,
        i18n: { consentRequired: CONSENT_TEXT },
    });

    const links = content.querySelectorAll('a');
    assert.equal(links.length, 2);
    assert.equal(find(content, 'a', 'contact support').href, CONTACT_URL);
    assert.equal(find(content, 'a', 'the docs').href, DOCS_URL);
    for (const link of links) {
        assert.equal(link.target, '_blank');
        assert.equal(link.rel, 'noopener noreferrer');
    }
    assert.equal(content.textContent, 'Accept the terms, or contact support or read the docs.');
});

test('consent reminder shows the labels as plain text without URLs', async () => {
    const { content } = await consentReminder({ i18n: { consentRequired: CONSENT_TEXT } });

    assert.equal(content.querySelectorAll('a').length, 0);
    assert.equal(content.textContent, 'Accept the terms, or contact support or read the docs.');
});

test('consent reminder keeps a javascript: or relative URL as plain text', async () => {
    for (const url of ['javascript:alert(1)', '/contact/', 'data:text/html,x']) {
        const { content } = await consentReminder({
            contactUrl: url,
            docsUrl: url,
            i18n: { consentRequired: CONSENT_TEXT },
        });
        assert.equal(content.querySelectorAll('a').length, 0, `${url} is not linked`);
        assert.equal(content.textContent, 'Accept the terms, or contact support or read the docs.');
    }
});

test('consent reminder checks the URL scheme case-insensitively and from the start', async () => {
    const linked = await consentReminder({
        contactUrl: 'HTTPS://host.test/contact/',
        i18n: { consentRequired: 'Ask {contact}support{/contact}.' },
    });
    // The test DOM keeps the attribute as written; a browser lowercases the scheme.
    assert.equal(find(linked.content, 'a', 'support').href.toLowerCase(), 'https://host.test/contact/');

    const plain = await consentReminder({
        contactUrl: 'foo http://host.test/contact/',
        i18n: { consentRequired: 'Ask {contact}support{/contact}.' },
    });
    assert.equal(plain.content.querySelectorAll('a').length, 0, 'a scheme in the middle is not linked');
    assert.equal(plain.content.textContent, 'Ask support.');
});

test('consent reminder accepts a mailto: contact URL', async () => {
    const { content } = await consentReminder({
        contactUrl: 'mailto:help@host.test',
        i18n: { consentRequired: 'Write to {contact}support{/contact}.' },
    });
    assert.equal(find(content, 'a', 'support').href, 'mailto:help@host.test');
});

test('consent reminder drops a bare {contact} and keeps an unknown {foo} as text', async () => {
    const { content } = await consentReminder({
        contactUrl: CONTACT_URL,
        i18n: { consentRequired: 'Accept first {contact} and {foo}{/foo} or {bar}.' },
    });

    assert.equal(content.querySelectorAll('a').length, 0);
    assert.equal(content.textContent, 'Accept first  and {foo}{/foo} or {bar}.');
});

test('consent reminder does not inject markup from a label', async () => {
    const { content } = await consentReminder({
        contactUrl: CONTACT_URL,
        i18n: { consentRequired: 'Try {contact}<img src=x onerror=alert(1)>{/contact} <b>now</b>.' },
    });

    assert.equal(content.querySelectorAll('img').length, 0);
    assert.equal(content.querySelectorAll('b').length, 0);
    assert.equal(find(content, 'a', '<img').textContent, '<img src=x onerror=alert(1)>');
    assert.equal(content.textContent, 'Try <img src=x onerror=alert(1)> <b>now</b>.');
});

test('consent reminder without placeholders is the plain text, with or without URLs', async () => {
    const text = 'You need to accept the terms & conditions to use the assistant.';
    for (const init of [{}, { contactUrl: CONTACT_URL, docsUrl: DOCS_URL }]) {
        const { content } = await consentReminder({ ...init, i18n: { consentRequired: text } });
        assert.equal(content.querySelectorAll('a').length, 0);
        assert.equal(content.textContent, text);
    }
    // The built-in default has no placeholders either.
    const { content } = await consentReminder({ contactUrl: CONTACT_URL });
    assert.equal(content.textContent, 'You need to accept the Terms & Conditions to use the assistant.');
});

test('consent reminder: Review Terms & Conditions reopens the popup and removes the reminder', async () => {
    const { root } = await consentReminder({ contactUrl: CONTACT_URL, i18n: { consentRequired: CONSENT_TEXT } });

    assert.equal(root.querySelector('.wap-consent-modal'), null, 'the popup is closed after Cancel');
    find(root.querySelector('.wap-consent-gate'), 'button', 'Review Terms & Conditions').click();

    assert.ok(root.querySelector('.wap-consent-modal'), 'the popup reopens');
    assert.equal(root.querySelector('.wap-consent-gate'), null, 'the reminder row is removed');
});

// ── Connection errors: errorUnavailable and errorAuthFailed carry links ───────

const SERVER_UNAVAILABLE = 'The assistant is temporarily unavailable. Please try again in a few minutes.';
const UNAVAILABLE_TEXT = 'Unavailable. {contact}Contact support{/contact} or read {docs}the docs{/docs}.';
const LINK_URLS = { contactUrl: CONTACT_URL, docsUrl: DOCS_URL };

// Mount on the built-in WordPress session (admin-ajax) answering with `reply`,
// and wait for the first alert notice.
async function failedAjaxAuth(reply, init = {}) {
    const harness = mount(async (url) => {
        if (url === AJAX_URL) return json(reply, 403);
        throw new Error(`Unexpected request: ${url}`);
    }, { init: { ajaxUrl: AJAX_URL, authNonce: 'nonce', getSession: undefined, ...init } });
    await waitFor(() => harness.root.querySelectorAll('.gv-notice-alert').length > 0, 'an error notice is shown');
    return { ...harness, content: harness.root.querySelector('.gv-notice-alert').querySelector('.gv-notice-content') };
}

const unavailableReply = (code) => ({ success: false, data: { ...(code ? { code } : {}), message: SERVER_UNAVAILABLE } });

test('a failed ajax_auth with the unavailable code shows errorUnavailable with its links', async () => {
    const { content } = await failedAjaxAuth(unavailableReply('wap_client_unavailable'), {
        ...LINK_URLS,
        i18n: { errorUnavailable: UNAVAILABLE_TEXT },
    });

    assert.equal(find(content, 'a', 'Contact support').href, CONTACT_URL);
    assert.equal(find(content, 'a', 'the docs').href, DOCS_URL);
    assert.equal(find(content, 'a', 'the docs').rel, 'noopener noreferrer');
    assert.equal(content.textContent, 'Unavailable. Contact support or read the docs.');
});

test('a failed ajax_auth shows the server text unchanged without the key, or without the code', async () => {
    const cases = [
        ['no key', unavailableReply('wap_client_unavailable'), {}],
        ['empty key', unavailableReply('wap_client_unavailable'), { i18n: { errorUnavailable: '' } }],
        ['no code', unavailableReply(''), { i18n: { errorUnavailable: UNAVAILABLE_TEXT } }],
        ['another code', unavailableReply('something_else'), { i18n: { errorUnavailable: UNAVAILABLE_TEXT } }],
    ];
    for (const [name, reply, init] of cases) {
        const { content } = await failedAjaxAuth(reply, { ...LINK_URLS, ...init });
        assert.equal(content.textContent, SERVER_UNAVAILABLE, name);
        assert.equal(content.querySelectorAll('a').length, 0, name);
    }
});

test('errorUnavailable shows its labels as plain text without URLs and never injects markup', async () => {
    const plain = await failedAjaxAuth(unavailableReply('wap_client_unavailable'), { i18n: { errorUnavailable: UNAVAILABLE_TEXT } });
    assert.equal(plain.content.querySelectorAll('a').length, 0);
    assert.equal(plain.content.textContent, 'Unavailable. Contact support or read the docs.');

    const hostile = await failedAjaxAuth(unavailableReply('wap_client_unavailable'), {
        contactUrl: 'javascript:alert(1)',
        docsUrl: DOCS_URL,
        i18n: { errorUnavailable: '{contact}<img src=x onerror=alert(1)>{/contact} <b>x</b> {docs}d{/docs}' },
    });
    assert.equal(hostile.content.querySelectorAll('img').length, 0);
    assert.equal(hostile.content.querySelectorAll('b').length, 0);
    assert.equal(hostile.content.querySelectorAll('a').length, 1, 'only the http docs URL is linked');
    assert.equal(hostile.content.textContent, '<img src=x onerror=alert(1)> <b>x</b> d');
});

// A WAP that rejects every credential: loads fail with 401 until the re-auth budget is spent.
function rejectingWap(extra = () => null) {
    return async (url, init = {}) => {
        const answered = extra(url, init);
        if (answered) return answered;
        if (url.includes('/history')) return json({ detail: { error: 'unauthorized' } }, 401);
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        throw new Error(`Unexpected request: ${url}`);
    };
}

const AUTH_FAILED_TEXT = 'No connection. {contact}Contact support{/contact} or read {docs}the docs{/docs}.';

test('errorAuthFailed renders its links in the terminal notice, and Try again stays', async () => {
    const { root } = mount(rejectingWap(), { init: { ...LINK_URLS, i18n: { errorAuthFailed: AUTH_FAILED_TEXT } } });
    await waitFor(() => !!root.querySelector('.wap-auth-failure'), 'the terminal notice shows');

    const content = root.querySelector('.wap-auth-failure').querySelector('.gv-notice-content');
    assert.equal(find(content, 'a', 'Contact support').href, CONTACT_URL);
    assert.equal(find(content, 'a', 'the docs').target, '_blank');
    assert.equal(content.textContent, 'No connection. Contact support or read the docs.');
    assert.ok(find(root.querySelector('.wap-auth-failure'), 'button', 'Try again'));
});

test('errorAuthFailed shows plain text without URLs and never injects markup', async () => {
    const plain = mount(rejectingWap(), { init: { i18n: { errorAuthFailed: AUTH_FAILED_TEXT } } });
    await waitFor(() => !!plain.root.querySelector('.wap-auth-failure'), 'the terminal notice shows');
    const plainContent = plain.root.querySelector('.wap-auth-failure').querySelector('.gv-notice-content');
    assert.equal(plainContent.querySelectorAll('a').length, 0);
    assert.equal(plainContent.textContent, 'No connection. Contact support or read the docs.');

    const hostile = mount(rejectingWap(), {
        init: { contactUrl: 'javascript:alert(1)', i18n: { errorAuthFailed: '{contact}<img src=x onerror=alert(1)>{/contact}' } },
    });
    await waitFor(() => !!hostile.root.querySelector('.wap-auth-failure'), 'the terminal notice shows');
    const hostileContent = hostile.root.querySelector('.wap-auth-failure').querySelector('.gv-notice-content');
    assert.equal(hostileContent.querySelectorAll('img').length, 0);
    assert.equal(hostileContent.querySelectorAll('a').length, 0);
    assert.equal(hostileContent.textContent, '<img src=x onerror=alert(1)>');
});

test('errorAuthFailed without placeholders is shown unchanged', async () => {
    const text = 'Could not connect. Reload the page.';
    const { root } = mount(rejectingWap(), { init: { ...LINK_URLS, i18n: { errorAuthFailed: text } } });
    await waitFor(() => !!root.querySelector('.wap-auth-failure'), 'the terminal notice shows');
    assert.equal(root.querySelector('.wap-auth-failure').querySelector('.gv-notice-content').textContent, text);
});

test('delete data with the re-auth budget spent shows the links, not the raw markers', async () => {
    const erases = [];
    const fetchImpl = rejectingWap((url, init) => {
        if (!url.endsWith('/api/v1/me/data/erase')) return null;
        erases.push(init.method);
        return json({ detail: { error: 'unauthorized' } }, 401);
    });
    // The history load is fine here, so only the erase exhausts the budget.
    const wap = async (url, init) => url.includes('/history') ? json({ messages: [] }) : fetchImpl(url, init);
    const { root } = mount(wap, {
        layout: { showHeader: true, showSettings: true, showDeleteData: true },
        init: { ...LINK_URLS, i18n: { errorAuthFailed: AUTH_FAILED_TEXT } },
    });
    await waitFor(() => root.querySelectorAll('button').some((node) => node.getAttribute('aria-label') === 'Chat settings'), 'settings gear');
    root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'Chat settings').click();
    root.querySelector('.wap-settings__delete').click();
    await waitFor(() => !!root.querySelector('.wap-confirm'), 'the confirmation shows');
    find(root.querySelector('.wap-confirm'), 'button', 'Delete my data').click();
    await waitFor(() => root.querySelectorAll('.gv-notice-alert').length > 0, 'the erase failure shows');

    const notice = root.querySelectorAll('.gv-notice-alert').pop();
    const content = notice.querySelector('.gv-notice-content');
    assert.equal(find(content, 'a', 'Contact support').href, CONTACT_URL);
    assert.equal(content.textContent, 'No connection. Contact support or read the docs.');
    assert.doesNotMatch(root.textContent, /\{\/?(contact|docs)\}/, 'no raw marker anywhere');
    assert.equal(find(notice, 'button', 'Try again'), undefined, 'no retry button: it would restart the session, not the erase');
    assert.ok(erases.length > 1, 'the failing erase was retried at least once before giving up (the exact count is not asserted: a successful history call resets the re-auth budget)');
});

// ── OAuth consent card: the callback's code is redeemed under this session ────

const CALLBACK_ORIGIN = 'https://callback.test';

function consentQuestion() {
    return {
        type: 'question',
        question: 'To use GTmetrix, authorize access in the tab that opens.',
        choices: [
            { label: "I've connected", value: 'connected' },
            { label: 'Cancel', value: 'cancel' },
        ],
        multi_select: false,
        allow_free_text: false,
        presentation: {
            kind: 'mcp_oauth_consent',
            url: 'https://auth.gtmetrix.test/authorize?state=flow-1',
            serverLabel: 'GTmetrix',
            correlation: 'flow-1',
            callbackOrigin: CALLBACK_ORIGIN,
        },
    };
}

async function mountWithConsentCard(redeemResponse = () => new Response(null, { status: 204 })) {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body, headers: init.headers || {} });
        if (url.includes('/api/v1/chat/source-thread/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/api/v1/mcp/oauth/redeem')) return redeemResponse();
        if (url.endsWith('/api/v1/chat/resume')) return sse([]);
        if (url.endsWith('/api/v1/chat/stream')) return sse([consentQuestion()]);
        throw new Error(`Unexpected request: ${url}`);
    };
    const mounted = mount(fetchImpl);
    await waitFor(() => requests.some((request) => request.url.includes('/chat/agents')), 'initial load');
    mounted.root.querySelector('textarea').value = 'Connect GTmetrix';
    mounted.root.querySelector('button.gv-button-primary').click();
    await waitFor(() => !!find(mounted.root, 'a', 'Authorize GTmetrix'), 'consent card');
    return Object.assign(mounted, { requests });
}

function postCallback(window, origin, data) {
    window.dispatchEvent({ type: 'message', origin, data });
}

test('consent card redeems the callback code under its own session, then answers connected', async () => {
    const { window, requests } = await mountWithConsentCard();

    postCallback(window, CALLBACK_ORIGIN, { type: 'wap:mcp-oauth-code', state: 'flow-1', code: 'the-code' });
    await waitFor(() => requests.some((request) => request.url.endsWith('/chat/resume')), 'resume after redeem');

    const redeem = requests.find((request) => request.url.endsWith('/api/v1/mcp/oauth/redeem'));
    assert.deepEqual(redeem.body, { state: 'flow-1', code: 'the-code' });
    assert.match(redeem.headers.Authorization, /^Bearer /);
    const resume = requests.find((request) => request.url.endsWith('/chat/resume'));
    assert.equal(resume.body.answer, 'connected');
});

test('consent card ignores a code posted from any other origin or for another flow', async () => {
    const { window, requests } = await mountWithConsentCard();

    postCallback(window, 'https://attacker.test', { type: 'wap:mcp-oauth-code', state: 'flow-1', code: 'x' });
    postCallback(window, CALLBACK_ORIGIN, { type: 'wap:mcp-oauth-code', state: 'other-flow', code: 'x' });
    postCallback(window, CALLBACK_ORIGIN, { type: 'wap:mcp-oauth-code', state: 'flow-1' });
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(requests.some((request) => request.url.endsWith('/mcp/oauth/redeem')), false);
    assert.equal(requests.some((request) => request.url.endsWith('/chat/resume')), false);
});

test('a refused redeem leaves the card unanswered and says so', async () => {
    const { window, root, requests } = await mountWithConsentCard(() => json({ detail: { error: 'forbidden' } }, 403));

    postCallback(window, CALLBACK_ORIGIN, { type: 'wap:mcp-oauth-code', state: 'flow-1', code: 'the-code' });
    await waitFor(() => !!find(root, 'div', 'could not be completed'), 'failure hint');

    assert.equal(requests.some((request) => request.url.endsWith('/chat/resume')), false);
    assert.ok(find(root, 'span', 'Cancel'), 'the card is still answerable');
});

test('a consent card restored after a reload still redeems the popup code, without opening a window', async () => {
    const requests = [];
    let opened = 0;
    const fetchImpl = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null;
        requests.push({ url, body });
        if (url.includes('/api/v1/chat/source-thread/history')) {
            const { type, ...pending } = consentQuestion();
            return json({ messages: [], pendingQuestion: pending });
        }
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/api/v1/mcp/oauth/redeem')) return new Response(null, { status: 204 });
        if (url.endsWith('/api/v1/chat/resume')) return sse([]);
        throw new Error(`Unexpected request: ${url}`);
    };
    const { window, root } = mount(fetchImpl);
    window.open = () => { opened += 1; return null; };
    await waitFor(() => !!find(root, 'a', 'Authorize GTmetrix'), 'restored consent card');

    postCallback(window, CALLBACK_ORIGIN, { type: 'wap:mcp-oauth-code', state: 'flow-1', code: 'the-code' });
    await waitFor(() => requests.some((request) => request.url.endsWith('/chat/resume')), 'resume after redeem');

    assert.equal(opened, 0);
});

test('a duplicate callback message after success does not redeem twice', async () => {
    const { window, requests } = await mountWithConsentCard();
    const message = { type: 'wap:mcp-oauth-code', state: 'flow-1', code: 'the-code' };

    postCallback(window, CALLBACK_ORIGIN, message);
    await waitFor(() => requests.some((request) => request.url.endsWith('/chat/resume')), 'first resume');
    postCallback(window, CALLBACK_ORIGIN, message);
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(requests.filter((request) => request.url.endsWith('/mcp/oauth/redeem')).length, 1);
});

// ── New chat ─────────────────────────────────────────────────────────────────

/**
 * Mount on a conversation with one earlier message, click New chat and confirm.
 * `newChatReply` answers POST /chat/new; `log` records requests and getSession
 * calls in the order they happen.
 */
async function startNewChatOnConversation(newChatReply) {
    const log = [];
    const fetchImpl = async (url, init = {}) => {
        log.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
        if (url.endsWith('/api/v1/chat/new')) return newChatReply();
        if (url.includes('/source-thread/history')) {
            return json({ messages: [{ role: 'user', content: 'Earlier question' }] });
        }
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        throw new Error(`Unexpected request: ${url}`);
    };
    const harness = mount(fetchImpl, {
        layout: { showHeader: true, showNewChat: true },
        getSession: (forceNew) => {
            log.push({ getSession: forceNew });
            return Promise.resolve({ token: forceNew ? 'fresh-token' : 'token' });
        },
    });
    const { root } = harness;
    await waitFor(() => !!find(root, 'li', 'Earlier question'), 'earlier conversation');

    root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'New chat').click();
    await waitFor(() => !!root.querySelector('.wap-confirm'), 'new chat confirmation');
    find(root.querySelector('.wap-confirm'), 'button', 'New chat').click();
    return Object.assign(harness, { log });
}

test('new chat deletes the thread on WAP before re-minting the session', async () => {
    const { root, log } = await startNewChatOnConversation(() => new Response(null, { status: 204 }));
    await waitFor(() => log.some((entry) => entry.getSession === true), 'force_new session');
    await waitFor(() => !find(root, 'li', 'Earlier question'), 'conversation cleared');

    const newChatAt = log.findIndex((entry) => entry.url && entry.url.endsWith('/api/v1/chat/new'));
    const forceNewAt = log.findIndex((entry) => entry.getSession === true);
    assert.ok(newChatAt > -1, 'POST /chat/new is sent');
    assert.ok(newChatAt < forceNewAt, 'the thread is deleted before the new session is minted');
    assert.equal(log[newChatAt].method, 'POST');
    assert.equal(log[newChatAt].headers.Authorization, 'Bearer token');
    assert.deepEqual(log[newChatAt].body, { agent_role: 'wp-rocket:standard' });
});

test('a failed new chat keeps the conversation and says so', async () => {
    const { root, log } = await startNewChatOnConversation(() => json({ detail: 'boom' }, 500));
    await waitFor(() => !!find(root, 'li', 'Couldn’t start a new chat'), 'new chat error');

    assert.ok(find(root, 'li', 'Earlier question'), 'the earlier conversation stays on screen');
    assert.equal(log.filter((entry) => entry.getSession === true).length, 0, 'no fresh session is minted');
});

test('the composer cannot send while the thread is being deleted', async () => {
    let finishNewChat;
    const { root, log } = await startNewChatOnConversation(() => new Promise((resolve) => { finishNewChat = resolve; }));
    await waitFor(() => !!finishNewChat, 'POST /chat/new in flight');

    const textarea = root.querySelector('textarea');
    assert.equal(textarea.disabled, true, 'the composer is locked');
    textarea.value = 'Sent too early';
    root.querySelector('button.gv-button-primary').click();
    assert.equal(log.filter((entry) => entry.url && entry.url.endsWith('/api/v1/chat/stream')).length, 0, 'nothing is streamed');
    assert.equal(find(root, 'li', 'Sent too early'), undefined);

    finishNewChat(new Response(null, { status: 204 }));
    await waitFor(() => !find(root, 'li', 'Earlier question'), 'conversation cleared');
    await waitFor(() => !root.querySelector('textarea').disabled, 'composer unlocked');
});

test('a failed new chat unlocks the composer', async () => {
    const { root } = await startNewChatOnConversation(() => json({ detail: 'boom' }, 500));
    await waitFor(() => !!find(root, 'li', 'Couldn’t start a new chat'), 'new chat error');

    assert.equal(root.querySelector('textarea').disabled, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// Visual answers
//
// These mount the real widget and feed it the SSE the backend emits, so they
// pin the whole client contract: the event is rendered, the figure is drawn
// from data (never from markup the model wrote), free HTML is isolated, and a
// reload puts the figure back.
// ─────────────────────────────────────────────────────────────────────────────

const LINE_VISUAL = {
    kind: 'line_chart',
    title: 'Performance score over time',
    caption: 'Measured monthly with Lighthouse.',
    categories: ['Jun', 'Jul', 'Aug'],
    series: [{ name: 'Score', points: [71, 78, 86] }],
};

function visualFetch(events, history = []) {
    return async (url) => {
        if (url.includes('/history')) return json({ messages: history });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.endsWith('/chat/stream')) return sse(events);
        throw new Error(`Unexpected request: ${url}`);
    };
}

/** Ask a question and wait for the figure the streamed answer draws. */
async function streamVisual(events) {
    const { root } = mount(visualFetch(events));
    await waitFor(() => !!root.querySelector('button.gv-button-primary'), 'composer');
    root.querySelector('textarea').value = 'how has the score changed?';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => root.querySelectorAll('.wap-visual').length > 0, 'no visual rendered');
    return root;
}

/** Reload a thread whose history already holds a figure. */
async function replayVisual(visual, options) {
    const { root } = mount(visualFetch([], [{ role: 'visual', visual }]), options);
    await waitFor(() => root.querySelectorAll('.wap-visual').length > 0, 'no visual rendered');
    return root;
}

test('a visual event renders a titled card with its caption and a download action', async () => {
    const root = await streamVisual([
        { type: 'message_start' },
        { type: 'visual', visual: LINE_VISUAL },
        { type: 'text_delta', delta: 'The score rose 15 points.' },
        { type: 'message_end' },
    ]);

    const card = root.querySelectorAll('.wap-visual')[0];
    assert.ok(find(card, 'figcaption', 'Performance score over time'), 'title missing');
    assert.ok(find(card, 'p', 'Measured monthly with Lighthouse.'), 'caption missing');
    assert.ok(find(card, 'button', 'Download image'), 'download action missing');
    // The figure is one child of the assistant turn, not a turn of its own, so
    // the model's prose sits above and below it in the same bubble. Where the
    // prose lands is not asserted here: the fake DOM builds no nodes from
    // innerHTML, so the bubble stays empty. The streamed-reply tests check its
    // markup; VIS-M1 in docs/visual-capabilities.md checks the layout by hand.
    assert.ok(card.parentNode.classList.contains('gv-chat-message-body'));
});

test('a chart is drawn as SVG from the data, with one point per category', async () => {
    const root = await streamVisual([
        { type: 'message_start' },
        { type: 'visual', visual: LINE_VISUAL },
        { type: 'message_end' },
    ]);

    const card = root.querySelectorAll('.wap-visual')[0];
    const svg = card.querySelectorAll('svg')[0];
    assert.ok(svg, 'no svg drawn');
    // role="img" needs a name, or the chart is announced as an unlabelled
    // image and the marks — the whole answer — reach no screen reader.
    assert.equal(svg.getAttribute('role'), 'img');
    assert.equal(
        svg.getAttribute('aria-label'),
        'Performance score over time — Measured monthly with Lighthouse.'
    );
    // Three categories → three plotted dots, joined by one polyline.
    assert.equal(card.querySelectorAll('circle').length, 3);
    assert.equal(card.querySelectorAll('polyline').length, 1);
    // A data-shaped kind never routes through the HTML path.
    assert.equal(card.querySelectorAll('iframe').length, 0);
});

test('free-form HTML renders in a sandboxed frame that cannot reach the page', async () => {
    const root = await streamVisual([
        { type: 'message_start' },
        { type: 'visual', visual: { kind: 'html', title: 'Portfolio', html: '<div class="kpi">86</div>' } },
        { type: 'message_end' },
    ]);

    const frame = root.querySelectorAll('iframe')[0];
    assert.ok(frame, 'no frame rendered');
    // allow-scripts WITHOUT allow-same-origin: the frame gets an opaque origin,
    // so it cannot touch this document, wp-admin's cookies, or its nonces.
    // Granting both together would undo the sandbox entirely.
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');

    const srcdoc = frame.getAttribute('srcdoc');
    assert.ok(srcdoc.includes('<div class="kpi">86</div>'), 'model markup missing from the frame');
    // No network egress from inside the frame, whatever the markup asks for.
    assert.ok(srcdoc.includes("default-src 'none'"), 'CSP missing');
    assert.ok(srcdoc.includes("form-action 'none'"), 'form-action missing');
    // Scripts run only under the widget's own per-frame nonce, so markup that
    // slipped a <script> past the backend still could not execute.
    const nonce = /script-src 'nonce-([0-9a-f]+)'/.exec(srcdoc);
    assert.ok(nonce, 'no script nonce in the CSP');
    assert.ok(srcdoc.includes('<script nonce="' + nonce[1] + '">'), 'reporter not bound to the nonce');
    // The markup never lands in this document's DOM.
    assert.equal(root.querySelectorAll('.kpi').length, 0);
    // An .html download is offered alongside the image for this kind.
    assert.ok(find(root.querySelectorAll('.wap-visual')[0], 'button', 'Download HTML'), 'html download missing');
});

test('an unknown visual kind says a figure is missing instead of dropping it', async () => {
    const root = await streamVisual([
        { type: 'message_start' },
        { type: 'visual', visual: { kind: 'sankey_from_the_future', title: 'Flow' } },
        { type: 'message_end' },
    ]);

    const card = root.querySelectorAll('.wap-visual')[0];
    assert.ok(find(card, 'p', 'needs a newer version'), 'no forward-compatibility notice');
    assert.ok(find(card, 'figcaption', 'Flow'), 'title should still render');
});

// ── Inline media in replies (docs/visual-capabilities.md → Media) ───────────

const DOC_GIF = 'https://d33v4339jhl8k0.cloudfront.net/docs/assets/x/images/y/file-IaTEqTQ7KN.gif';

/** The HTML of one reloaded assistant reply carrying the backend's approval. */
async function replyHtml(content, media) {
    const { root } = mount(visualFetch([], [{ role: 'assistant', content, media }]));
    const body = () => root.querySelectorAll('.gv-chat-message-body').find((node) => node.innerHTML);
    await waitFor(() => !!body(), 'reply not rendered');
    return body().innerHTML;
}

test('an approved image in a reply renders inline, linking to the original, with no referrer', async () => {
    const html = await replyHtml(`Tick the box:\n\n![clicking one click exclusions boxes](${DOC_GIF})`, { images: [DOC_GIF] });

    assert.ok(html.includes(
        `<a class="wap-inline-media wap-media-image" href="${DOC_GIF}" target="_blank" rel="noopener noreferrer">`
        + `<img src="${DOC_GIF}" alt="clicking one click exclusions boxes" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
    ), html);
});

test('an image the backend did not approve is a plain link, without a stray "!"', async () => {
    const html = await replyHtml('![tracking pixel](https://evil.example/p.gif?d=secret)', { images: [DOC_GIF] });

    assert.ok(!html.includes('<img'), 'an unapproved image must not load');
    assert.ok(!html.includes('!<a'), 'no stray "!"');
    assert.ok(html.includes('>tracking pixel</a>'), html);
});

test('without any approval, a reply loads no media at all', async () => {
    const html = await replyHtml(`![a](${DOC_GIF}) and https://youtu.be/dQw4w9WgXcQ`, undefined);

    assert.ok(!html.includes('<img'), html);
    assert.ok(!html.includes('wap-media-video'), html);
});

test('alt text is never turned into markup inside the image attributes', async () => {
    const html = await replyHtml(`![the *Safe Mode* toggle](${DOC_GIF})`, { images: [DOC_GIF] });

    assert.ok(html.includes('alt="the *Safe Mode* toggle"'), html);
});

test('an approved YouTube link becomes a thumbnail card built from the id alone', async () => {
    const html = await replyHtml(
        'Watch: [Delay JS walkthrough](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s)',
        { videos: ['dQw4w9WgXcQ'] }
    );

    assert.ok(html.includes('href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"'), 'link rebuilt from the id, query dropped');
    assert.ok(html.includes('<img src="https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"'), html);
    assert.ok(html.includes('<span class="wap-media-label">Delay JS walkthrough</span>'), html);
    assert.ok(!html.includes('<iframe'), 'link-out only');
});

/** The opening tag of each video card in `html`. */
function videoCardTags(html) {
    return html.match(/<a class="wap-inline-media wap-media-video"[^>]*>/g) || [];
}

test('a link label never reaches a video card attribute (linked unapproved image)', async () => {
    // The image's own link must not leak into the card. "information" passes
    // as an approved id on purpose.
    const html = await replyHtml(
        '[![x](https://h/a=b/c)](https://www.youtube.com/watch?v=information)',
        { videos: ['information'] }
    );

    const tags = videoCardTags(html);
    assert.equal(tags.length, 1, html);
    assert.equal(tags[0], '<a class="wap-inline-media wap-media-video" href="https://www.youtube.com/watch?v=information" target="_blank" rel="noopener noreferrer">');
    assert.ok(!/\son\w+=/i.test(tags[0]), 'no event handler on the card');
    assert.ok(html.includes('<span class="wap-media-label">x</span>'), 'only the alt text is kept as the label');
});

test('a linked approved thumbnail becomes one clean card, with no stray placeholder', async () => {
    const html = await replyHtml(
        `[![](${DOC_GIF})](https://youtu.be/dQw4w9WgXcQ)`,
        { images: [DOC_GIF], videos: ['dQw4w9WgXcQ'] }
    );

    assert.equal(videoCardTags(html).length, 1, html);
    assert.ok(html.includes('<span class="wap-media-label">Watch on YouTube</span>'), html);
    assert.ok(!html.includes(DOC_GIF), 'the docs image is dropped in favour of the video thumbnail');
});

test('a bare approved YouTube URL becomes a card; an unapproved one stays a link', async () => {
    const html = await replyHtml(
        'Approved:\nhttps://youtu.be/dQw4w9WgXcQ\n\nNot approved: [other](https://youtu.be/aaaaaaaaaaa)',
        { videos: ['dQw4w9WgXcQ'] }
    );

    assert.equal(html.split('wap-media-video').length - 1, 1, html);
    assert.ok(html.includes('<a href="https://youtu.be/aaaaaaaaaaa" target="_blank" rel="noopener noreferrer">other</a>'), html);
});

// ── Strict links ────────────────────────────────────────────────────────────

const walk = (node, visit) => {
    if (typeof node === 'string') return;
    visit(node);
    node.children.forEach((child) => walk(child, visit));
};

/** Every <a> node of a parsed tree. */
function anchors(tree) {
    const found = [];
    walk(tree, (node) => { if (node.tag === 'a') found.push(node); });
    return found;
}

/** Every plain link carries exactly href, target and rel. */
function assertPlainLinks(tree) {
    anchors(tree)
        .filter((node) => !(node.attrs.class || '').split(' ').includes('wap-inline-media'))
        .forEach((node) => assert.deepEqual(Object.keys(node.attrs).sort(), ['href', 'rel', 'target'], JSON.stringify(node.attrs)));
}

const textOf = (node) => (typeof node === 'string' ? node : node.children.map(textOf).join(''));

test('parseRendererHtml accepts the renderer markup and decodes it', () => {
    const tree = parseRendererHtml('<p>a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;<br><img src="x" alt="y"><svg viewBox="0 0 1 1" aria-hidden="true"><path d="M0 0"/></svg></p><hr>');

    assert.equal(tree.children.length, 2);
    assert.equal(tree.children[0].children[0], 'a & b <c> "d" \'e\'');
    assert.equal(tree.children[0].children[2].attrs.alt, 'y');
    assert.equal(tree.children[0].children[3].attrs.viewBox, '0 0 1 1');
    assert.equal(parseRendererHtml('<svg/>').children[0].tag, 'svg');
});

test('parseRendererHtml throws on markup that can be read in more than one way', () => {
    const refused = [
        '<a href="a<b">x</a>',
        '<a href="a>b">x</a>',
        '<a href="a"b">x</a>',
        '<a href=x>y</a>',
        '<p>a & b</p>',
        '<p>a < b</p>',
        '<script>x</script>',
        '<style>x</style>',
        '<p><em>x</p></em>',
        '<p>x</DIV>',
        '<p>x',
        '<a href="x" href="y">z</a>',
        '<a HREF="x" href="y">z</a>',
        '<SCRIPT>x</SCRIPT>',
        '<TEXTAREA>x</TEXTAREA>',
        '<div/>x',
        '<span/>',
        '<svg><path d="M0 0"></svg>',
        '<p>\ue000</p>',
        '<p>\ue001</p>',
        '<p>\ue002</p>',
        '<p>\ue003</p>',
    ];
    refused.forEach((html) => assert.throws(() => parseRendererHtml(html), Error, html));
});

test('the fake DOM checks every innerHTML write with parseRendererHtml', () => {
    assert.throws(() => { new FakeNode('div').innerHTML = '<p>a & b</p>'; }, /ambiguous HTML/);
    assert.equal(refusedHtml.splice(0).length, 1);
});

test('a link whose URL has an ambiguous character shows its label as plain text', async () => {
    for (const url of ['https://e.test/?a[]=1', "https://e.test/it's", 'https://e.test/a"b', 'https://e.test/a<b', 'https://e.test/a>b']) {
        const html = await replyHtml(`[docs](${url})`, undefined);
        const tree = parseRendererHtml(html);

        assert.equal(anchors(tree).length, 0, html);
        assert.ok(textOf(tree).includes('docs'), html);
    }
});

test('an image URL with a bracket is plain text and a link spanning it stays clean', async () => {
    const html = await replyHtml('[x ![a](https://e.test/[) y](https://e.test/a=b/c)', undefined);
    const tree = parseRendererHtml(html);
    const links = anchors(tree);

    assert.equal(links.length, 1, html);
    assert.equal(links[0].attrs.href, 'https://e.test/a=b/c');
    assert.deepEqual(Object.keys(links[0].attrs).sort(), ['href', 'rel', 'target']);
    assert.ok(textOf(links[0]).includes('x a y'), html);
    assert.ok(!html.includes('<img') && !html.includes('e.test/['), html);
});

test('a video URL typed inside a link URL stays one plain link', async () => {
    const url = 'https://e.test/?u=https://youtu.be/dQw4w9WgXcQ';
    const html = await replyHtml(`[watch](${url})`, { videos: ['dQw4w9WgXcQ'] });
    const tree = parseRendererHtml(html);

    assert.ok(!html.includes('wap-media-video'), html);
    assert.equal(anchors(tree).length, 1, html);
    assert.equal(anchors(tree)[0].attrs.href, url);
    assertPlainLinks(tree);
});

test('a bare approved video URL at the end of a link label still becomes a card', async () => {
    const html = await replyHtml('[see https://youtu.be/dQw4w9WgXcQ](https://e.test/a)', { videos: ['dQw4w9WgXcQ'] });

    assert.equal(videoCardTags(html).length, 1, html);
    assert.ok(html.includes('href="https://e.test/a"'), html);
});

test('private-use characters in a reply are removed, in and outside URLs', async () => {
    const html = await replyHtml('[a](https://e.test/\ue000x\ue003y) and \ue001 text \ue002', undefined);
    const tree = parseRendererHtml(html);

    assert.equal(anchors(tree)[0].attrs.href, 'https://e.test/xy');
    assertPlainLinks(tree);
});

test('a typed media placeholder in a URL does not pull in an approved card', async () => {
    const html = await replyHtml(
        `![a](${DOC_GIF}) [b](https://e.test/p\ue0020\ue003q)`,
        { images: [DOC_GIF] }
    );
    const tree = parseRendererHtml(html);
    const links = anchors(tree).filter((node) => !node.attrs.class);

    assert.equal(links.length, 1, html);
    assert.equal(links[0].attrs.href, 'https://e.test/p0q');
    assert.ok(!links[0].attrs.href.includes('<'), 'no markup inside the attribute');
    assertPlainLinks(tree);
});

test('a typed code placeholder in a URL does not pull in an earlier code span', async () => {
    const html = await replyHtml('`say "hi"` and [b](https://e.test/p\ue0000\ue001q)', undefined);
    const tree = parseRendererHtml(html);

    assert.equal(anchors(tree)[0].attrs.href, 'https://e.test/p0q');
    assertPlainLinks(tree);
});

test('emphasis characters in a URL stay in the URL; a label keeps its emphasis', async () => {
    const url = 'https://e.test/_a_/b*c*/**d**';
    const html = await replyHtml(`[*em* and \`code\`](${url})`, undefined);
    const tree = parseRendererHtml(html);
    const [link] = anchors(tree);

    assert.equal(link.attrs.href, url);
    assert.ok(link.children.some((child) => child.tag === 'em'), html);
    assert.ok(link.children.some((child) => child.tag === 'code'), html);
    assertPlainLinks(tree);
});

test('a code span in a URL leaves the label as plain text', async () => {
    const html = await replyHtml('[docs](https://e.test/`x`) and [more](https://e.test/a`b)', undefined);
    const tree = parseRendererHtml(html);

    assert.equal(anchors(tree).length, 0, html);
    assert.ok(textOf(tree).includes('docs') && textOf(tree).includes('more'), html);
});

test('an ampersand in a link query string reaches the DOM once-escaped', async () => {
    const html = await replyHtml('[a](https://x.test/s?a=1&b=2) [b](https://x.test/s?a=1&amp;b=2)', undefined);
    const hrefs = anchors(parseRendererHtml(html)).map((node) => node.attrs.href);

    assert.ok(html.includes('href="https://x.test/s?a=1&amp;b=2"'), html);
    assert.ok(!html.includes('&amp;amp;amp;'), html);
    assert.deepEqual(hrefs, ['https://x.test/s?a=1&b=2', 'https://x.test/s?a=1&amp;b=2']);
});

test('only http, https and mailto URLs become links', async () => {
    for (const url of ['javascript:void(0)', 'JaVaScRiPt:void(0)', '&#106;avascript:void(0)', 'data:text/plain,hi', 'vbscript:x', '/relative', '#frag', '//host.test/a']) {
        const html = await replyHtml(`[label](${url})`, undefined);
        const tree = parseRendererHtml(html);

        assert.equal(anchors(tree).length, 0, html);
        assert.ok(!html.includes('href="#"'), html);
        assert.ok(textOf(tree).includes('label'), html);
    }
    for (const url of ['mailto:a@b.test', 'HTTPS://X.TEST/']) {
        const html = await replyHtml(`[label](${url})`, undefined);

        assert.equal(anchors(parseRendererHtml(html))[0].attrs.href, url);
    }
});

test('approved cards and a linked thumbnail parse cleanly and keep their attributes', async () => {
    const html = await replyHtml(
        `![a](${DOC_GIF}) [v](https://youtu.be/dQw4w9WgXcQ) [![](${DOC_GIF})](https://youtu.be/dQw4w9WgXcQ)`,
        { images: [DOC_GIF], videos: ['dQw4w9WgXcQ'] }
    );
    const tree = parseRendererHtml(html);
    const cards = anchors(tree).filter((node) => node.attrs.class);
    const imgSrc = (card) => { let src; walk(card, (node) => { if (node.tag === 'img') src = node.attrs.src; }); return src; };

    assert.equal(cards.length, 3, html);
    assert.deepEqual(cards.map((node) => node.attrs.href), [DOC_GIF, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ']);
    assert.equal(imgSrc(cards[0]), DOC_GIF);
    assert.equal(imgSrc(cards[1]), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    assert.equal(imgSrc(cards[2]), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    cards.forEach((node) => assert.equal(node.attrs.rel, 'noopener noreferrer'));
    assertPlainLinks(tree);
});

test('a link URL with an equals sign cannot add attributes', async () => {
    const html = await replyHtml('[x](https://e.test/a=b/c) ![y](https://e.test/d=e/f)', undefined);
    const tree = parseRendererHtml(html);

    assert.equal(anchors(tree).length, 2, html);
    assertPlainLinks(tree);
});

test('an approval that is not https or not a YouTube id is ignored', async () => {
    const html = await replyHtml(
        '![a](http://example.com/a.png) [v](https://youtu.be/dQw4w9WgXcQ)',
        { images: ['http://example.com/a.png'], videos: ['../evil?x=1'] }
    );

    assert.ok(!html.includes('<img'), html);
});

// A streamed reply is drawn by reconcileMarkdown, which writes each render into
// a scratch element and moves its nodes into the bubble. The fake DOM builds no
// nodes, so these tests read the streamed markup from htmlWrites.

const STREAMED_REPLY = [
    '## Cache settings',
    '',
    'Turn on **page caching** first, then read [the guide](https://docs.wp-rocket.me/article/1?a=1&b=2).',
    '',
    '1. Open *Settings*',
    '2. Run `wp cache flush`',
    '',
    '| Option | Value |',
    '| --- | --- |',
    '| Mobile cache | On |',
].join('\n');

/** Stream `markdown` in small deltas, then return every markup the reply was written with. */
async function streamReply(markdown) {
    const deltas = markdown.match(/[\s\S]{1,12}/g).map((delta) => ({ type: 'text_delta', delta }));
    const { root } = mount(visualFetch([{ type: 'message_start' }, ...deltas, { type: 'message_end' }]));
    await waitFor(() => !!root.querySelector('button.gv-button-primary'), 'composer');
    root.querySelector('textarea').value = 'how do I set up caching?';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => root.querySelectorAll('.wap-chat-message-text').length > 0, 'reply not streamed');
    return htmlWrites;
}

test('a streamed reply ends with the markup the same reply gets on reload', async () => {
    const reloaded = await replyHtml(STREAMED_REPLY, undefined);
    htmlWrites.length = 0;

    const writes = await streamReply(STREAMED_REPLY);

    await waitFor(() => writes.some((write) => write.html === reloaded), 'the streamed reply never matched its reload');
});

test('links in a streamed reply are plain links with the URL as written', async () => {
    const writes = await streamReply(STREAMED_REPLY);
    await waitFor(() => writes.some((write) => anchors(write.tree).length > 0), 'no link streamed');

    const tree = writes.at(-1).tree;
    assertPlainLinks(tree);
    assert.deepEqual(anchors(tree).map((node) => node.attrs.href), ['https://docs.wp-rocket.me/article/1?a=1&b=2']);
});

test('links in an ask_user question are plain links with the URL as written', async () => {
    const html = await renderedMarkdown('Should I purge [the cache](https://docs.wp-rocket.me/article/1?a=1&b=2) now?');
    const tree = parseRendererHtml(html);

    assertPlainLinks(tree);
    assert.deepEqual(anchors(tree).map((node) => node.attrs.href), ['https://docs.wp-rocket.me/article/1?a=1&b=2']);
});

test('a media event after a streamed reply is applied without breaking the turn', async () => {
    // The approval re-renders the streamed reply, now with the image inline.
    const { root } = mount(visualFetch([
        { type: 'message_start' },
        { type: 'text_delta', delta: `![a](${DOC_GIF})` },
        { type: 'media', media: { images: [DOC_GIF] } },
        { type: 'message_end' },
    ]));
    await waitFor(() => !!root.querySelector('button.gv-button-primary'), 'composer');
    root.querySelector('textarea').value = 'how do I use one-click exclusions?';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => root.querySelectorAll('.wap-chat-message-text').length > 0, 'reply not streamed');
    await waitFor(() => htmlWrites.some((write) => write.html.includes(`<img src="${DOC_GIF}"`)), 'approved image not drawn');
    assert.equal(root.querySelectorAll('.gv-notice-error').length, 0);
});

test('a visual in the loaded history is redrawn on reload', async () => {
    // What the user downloaded yesterday has to still be there today.
    const { root } = mount(visualFetch([], [
        { role: 'user', content: 'how has the score changed?' },
        { role: 'assistant', content: 'The score rose 15 points.' },
        { role: 'visual', visual: LINE_VISUAL },
    ]));
    await waitFor(() => root.querySelectorAll('.wap-visual').length > 0, 'history visual not redrawn');
    const card = root.querySelectorAll('.wap-visual')[0];
    assert.ok(find(card, 'figcaption', 'Performance score over time'));
    assert.equal(card.querySelectorAll('circle').length, 3);
});

test('a bar chart draws one bar per series per category', async () => {
    const root = await replayVisual({
        kind: 'bar_chart',
        title: 'Scores across the portfolio',
        categories: ['example.com', 'shop.example'],
        series: [
            { name: 'Jul', points: [71, 64] },
            { name: 'Aug', points: [86, 70] },
        ],
    });
    const card = root.querySelectorAll('.wap-visual')[0];
    // 2 categories × 2 series = 4 bars, plus the chart's backdrop rect and the
    // legend swatch per series.
    assert.equal(card.querySelectorAll('rect').length, 4 + 1 + 2);
});

test('a null point breaks the line instead of plotting a zero', async () => {
    const root = await replayVisual({
        kind: 'line_chart',
        title: 'Score with a gap',
        categories: ['Jun', 'Jul', 'Aug'],
        series: [{ name: 'Score', points: [71, null, 86] }],
    });
    const card = root.querySelectorAll('.wap-visual')[0];
    // Two measured points, so two dots — and no polyline, because a single
    // point either side of the gap has nothing to join to.
    assert.equal(card.querySelectorAll('circle').length, 2);
    assert.equal(card.querySelectorAll('polyline').length, 0);
});

test('a stat row draws a tile per stat', async () => {
    const root = await replayVisual({
        kind: 'stat_row',
        title: 'Portfolio at a glance',
        stats: [
            { label: 'Sites', value: '12' },
            { label: 'Average score', value: '81', delta: '+4', state: 'good' },
            { label: 'Needs attention', value: '3', delta: '+1', state: 'bad' },
        ],
    });
    const card = root.querySelectorAll('.wap-visual')[0];
    // Three tiles plus the backdrop rect.
    assert.equal(card.querySelectorAll('rect').length, 4);
    assert.ok(find(card, 'text', 'Average score'), 'label missing');
    assert.ok(find(card, 'text', '81'), 'value missing');
});

test('a requested series colour replaces the palette on the line, its dots and the legend', async () => {
    const root = await replayVisual({
        kind: 'line_chart',
        title: 'Coloured',
        categories: ['Jun', 'Jul'],
        series: [
            { name: 'Asked for', points: [1, 2], color: '#F97316' },
            { name: 'Default', points: [2, 3] },
        ],
    });
    const card = root.querySelectorAll('.wap-visual')[0];
    const lines = card.querySelectorAll('polyline');
    assert.equal(lines[0].getAttribute('stroke'), '#F97316');
    assert.equal(card.querySelectorAll('circle')[0].getAttribute('fill'), '#F97316');
    // The series without a colour keeps its palette slot (chart-200).
    assert.equal(lines[1].getAttribute('stroke'), '#fec600');
    const swatches = card.querySelectorAll('rect').filter((r) => r.getAttribute('width') === '9');
    assert.deepEqual(swatches.map((r) => r.getAttribute('fill')), ['#F97316', '#fec600']);
});

test('a requested series colour fills the bars, and an invalid one falls back to the palette', async () => {
    const coloured = await replayVisual({
        kind: 'bar_chart', title: 'Bars', categories: ['A', 'B'],
        series: [{ name: 'Spend', points: [51, 20], color: '#F97316' }],
    });
    const bars = coloured.querySelectorAll('rect').filter((r) => r.getAttribute('rx') === '2');
    assert.deepEqual(bars.map((r) => r.getAttribute('fill')), ['#F97316', '#F97316']);

    const invalid = await replayVisual({
        kind: 'line_chart', title: 'Bad colour', categories: ['A', 'B'],
        series: [{ name: 'S', points: [1, 2], color: 'url(#x)' }],
    });
    assert.equal(invalid.querySelectorAll('polyline')[0].getAttribute('stroke'), '#0066aa');
});

test('a bubble holding a figure is marked full width, live and after a reload', async () => {
    const live = await streamVisual([
        { type: 'message_start' },
        { type: 'visual', visual: LINE_VISUAL },
        { type: 'message_end' },
    ]);
    assert.ok(live.querySelectorAll('.wap-visual')[0].parentNode.classList.contains('wap-visual-host'));

    const { root } = mount(visualFetch([], [
        { role: 'assistant', content: 'Here you go.' },
        { role: 'visual', visual: LINE_VISUAL },
    ]));
    await waitFor(() => root.querySelectorAll('.wap-visual').length > 0, 'no visual rendered');
    const bodies = root.querySelectorAll('.gv-chat-message-body');
    const hosts = bodies.filter((b) => b.classList.contains('wap-visual-host'));
    // Only the figure's bubble: a text bubble keeps hugging its text.
    assert.equal(hosts.length, 1);
    assert.ok(hosts[0].querySelectorAll('.wap-visual').length === 1);
});

test('on a nonce-CSP host the frame reporter carries the host nonce, routed by its own id', async () => {
    const root = await replayVisual(
        { kind: 'html', title: 'Dashboard', html: '<div>86</div>' },
        { hostNonce: 'pPnOnce123' }
    );
    const srcdoc = root.querySelectorAll('iframe')[0].getAttribute('srcdoc');
    // A srcdoc frame inherits the host's CSP, which only runs scripts with its
    // nonce — so the frame's own policy and the reporter must both use it.
    assert.ok(srcdoc.includes("script-src 'nonce-pPnOnce123'"), 'frame CSP not on the host nonce');
    assert.ok(srcdoc.includes('<script nonce="pPnOnce123">'), 'reporter not on the host nonce');
    // Height messages are still matched by a per-frame random id, not the
    // shared host nonce, so two frames on one page cannot resize each other.
    const id = /wapVisualNonce:"([^"]+)"/.exec(srcdoc)[1];
    assert.match(id, /^[0-9a-f]{32}$/);
});

// ─────────────────────────────────────────────────────────────────────────────
// Documents (render_document) — an invoice or report the assistant generated.
// The preview is backend-rendered HTML in the same sealed frame as a free-HTML
// visual; the PDF is fetched from the path the backend stamped (pdfPath) with
// the bearer token — never built client-side, never a token in a URL.
// See docs/document-generation.md, DOC-A11.
// ─────────────────────────────────────────────────────────────────────────────

const INVOICE_DOCUMENT = {
    id: 'toolu_invoice_1',
    title: 'Invoice INV-2026-014',
    summary: 'Total EUR 267.40',
    filename: 'invoice-inv-2026-014.pdf',
    pdfPath: '/api/v1/chat/user-1%3Apartners-one%3Astandard/documents/toolu_invoice_1/pdf',
    html: '<style>.wd{color:#1f2937}</style><div class="wd"><h1>Invoice INV-2026-014</h1></div>',
};

/**
 * A fetch double for the document tests: history/stream as for visuals, plus
 * the PDF route. Every request is recorded so a test can assert how the PDF
 * was asked for.
 */
function documentFetch({ events = [], history = [], pdf = () => new Response('%PDF-1.7', { status: 200 }) } = {}) {
    const requests = [];
    const impl = async (url, init = {}) => {
        requests.push({ url, init });
        if (url.includes('/pdf')) return pdf(url, init);
        return visualFetch(events, history)(url);
    };
    return { impl, requests };
}

/** URL.createObjectURL stand-in that records what the widget saved. */
function blobRecorder() {
    const saved = [];
    return {
        saved,
        URL: {
            createObjectURL(blob) { saved.push(blob); return 'blob:test/' + saved.length; },
            revokeObjectURL() {},
        },
    };
}

async function streamDocument(events, options = {}) {
    const fetcher = documentFetch({ events });
    const recorder = blobRecorder();
    const { root, document } = mount(fetcher.impl, Object.assign({ context: { URL: recorder.URL } }, options));
    await waitFor(() => !!root.querySelector('button.gv-button-primary'), 'composer');
    root.querySelector('textarea').value = 'make an invoice for Acme';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => root.querySelectorAll('.wap-document').length > 0, 'no document rendered');
    return { root, document, requests: fetcher.requests, saved: recorder.saved };
}

test('a document event renders a card with its summary, a sealed preview and Download PDF', async () => {
    const { root } = await streamDocument([
        { type: 'message_start' },
        { type: 'document', document: INVOICE_DOCUMENT },
        { type: 'message_end' },
    ]);

    const card = root.querySelectorAll('.wap-document')[0];
    assert.ok(find(card, 'figcaption', 'Invoice'), 'title missing');
    assert.ok(find(card, 'p', 'Total EUR 267.40'), 'summary missing');
    assert.ok(find(card, 'button', 'Download PDF'), 'download action missing');

    // Same containment as a free-HTML visual: opaque origin, no network.
    const frame = card.querySelectorAll('iframe')[0];
    assert.ok(frame, 'no preview frame');
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
    const srcdoc = frame.getAttribute('srcdoc');
    assert.ok(srcdoc.includes('<h1>Invoice INV-2026-014</h1>'), 'document html missing from the frame');
    assert.ok(srcdoc.includes("default-src 'none'"), 'CSP missing');
    // The document's markup never lands in this page's DOM.
    assert.equal(root.querySelectorAll('.wd').length, 0);
});

test('Download PDF fetches the stamped path with the bearer token and saves the blob', async () => {
    const { root, document, requests, saved } = await streamDocument([
        { type: 'message_start' },
        { type: 'document', document: INVOICE_DOCUMENT },
        { type: 'message_end' },
    ]);

    find(root.querySelectorAll('.wap-document')[0], 'button', 'Download PDF').click();
    await waitFor(() => saved.length === 1, 'pdf was not saved');

    const pdfRequest = requests.find((request) => request.url.includes('/pdf'));
    assert.equal(
        pdfRequest.url,
        'https://wap.test/api/v1/chat/user-1%3Apartners-one%3Astandard/documents/toolu_invoice_1/pdf'
    );
    // Bearer header, exactly like /history — the token never goes into a URL.
    assert.equal(pdfRequest.init.headers.Authorization, 'Bearer token');
    assert.ok(!pdfRequest.url.includes('token'));
    const link = document.body.querySelectorAll('a').find((node) => node.download);
    assert.equal(link.download, 'invoice-inv-2026-014.pdf');
});

test('a failed PDF download says so and leaves the button usable', async () => {
    const fetcher = documentFetch({
        events: [
            { type: 'message_start' },
            { type: 'document', document: INVOICE_DOCUMENT },
            { type: 'message_end' },
        ],
        pdf: () => new Response('{"detail":"gone"}', { status: 404 }),
    });
    const recorder = blobRecorder();
    const { root } = mount(fetcher.impl, { context: { URL: recorder.URL } });
    await waitFor(() => !!root.querySelector('button.gv-button-primary'), 'composer');
    root.querySelector('textarea').value = 'make an invoice';
    root.querySelector('button.gv-button-primary').click();
    await waitFor(() => root.querySelectorAll('.wap-document').length > 0, 'no document rendered');

    const card = root.querySelectorAll('.wap-document')[0];
    const button = find(card, 'button', 'Download PDF');
    const error = card.querySelectorAll('.wap-document-error')[0];
    assert.equal(error.hidden, true, 'error shown before any attempt');
    button.click();
    await waitFor(() => error.hidden === false, 'failure not reported');
    await waitFor(() => button.disabled === false, 'button left disabled');
    assert.equal(recorder.saved.length, 0);
});

test('a document in the loaded history is redrawn and downloads from the path it carries', async () => {
    // A host whose getSession returns only a token has no conversationId; the
    // card does not need one — the server already stamped the real thread.
    const fetcher = documentFetch({ history: [{ role: 'document', document: INVOICE_DOCUMENT }] });
    const recorder = blobRecorder();
    const { root } = mount(fetcher.impl, { init: { conversationId: '' }, context: { URL: recorder.URL } });
    await waitFor(() => root.querySelectorAll('.wap-document').length > 0, 'history document not redrawn');

    find(root.querySelectorAll('.wap-document')[0], 'button', 'Download PDF').click();
    await waitFor(() => recorder.saved.length === 1, 'pdf was not saved');
    const pdfRequest = fetcher.requests.find((request) => request.url.includes('/pdf'));
    assert.equal(pdfRequest.url, 'https://wap.test' + INVOICE_DOCUMENT.pdfPath);
});

test('a document without a usable download path previews but offers no download', async () => {
    const history = [
        { role: 'document', document: { ...INVOICE_DOCUMENT, pdfPath: undefined } },
        { role: 'document', document: { ...INVOICE_DOCUMENT, pdfPath: '//evil.test/x.pdf' } },
    ];
    const { root } = mount(documentFetch({ history }).impl);
    await waitFor(() => root.querySelectorAll('.wap-document').length === 2, 'documents not drawn');
    for (const card of root.querySelectorAll('.wap-document')) {
        assert.ok(card.querySelectorAll('iframe')[0], 'preview missing');
        assert.equal(find(card, 'button', 'Download PDF'), undefined);
    }
});

// ── Column lazy start (column.startOnOpen) ───────────────────────────────────

// Counts every network touch so a test can prove a collapsed lazy column is silent.
function lazyColumnHarness(extra = {}) {
    const state = { requests: [], getSessionCalls: 0, consentCalls: 0 };
    const fetchImpl = async (url) => {
        state.requests.push(String(url));
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/agents/welcome')) return json({});
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        throw new Error(`Unexpected request: ${url}`);
    };
    const options = {
        getSession: () => {
            state.getSessionCalls++;
            return state.getSessionDeferred
                ? state.getSessionDeferred.promise
                : Promise.resolve({ token: 'token' });
        },
        ...extra,
    };
    return { state, fetchImpl, options };
}

const lazySettle = () => new Promise((resolve) => setTimeout(resolve, 15));

test('startOnOpen: a collapsed column makes no session, consent or network request; unset still boots', async () => {
    const lazy = lazyColumnHarness({
        column: { startOnOpen: true },
        consent: { get: () => { lazy.state.consentCalls++; return Promise.resolve(true); }, set: () => Promise.resolve() },
    });
    const { column } = mount(lazy.fetchImpl, lazy.options);
    await lazySettle();

    assert.equal(column.isCollapsed(), true);
    assert.equal(lazy.state.getSessionCalls, 0, 'no getSession while collapsed');
    assert.equal(lazy.state.consentCalls, 0, 'no consent check while collapsed');
    assert.deepEqual(lazy.state.requests, [], 'no fetch while collapsed');

    const plain = lazyColumnHarness({ column: {} });
    mount(plain.fetchImpl, plain.options);
    await waitFor(() => plain.state.getSessionCalls === 1, 'a column without startOnOpen boots on mount');
});

test('startOnOpen: expand() starts the session once; repeats and a collapse/expand cycle add no call', async () => {
    const lazy = lazyColumnHarness({ column: { startOnOpen: true } });
    const { column } = mount(lazy.fetchImpl, lazy.options);
    await lazySettle();

    column.expand();
    await waitFor(() => lazy.state.requests.some((r) => r.includes('/history')), 'history loaded after the first open');
    column.expand();
    column.collapse();
    column.expand();
    await lazySettle();

    assert.equal(lazy.state.getSessionCalls, 1, 'one getSession for the whole open/close history');
});

test('startOnOpen: two quick expands while getSession is pending make one call', async () => {
    const lazy = lazyColumnHarness({ column: { startOnOpen: true } });
    let release;
    lazy.state.getSessionDeferred = { promise: new Promise((resolve) => { release = resolve; }) };
    const { column } = mount(lazy.fetchImpl, lazy.options);
    await lazySettle();

    column.expand();
    column.expand();
    column.collapse();
    column.expand();
    await lazySettle();
    assert.equal(lazy.state.getSessionCalls, 1, 'pending session is not started again');

    release({ token: 'token' });
    await lazySettle();
    assert.equal(lazy.state.getSessionCalls, 1);
});

test('startOnOpen: a breakpoint flip re-applies the current state and never boots a collapsed column', async () => {
    const lazy = lazyColumnHarness({ column: { startOnOpen: true } });
    const listeners = [];
    const query = { matches: false, addEventListener: (type, fn) => listeners.push(fn), removeEventListener() {} };
    const flip = (matches) => { query.matches = matches; listeners.forEach((fn) => fn()); };
    const { column, document } = mount(lazy.fetchImpl, { ...lazy.options, matchMedia: (q) => (q.includes('max-width') ? query : { matches: false }) });
    await lazySettle();
    assert.equal(listeners.length, 1, 'the breakpoint listener is bound');

    flip(true);
    flip(false);
    await lazySettle();
    assert.equal(column.isCollapsed(), true, 'the flip keeps the collapsed state');
    assert.equal(lazy.state.getSessionCalls, 0, 'no boot from a breakpoint flip while collapsed');

    column.expand();
    await lazySettle();
    assert.equal(lazy.state.getSessionCalls, 1, 'the first open boots');
    const panel = document.body.querySelector('.wap-chat-column__panel');
    flip(true);
    assert.equal(panel.getAttribute('role'), 'dialog', 'narrow re-applies the expanded state as an overlay dialog');
    flip(false);
    assert.equal(panel.getAttribute('role'), 'complementary', 'wide re-applies it as a pushing panel');
    await lazySettle();
    assert.equal(column.isCollapsed(), false, 'the flip keeps the expanded state');
    assert.equal(lazy.state.getSessionCalls, 1, 'a flip after the boot adds no call');
});

test('startOnOpen: a column seeded open boots exactly once at mount', async () => {
    const seeded = lazyColumnHarness({ column: { startOnOpen: true, defaultState: 'expanded' } });
    mount(seeded.fetchImpl, seeded.options);
    await lazySettle();
    assert.equal(seeded.state.getSessionCalls, 1, 'defaultState expanded boots once');

    const sync = lazyColumnHarness({
        column: { startOnOpen: true },
        init: { columnState: { get: () => 'expanded', set: () => {} } },
    });
    mount(sync.fetchImpl, sync.options);
    await lazySettle();
    assert.equal(sync.state.getSessionCalls, 1, 'a synchronous columnState.get() of expanded boots once');
});

test('startOnOpen: an async columnState.get() resolving expanded boots after the restore', async () => {
    const lazy = lazyColumnHarness({
        column: { startOnOpen: true },
        init: { columnState: { get: () => Promise.resolve('expanded'), set: () => {} } },
    });
    const { column } = mount(lazy.fetchImpl, lazy.options);

    await waitFor(() => !column.isCollapsed(), 'restore opens the column');
    await waitFor(() => lazy.state.getSessionCalls === 1, 'session boots after the restore');
    await lazySettle();
    assert.equal(lazy.state.getSessionCalls, 1);
});

test('startOnOpen: a re-init to a collapsed mount does not inherit the started session', async () => {
    const lazy = lazyColumnHarness({ column: { startOnOpen: true } });
    const { column, window, document } = mount(lazy.fetchImpl, lazy.options);
    column.expand();
    await waitFor(() => lazy.state.getSessionCalls === 1, 'first mount started');

    const second = window.WapChat.mount(document.body, {
        loadGravity: false,
        wapBrowserUrl: 'https://wap.test',
        getSession: lazy.options.getSession,
        column: { startOnOpen: true, id: 'second' },
    });
    await lazySettle();
    assert.equal(lazy.state.getSessionCalls, 1, 'the collapsed second mount stays idle');

    second.expand();
    await waitFor(() => lazy.state.getSessionCalls === 2, 'the second mount starts on its own first open');
});

test('startOnOpen: readOnly never boots, even after expand()', async () => {
    const lazy = lazyColumnHarness({
        column: { startOnOpen: true },
        init: { readOnly: true, transcript: [{ role: 'user', content: 'hi' }] },
    });
    const { column } = mount(lazy.fetchImpl, lazy.options);
    column.expand();
    await lazySettle();

    assert.equal(lazy.state.getSessionCalls, 0);
    assert.deepEqual(lazy.state.requests, []);
});

test('startOnOpen: a readOnly re-init after a lazy mount is not left armed', async () => {
    const lazy = lazyColumnHarness({ column: { startOnOpen: true } });
    const { window, document } = mount(lazy.fetchImpl, lazy.options);
    await lazySettle();

    const replay = window.WapChat.mount(document.body, {
        loadGravity: false,
        wapBrowserUrl: 'https://wap.test',
        getSession: lazy.options.getSession,
        readOnly: true,
        transcript: [{ role: 'user', content: 'hi' }],
        column: { startOnOpen: true, id: 'replay' },
    });
    replay.expand();
    await lazySettle();

    assert.equal(lazy.state.getSessionCalls, 0, 'the readOnly mount never boots, whatever the previous mount armed');
});

test('startOnOpen: only boolean true is lazy; a truthy string or number still boots eagerly', async () => {
    for (const value of ['true', 1]) {
        const eager = lazyColumnHarness({ column: { startOnOpen: value } });
        mount(eager.fetchImpl, eager.options);
        await lazySettle();
        assert.equal(eager.state.getSessionCalls, 1, `startOnOpen: ${JSON.stringify(value)} boots at mount`);
    }
});

test('startOnOpen: consent refused, then expand() shows the consent modal with no getSession', async () => {
    const lazy = lazyColumnHarness({
        column: { startOnOpen: true },
        consent: { get: () => Promise.resolve(false), set: () => Promise.resolve(true) },
    });
    const { column, root } = mount(lazy.fetchImpl, lazy.options);
    await lazySettle();
    assert.equal(root.querySelector('.wap-consent-modal'), null, 'no modal while collapsed');

    column.expand();
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'consent modal shown on open');
    assert.equal(lazy.state.getSessionCalls, 0, 'getSession waits for consent');
});

// ── ask() and refreshSession() ───────────────────────────────────────────────

function deferred() {
    const gate = {};
    gate.promise = new Promise((resolve, reject) => Object.assign(gate, { resolve, reject }));
    return gate;
}

const ANSWER = [{ type: 'message_start' }, { type: 'text_delta', delta: 'An answer' }, { type: 'message_end' }];
const pause = () => new Promise((resolve) => setTimeout(resolve, 15));

/**
 * A mounted column whose session and WAP replies the test controls.
 *
 * `reply(url, call)` answers a request, or returns undefined for the default;
 * a promise holds it. `session(n, forceNew)` answers the nth getSession call.
 * A held stream rejects when the widget aborts it, as fetch() does.
 */
function askHarness({ reply = () => undefined, session = (n) => ({ token: 'token-' + n }), ...options } = {}) {
    const calls = [];
    const sessions = [];
    const fetchImpl = async (url, init = {}) => {
        const call = {
            url: String(url),
            body: init.body ? JSON.parse(init.body) : null,
            token: (init.headers || {}).Authorization,
            aborted: false,
        };
        calls.push(call);
        const aborted = new Promise((resolve, reject) => {
            if (init.signal) init.signal.addEventListener('abort', () => {
                call.aborted = true;
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
        });
        const answer = await Promise.race([reply(call.url, call), aborted]);
        if (answer) return answer;
        if (url.includes('/chat/stream') || url.includes('/chat/resume')) return sse(ANSWER);
        if (url.includes('/history')) return json({ messages: [] });
        if (url.includes('/api/v1/chat/agents')) return json({ agents, current: 'wp-rocket:standard' });
        if (url.includes('/api/v1/chat/quota')) return json({ enabled: false });
        return json({});
    };
    const harness = mount(fetchImpl, {
        column: {},
        getSession: async (forceNew) => {
            sessions.push(forceNew);
            return session(sessions.length, forceNew);
        },
        ...options,
    });
    const { root } = harness;
    return Object.assign(harness, {
        calls,
        sessions,
        chat: harness.column,
        composer: root.querySelector('textarea'),
        sendButton: root.querySelector('button.gv-button-primary'),
        to: (path) => calls.filter((call) => call.url.includes(path)),
        sent: () => calls.filter((call) => call.url.includes('/chat/stream')).map((call) => call.body.message),
        /** What the person sees, one line per row. */
        rows: () => root.querySelector('.gv-chat-list').children.map((node) => node.textContent),
    });
}

/** The same, once the first load is over. */
async function readyHarness(options) {
    const harness = askHarness(options);
    await waitFor(() => harness.sessions.length > 0, 'session');
    await pause();
    assert.equal(harness.root.querySelector('.wap-loading'), null, 'the first load is over');
    return harness;
}

/** Type in the composer as a person does. */
function type(composer, text) {
    composer.value = text;
    composer.dispatchEvent({ type: 'input' });
}

/** Holds the first stream until `gate` is resolved. */
function heldStream(gate, others = () => undefined) {
    let streams = 0;
    return (url, call) => (url.includes('/chat/stream') && ++streams === 1 ? gate.promise : others(url, call));
}

const refusedConsent = (get = () => Promise.resolve(false)) => ({ get, set: () => Promise.resolve(true) });
/** Open the settings, click "Delete my data" and confirm. */
function openDeleteMyData(root) {
    root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'Chat settings').click();
    root.querySelector('.wap-settings__delete').click();
    find(root.querySelector('.wap-confirm'), 'button', 'Delete my data').click();
}

const historyWith = (...contents) => json({ messages: contents.map((content) => ({ role: 'user', content })) });

test('ask: a lazy column never opened opens, loads and sends once, below the history', async () => {
    const { chat, sessions, to, sent, rows, composer, document } = askHarness({
        column: { startOnOpen: true },
        reply: (url) => (url.includes('/history') ? historyWith('Earlier question') : undefined),
    });
    chat.ask('  Which sites are slow?  ');
    assert.equal(chat.isCollapsed(), false);
    assert.equal(composer.value, 'Which sites are slow?', 'the waiting question is visible');
    await waitFor(() => sent().length === 1, 'the question is sent');
    await pause();

    assert.deepEqual(sent(), ['Which sites are slow?']);
    assert.equal(sessions.length, 1);
    assert.equal(to('/history').length, 1);
    const shown = rows();
    assert.ok(shown.findIndex((row) => row.includes('Earlier')) < shown.findIndex((row) => row.includes('Which sites')));
    assert.equal(composer.value, '');
    assert.equal(document.activeElement, null, 'the focus does not move');
});

test('ask: two questions while loading leave as one message, a line each', async () => {
    const { chat, sent } = askHarness();
    chat.ask('First');
    chat.ask('Second');
    await waitFor(() => sent().length > 0, 'sent');
    await pause();
    assert.deepEqual(sent(), ['First\nSecond']);
});

test('ask: a second question once the history is painted does not overtake the first', async () => {
    const quota = deferred();
    const { chat, sent, root } = askHarness({
        reply: (url) => {
            if (url.includes('/history')) return historyWith('Earlier question');
            return url.includes('/quota') ? quota.promise : undefined;
        },
    });
    chat.ask('First');
    await waitFor(() => !!find(root, 'li', 'Earlier question'), 'history');
    assert.equal(root.querySelector('.wap-loading'), null);
    chat.ask('Second');
    assert.deepEqual(sent(), []);
    quota.resolve(json({ enabled: false }));
    await waitFor(() => sent().length > 0, 'sent');
    await pause();
    assert.deepEqual(sent(), ['First\nSecond']);
});

test('ask: during an answer, the stream goes on and the question leaves once it ends', async () => {
    const gate = deferred();
    const quota = deferred();
    let holdQuota = false;
    const { chat, sent, composer, calls } = await readyHarness({
        reply: heldStream(gate, (url) => (holdQuota && url.includes('/quota') ? quota.promise : undefined)),
    });
    chat.ask('First');
    await waitFor(() => sent().length === 1, 'first sent');
    chat.ask('Second');
    assert.equal(composer.value, 'Second');
    await pause();
    assert.deepEqual(sent(), ['First']);

    holdQuota = true;
    gate.resolve(sse(ANSWER));
    await pause();
    chat.ask('Third');
    assert.deepEqual(sent(), ['First'], 'nothing overtakes while the quota is refreshed');
    quota.resolve(json({ enabled: false }));
    await waitFor(() => sent().length === 2, 'the rest is sent');
    await pause();
    assert.deepEqual(sent(), ['First', 'Second\nThird']);
    assert.equal(calls.some((call) => call.aborted), false, 'the answer was not cut');
});

test('ask: a question waiting on an answer leaves after Stop', async () => {
    const { chat, sent, sendButton } = await readyHarness({ reply: heldStream(deferred()) });
    chat.ask('First');
    await waitFor(() => sent().length === 1, 'first sent');
    chat.ask('Second');
    assert.equal(sendButton.title, 'Stop');
    sendButton.click();
    await waitFor(() => sent().length === 2, 'second sent');
    await pause();
    assert.deepEqual(sent(), ['First', 'Second']);
});

async function askDuringNewChat(newChatReply) {
    const gate = deferred();
    const harness = await readyHarness({
        layout: { showHeader: true, showNewChat: true },
        reply: (url) => (url.includes('/chat/new') ? gate.promise : undefined),
    });
    harness.root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'New chat').click();
    await waitFor(() => harness.to('/chat/new').length === 1, 'the thread is being deleted');
    harness.chat.ask('For the new chat');
    await pause();
    assert.deepEqual(harness.sent(), []);
    gate.resolve(newChatReply);
    await pause();
    return harness;
}

test('ask: during New chat, the question is sent once, after the thread is deleted', async () => {
    const { sent, sessions } = await askDuringNewChat(new Response(null, { status: 204 }));
    assert.deepEqual(sent(), ['For the new chat']);
    assert.deepEqual(sessions, [false, true]);
});

test('ask: when New chat fails the question stays, and does not block a later one', async () => {
    const { chat, sent, composer } = await askDuringNewChat(json({}, 500));
    assert.deepEqual(sent(), []);
    assert.equal(composer.value, 'For the new chat');
    // Emptied from script: no input event, which would clear the flag by itself.
    composer.value = '';
    chat.ask('Later');
    await waitFor(() => sent().length === 1, 'the later question is sent');
    assert.deepEqual(sent(), ['Later']);
});

/** Mounts, then accepts a handoff whose answer on the target agent is `target`. */
async function acceptHandoff(target, options = {}) {
    const harness = await readyHarness({
        ...options,
        reply: (url, call) => {
            if (url.includes('/chat/resume')) {
                return sse([{
                    type: 'agent_handoff',
                    sourceRole: 'wp-rocket:standard',
                    sourceAgentId: 'source-id',
                    sourceAgent: 'WP Rocket Assistant',
                    targetRole: 'wp-rocket:performance',
                    targetAgentId: 'target-id',
                    targetAgent: 'WP Rocket Performance Analyst',
                    brief: 'brief',
                    handoffToken: 'sealed-token',
                }]);
            }
            if (!url.includes('/chat/stream')) return undefined;
            if (call.body.handoff_token) return target();
            if (call.body.message !== 'Please help') return undefined;
            return sse([{ type: 'question', question: 'Switch?', choices: HANDOFF_CHOICES, multi_select: false, allow_free_text: false }]);
        },
    });
    harness.chat.ask('Please help');
    await waitFor(() => !!harness.root.querySelector('.wap-reply__option'), 'handoff question');
    harness.root.querySelector('.wap-reply__option').click();
    return harness;
}

test('ask: during a handoff, the question goes once to the new agent, after its answer', async () => {
    const gate = deferred();
    const { chat, to } = await acceptHandoff(() => gate.promise);
    await waitFor(() => to('/chat/stream').length === 2, 'the target answers');
    chat.ask('And now?');
    await pause();
    assert.equal(to('/chat/stream').length, 2);
    gate.resolve(sse(ANSWER));
    await waitFor(() => to('/chat/stream').length === 3, 'sent after the answer');
    await pause();
    assert.equal(to('/chat/stream').length, 3);
    assert.deepEqual(to('/chat/stream')[2].body, { message: 'And now?', agent_role: 'wp-rocket:performance' });
});

test('ask: a handoff that ends without an answer still lets the question go', async () => {
    let agentLoads = 0;
    const agentsGate = deferred();
    const { chat, sent, root } = await readyHarness({
        reply: (url, call) => {
            if (url.includes('/chat/agents') && ++agentLoads === 2) return agentsGate.promise;
            if (url.includes('/chat/resume')) {
                return sse([{ type: 'agent_handoff', sourceRole: 'wp-rocket:standard', targetRole: 'gone', targetAgentId: 'gone', handoffToken: 't' }]);
            }
            if (url.includes('/chat/stream') && call.body.message === 'Please help') {
                return sse([{ type: 'question', question: 'Switch?', choices: HANDOFF_CHOICES, allow_free_text: false }]);
            }
            return undefined;
        },
    });
    chat.ask('Please help');
    await waitFor(() => !!root.querySelector('.wap-reply__option'), 'handoff question');
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => agentLoads === 2, 'the handoff is under way');
    await pause();
    chat.ask('And now?');
    await pause();
    assert.deepEqual(sent(), ['Please help']);
    agentsGate.resolve(json({ agents, current: 'wp-rocket:standard' }));
    await waitFor(() => sent().length === 2, 'sent once the handoff is over');
    assert.deepEqual(sent(), ['Please help', 'And now?']);
});

test('ask: after Stop during the first load, the question is sent and no loading row is left', async () => {
    for (const askFirst of [true, false]) {
        const history = deferred();
        const { chat, sent, root, composer, sendButton, to } = askHarness({
            reply: heldStream(deferred(), (url) => (url.includes('/history') ? history.promise : undefined)),
        });
        await waitFor(() => to('/history').length === 1, 'the history is loading');
        type(composer, 'Typed early');
        sendButton.click();
        await waitFor(() => sent().length === 1, 'the typed message is sent');
        if (askFirst) chat.ask('Asked');
        sendButton.click();
        assert.equal(root.querySelector('.wap-loading'), null);
        if (!askFirst) chat.ask('Asked');
        await waitFor(() => sent().length === 2, 'the question is sent');
        assert.deepEqual(sent(), ['Typed early', 'Asked']);
    }
});

test('ask: Stop while the first token is on its way keeps the waiting question going', async () => {
    const token = deferred();
    const { chat, sent, composer, sendButton, sessions } = askHarness({ session: () => token.promise });
    await waitFor(() => sessions.length === 1, 'getSession');
    type(composer, 'Typed early');
    sendButton.click();
    chat.ask('Asked');
    sendButton.click();
    await pause();
    token.resolve({ token: 'late' });
    await waitFor(() => sent().length === 1, 'sent with the token');
    await pause();
    assert.deepEqual(sent(), ['Asked']);
});

test('ask: an answer that ends on an approval card keeps the question in the composer', async () => {
    const gate = deferred();
    const { chat, sent, root, composer, to } = await readyHarness({ reply: heldStream(gate) });
    chat.ask('Fix my SEO');
    await waitFor(() => sent().length === 1, 'first sent');
    chat.ask('And then?');
    gate.resolve(sse([permissionQuestionEvent(['rank-math/fix-site-seo'])]));
    await waitFor(() => !!root.querySelector('.wap-reply'), 'the card shows');
    await pause();
    assert.deepEqual(sent(), ['Fix my SEO']);
    assert.equal(to('/chat/resume').length, 0);
    assert.ok(root.querySelector('.wap-reply'), 'the card stays');
    assert.equal(composer.value, 'And then?');
});

test('ask: a history that comes with an approval card keeps the question in the composer', async () => {
    const { chat, sent, root, composer } = askHarness({
        reply: (url) => (url.includes('/history')
            ? json({ messages: [], pendingQuestion: permissionQuestionEvent(['rank-math/fix-site-seo']) })
            : undefined),
    });
    chat.ask('And then?');
    await waitFor(() => !!root.querySelector('.wap-reply'), 'the card shows');
    await pause();
    assert.deepEqual(sent(), []);
    assert.ok(root.querySelector('.wap-reply'), 'the card stays');
    assert.equal(composer.value, 'And then?');
});

test('ask: with a card already on screen the text stays in the composer and the card is left alone', async () => {
    const { chat, sent, root, composer, to } = await readyHarness({
        reply: (url, call) => (url.includes('/chat/stream') && call.body.message === 'Fix my SEO'
            ? sse([permissionQuestionEvent(['rank-math/fix-site-seo'])]) : undefined),
    });
    chat.ask('Fix my SEO');
    await waitFor(() => !!root.querySelector('.wap-reply'), 'the card shows');
    await pause();
    chat.ask('Something else');
    await pause();
    assert.ok(root.querySelector('.wap-reply'), 'the card stays');
    assert.equal(composer.value, 'Something else');
    assert.deepEqual(sent(), ['Fix my SEO']);
    assert.equal(to('/chat/resume').length, 0);
});

test('ask: without consent the question is sent once the terms are accepted, after the history', async () => {
    const history = deferred();
    const { chat, sent, root, composer, calls, sessions, rows } = askHarness({
        column: { startOnOpen: true },
        consent: refusedConsent(),
        reply: (url) => (url.includes('/history') ? history.promise : undefined),
    });
    chat.ask('Which sites are slow?');
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    chat.ask('And why?');
    await pause();
    assert.equal(composer.value, 'Which sites are slow?\nAnd why?');
    assert.deepEqual([calls.length, sessions.length], [0, 0], 'nothing leaves before the terms are accepted');

    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => sessions.length === 1, 'session after accepting');
    await pause();
    assert.deepEqual(sent(), [], 'the history is not there yet');

    history.resolve(historyWith('Earlier question'));
    await waitFor(() => sent().length === 1, 'sent after accepting');
    await pause();
    assert.deepEqual(sent(), ['Which sites are slow?\nAnd why?']);
    assert.equal(composer.value, '');
    assert.deepEqual(rows().slice(0, 2), ['YouEarlier question', 'YouWhich sites are slow?\nAnd why?']);
});

test('ask: with the terms dismissed the question stays, and accepting later does not send it', async () => {
    const { chat, sent, root, composer, sessions } = askHarness({ consent: refusedConsent() });
    chat.ask('Which sites are slow?');
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    find(root, 'button', 'Cancel').click();
    assert.equal(composer.value, 'Which sites are slow?');

    find(root, 'button', 'Review Terms').click();
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => sessions.length === 1, 'session after accepting');
    await pause();
    assert.deepEqual(sent(), []);
    assert.equal(composer.value, 'Which sites are slow?');
});

test('ask: a question asked after the terms were dismissed takes the place of the first, and is sent', async () => {
    const { chat, sent, root, composer } = askHarness({ consent: refusedConsent() });
    chat.ask('Which sites are slow?');
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    find(root, 'button', 'Cancel').click();

    chat.ask('And why?');
    assert.ok(root.querySelector('.wap-consent-modal'), 'the terms show again');
    assert.equal(composer.value, 'And why?');
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => sent().length === 1, 'sent after accepting');
    await pause();
    assert.deepEqual(sent(), ['And why?']);
});

test('ask: a question edited, or added under a draft, is not sent by accepting the terms', async () => {
    for (const edit of [true, false]) {
        const { chat, sent, root, composer, sessions } = askHarness({ consent: refusedConsent() });
        await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
        if (!edit) type(composer, 'My draft');
        chat.ask('Question');
        if (edit) type(composer, 'Question, edited');
        const text = composer.value;
        find(root, 'button', 'Agree and continue').click();
        await waitFor(() => sessions.length === 1, 'session after accepting');
        await pause();
        assert.deepEqual(sent(), []);
        assert.equal(composer.value, text);
    }
});

test('ask: a failed consent write keeps the question waiting for the next try', async () => {
    let tries = 0;
    const set = () => (++tries === 1 ? Promise.reject(new Error('Down')) : Promise.resolve(true));
    const { chat, sent, root } = askHarness({ consent: { get: () => Promise.resolve(false), set } });
    chat.ask('Question');
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    find(root, 'button', 'Agree and continue').click();
    await pause();
    assert.deepEqual(sent(), []);
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => sent().length === 1, 'sent after the second try');
    assert.deepEqual(sent(), ['Question']);
});

test('ask: terms asked again under a conversation send the question once, without loading it twice', async () => {
    let refuse = false;
    const { chat, sent, root, to } = await readyHarness({
        consent: { get: () => Promise.resolve(true), set: () => { refuse = false; return Promise.resolve(true); } },
        session: (n) => {
            if (refuse) throw Object.assign(new Error('Terms'), { wapConsentRequired: true });
            return { token: 'token-' + n };
        },
    });
    chat.ask('First');
    await waitFor(() => sent().length === 1, 'first sent');
    await pause();
    refuse = true;
    chat.refreshSession();
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    chat.ask('Second');
    const loads = to('/history').length;
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => sent().length === 2, 'second sent');
    await pause();
    assert.deepEqual(sent(), ['First', 'Second']);
    assert.equal(to('/history').length, loads);
});

test('ask: the same question again is ignored while it waits and just after it went out', async () => {
    const gate = deferred();
    const free = await readyHarness({ reply: heldStream(gate) });
    free.chat.ask('Need help');
    free.chat.ask('Need help');
    assert.equal(free.composer.value, '');
    free.chat.ask('Another');
    free.chat.ask('Another');
    assert.equal(free.composer.value, 'Another');
    gate.resolve(sse(ANSWER));
    await waitFor(() => free.sent().length === 2, 'the other one leaves');
    await pause();
    assert.deepEqual(free.sent(), ['Need help', 'Another']);

    const terms = askHarness({ consent: refusedConsent() });
    terms.chat.ask('Need help');
    terms.chat.ask('Need help');
    await waitFor(() => !!terms.root.querySelector('.wap-consent-modal'), 'the terms show');
    terms.chat.ask('Need help');
    find(terms.root, 'button', 'Agree and continue').click();
    await waitFor(() => terms.sent().length === 1, 'sent after accepting');
    assert.deepEqual(terms.sent(), ['Need help']);
});

test('ask: the same question can be asked again later', async () => {
    let ahead = 0;
    class Clock extends Date { static now() { return Date.now() + ahead; } }
    const { chat, sent } = await readyHarness({ context: { Date: Clock } });
    chat.ask('Need help');
    await waitFor(() => sent().length === 1, 'sent');
    await pause();
    ahead = 2001;
    chat.ask('Need help');
    await waitFor(() => sent().length === 2, 'sent again');
});

test('ask: a text left unsent is replaced by the next question, unless the person touched it', async () => {
    const spent = await readyHarness({
        reply: (url) => (url.includes('/quota') ? json({ enabled: true, remaining: 0, total: 10 }) : undefined),
    });
    spent.chat.ask('First');
    spent.chat.ask('First');
    spent.chat.ask('Second');
    assert.equal(spent.composer.value, 'Second');

    const edited = askHarness({ consent: refusedConsent() });
    edited.chat.ask('First');
    await waitFor(() => !!edited.root.querySelector('.wap-consent-modal'), 'the terms show');
    find(edited.root, 'button', 'Cancel').click();
    type(edited.composer, 'First, edited');
    edited.chat.ask('Second');
    assert.equal(edited.composer.value, 'First, edited\nSecond');

    const drafted = askHarness({ consent: refusedConsent() });
    await waitFor(() => !!drafted.root.querySelector('.wap-consent-modal'), 'the terms show');
    type(drafted.composer, 'My draft');
    drafted.chat.ask('First');
    find(drafted.root, 'button', 'Cancel').click();
    drafted.chat.ask('Second');
    assert.equal(drafted.composer.value, 'My draft\nFirst\nSecond', 'a draft is never dropped');
    assert.deepEqual([...spent.sent(), ...edited.sent(), ...drafted.sent()], []);
});

test('ask: closing the column on a waiting question keeps it unsent', async () => {
    const gate = deferred();
    const busy = await readyHarness({ reply: heldStream(gate) });
    busy.chat.ask('First');
    busy.chat.ask('Second');
    busy.chat.collapse();
    gate.resolve(sse(ANSWER));
    await pause();
    assert.deepEqual(busy.sent(), ['First']);
    assert.equal(busy.composer.value, 'Second');

    const terms = askHarness({ consent: refusedConsent() });
    terms.chat.ask('Question');
    await waitFor(() => !!terms.root.querySelector('.wap-consent-modal'), 'the terms show');
    terms.chat.collapse();
    terms.chat.expand();
    find(terms.root, 'button', 'Agree and continue').click();
    await waitFor(() => terms.sessions.length === 1, 'session after accepting');
    await pause();
    assert.deepEqual(terms.sent(), []);
});

test('ask: the terms dialog of a previous mount cannot cancel the question of the next one', async () => {
    let granted = false;
    const token = deferred();
    const { chat, window, document, sent, root } = askHarness({
        consent: { get: () => Promise.resolve(granted), set: () => Promise.resolve(true) },
        session: () => token.promise,
    });
    chat.ask('First');
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    granted = true;
    window.WapChat.mount(document.body, { column: {} }).ask('Second');
    await pause();
    document.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
    token.resolve({ token: 'token' });
    await waitFor(() => sent().length === 1, 'the question of the new mount leaves');
    assert.deepEqual(sent(), ['Second']);
});

test('ask: terms accepted after a load WAP refused load the history before sending', async () => {
    let refuse = true;
    let granted = true;
    const { chat, sent, root, to } = askHarness({
        consent: { get: () => Promise.resolve(granted), set: () => Promise.resolve(true) },
        reply: (url) => (refuse ? json({}, 401) : url.includes('/history') ? historyWith('Earlier question') : undefined),
    });
    await waitFor(() => !!root.querySelector('.wap-auth-failure'), 'the terminal notice shows');
    granted = false;
    find(root, 'button', 'Try again').click();
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    refuse = false;
    const loads = to('/history').length;
    chat.ask('Question');
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => sent().length === 1, 'sent');
    assert.equal(to('/history').length, loads + 1);
});

/** A WordPress page: a column printed by PHP, and a widget that starts by itself. */
function wordPressPage({ column = {}, consent, granted = true } = {}) {
    const sent = [];
    const sessions = [];
    const config = {
        loadGravity: false,
        wapBrowserUrl: 'https://wap.test',
        getSession: async () => { sessions.push(1); return { token: 'token' }; },
        consent: consent || { get: async () => granted, set: async () => true },
        root: '.wap-chat-root',
        column,
    };
    let start;
    const host = new FakeNode('div');
    const { document, window } = mount(async (url, init = {}) => {
        if (url.includes('/chat/stream')) {
            sent.push({ message: JSON.parse(init.body).message, token: init.headers.Authorization });
            return sse(ANSWER);
        }
        return url.includes('/history') ? json({ messages: [] }) : json({});
    }, {
        autoStart: true,
        prepare(page) {
            host.setAttribute('data-wap-chat-column', 'my-plugin');
            const root = new FakeNode('div');
            root.className = 'wap-chat-root';
            host.appendChild(root);
            page.document.body.appendChild(host);
            page.window.WapClientConfig = config;
            const listen = page.document.addEventListener.bind(page.document);
            page.document.addEventListener = (type, listener, ...rest) => {
                if (type === 'DOMContentLoaded') start = () => listener(new Event('DOMContentLoaded'));
                else listen(type, listener, ...rest);
            };
        },
    });
    // The fake DOM has no closest(), so the widget may wrap the root itself.
    const state = () => {
        let node = document.querySelector('.wap-chat-root');
        while (node && !node.getAttribute('data-wap-column-state')) node = node.parentNode;
        return node && node.getAttribute('data-wap-column-state');
    };
    return { document, window, sent, sessions, start: () => start(), state };
}

test('window.WapChat.ask and refreshSession drive a column that started by itself, startOnOpen or not', async () => {
    for (const column of [{}, { startOnOpen: true }]) {
        const { window, sent, sessions, start, state } = wordPressPage({ column });
        window.WapChat.ask('Too early');
        window.WapChat.refreshSession();
        start();
        await pause();
        assert.equal(sessions.length, column.startOnOpen ? 0 : 1);
        assert.equal(state(), 'collapsed');

        window.WapChat.ask('Need help');
        await waitFor(() => sent.length === 1, 'sent');
        await pause();
        assert.deepEqual(sent.map((call) => call.message), ['Need help']);
        assert.equal(state(), 'expanded');

        const before = sessions.length;
        window.WapChat.refreshSession();
        await waitFor(() => sessions.length === before + 1, 'a new token');

        window.WapChat.destroy();
        window.WapChat.ask('Too late');
        await pause();
        assert.equal(sent.length, 1);
    }
});

test('window.WapChat.ask: a startOnOpen column without consent sends once the terms are accepted', async () => {
    const { window, document, sent, start } = wordPressPage({ column: { startOnOpen: true }, granted: false });
    start();
    window.WapChat.ask('Need help');
    await waitFor(() => !!document.querySelector('.wap-consent-modal'), 'the terms show');
    assert.deepEqual(sent, []);
    find(document.querySelector('.wap-consent-modal'), 'button', 'Agree and continue').click();
    await waitFor(() => sent.length === 1, 'sent after accepting');
    await pause();
    assert.deepEqual(sent.map((call) => call.message), ['Need help']);
});

test('ask: while the terms are being checked they do not flash, and an accepted check moves no focus', async () => {
    const check = deferred();
    const { chat, sent, root, document } = askHarness({ consent: refusedConsent(() => check.promise) });
    chat.ask('Which sites are slow?');
    await pause();
    assert.equal(root.querySelector('.wap-consent-modal'), null);
    check.resolve(true);
    await waitFor(() => sent().length === 1, 'sent once the check passed');
    assert.equal(document.activeElement, null);
});

test('ask: a session refused at load shows one error and keeps the text', async () => {
    const { chat, sent, root, composer } = askHarness({ session: () => { throw new Error('No session'); } });
    chat.ask('Which sites are slow?');
    await waitFor(() => errorNotices(root) > 0, 'the error shows');
    await pause();
    assert.equal(errorNotices(root), 1);
    assert.deepEqual(sent(), []);
    assert.equal(composer.value, 'Which sites are slow?');
});

test('ask: a load WAP keeps refusing shows one error and keeps the text', async () => {
    const { chat, sent, root, composer } = askHarness({ reply: () => json({}, 401) });
    chat.ask('Which sites are slow?');
    await waitFor(() => !!root.querySelector('.wap-auth-failure'), 'the terminal notice shows');
    await pause();
    assert.equal(errorNotices(root), 1);
    assert.deepEqual(sent(), []);
    assert.equal(composer.value, 'Which sites are slow?');
});

test('ask: a spent quota or a text over the cap keeps the text under its notice', async () => {
    const spent = await readyHarness({
        reply: (url) => (url.includes('/quota') ? json({ enabled: true, remaining: 0, total: 10 }) : undefined),
    });
    spent.chat.ask('Which sites are slow?');
    const long = await readyHarness();
    const tooLong = 'x'.repeat(MAX_MESSAGE_LENGTH + 1);
    long.chat.ask(tooLong);
    await pause();
    for (const [harness, text] of [[spent, 'Which sites are slow?'], [long, tooLong]]) {
        assert.deepEqual(harness.sent(), []);
        assert.equal(harness.composer.value, text);
        assert.equal(harness.root.querySelector('.wap-quota-notice').hidden, false);
    }
});

test('ask: a draft survives, whether the question goes or not', async () => {
    const gate = deferred();
    const free = await readyHarness({ reply: heldStream(gate) });
    type(free.composer, 'My draft');
    free.chat.ask('Question');
    assert.equal(free.composer.value, 'My draft');
    await waitFor(() => free.sent().length === 1, 'sent');

    free.chat.ask('Busy');
    assert.equal(free.composer.value, 'My draft\nBusy');
    gate.resolve(sse(ANSWER));
    await pause();
    assert.deepEqual(free.sent(), ['Question'], 'a draft is never sent by itself');
    assert.equal(free.composer.value, 'My draft\nBusy');

    const refused = askHarness({ consent: refusedConsent() });
    await waitFor(() => !!refused.root.querySelector('.wap-consent-modal'), 'terms');
    type(refused.composer, 'My draft');
    refused.chat.ask('Question');
    assert.equal(refused.composer.value, 'My draft\nQuestion');

    const long = await readyHarness();
    const tooLong = 'x'.repeat(MAX_MESSAGE_LENGTH + 1);
    type(long.composer, 'My draft');
    long.chat.ask(tooLong);
    assert.equal(long.composer.value, 'My draft\n' + tooLong);
    assert.deepEqual([...refused.sent(), ...long.sent()], []);
});

test('ask: a waiting text the person edits is theirs to send', async () => {
    const gate = deferred();
    const { chat, sent, composer } = await readyHarness({ reply: heldStream(gate) });
    chat.ask('First');
    chat.ask('Second');
    type(composer, 'Second, edited');
    gate.resolve(sse(ANSWER));
    await pause();
    assert.deepEqual(sent(), ['First']);
    assert.equal(composer.value, 'Second, edited');
});

test('ask: a waiting text the person sends does not leave the next one waiting', async () => {
    const history = deferred();
    const { chat, sent, sendButton } = askHarness({
        reply: (url) => {
            if (url.includes('/history')) return history.promise;
            // Never answers, so nothing tells the widget it is free again.
            return url.includes('/quota') ? new Promise(() => {}) : undefined;
        },
    });
    await pause();
    chat.ask('First');
    sendButton.click();
    await waitFor(() => sent().length === 1, 'sent by hand');
    history.resolve(historyWith('Earlier question'));
    await pause();
    chat.ask('Second');
    await waitFor(() => sent().length === 2, 'the next one goes');
    assert.deepEqual(sent(), ['First', 'Second']);
});

test('ask: a load that ends during an answer does not let the question go, nor forget it', async () => {
    const gate = deferred();
    const history = deferred();
    const { chat, sent, composer, sendButton, to } = askHarness({
        reply: heldStream(gate, (url) => (url.includes('/history') ? history.promise : undefined)),
    });
    await waitFor(() => to('/history').length === 1, 'the history is loading');
    type(composer, 'Typed early');
    sendButton.click();
    chat.ask('Asked');
    history.resolve(json({ messages: [] }));
    await pause();
    assert.deepEqual(sent(), ['Typed early']);
    gate.resolve(sse(ANSWER));
    await waitFor(() => sent().length === 2, 'sent after the answer');
    assert.deepEqual(sent(), ['Typed early', 'Asked']);
});

test('ask: the terms do not flash while consent is checked again after "Delete my data"', async () => {
    const recheck = deferred();
    let checks = 0;
    const { chat, sent, root, composer, to } = await readyHarness({
        layout: { showHeader: true, showSettings: true, showDeleteData: true },
        consent: refusedConsent(() => (++checks === 1 ? Promise.resolve(true) : recheck.promise)),
    });
    openDeleteMyData(root);
    await waitFor(() => checks === 2, 'consent is checked again');
    assert.equal(to('/me/data/erase').length, 1);
    chat.ask('Question');
    assert.equal(root.querySelector('.wap-consent-modal'), null);
    assert.equal(composer.value, 'Question');
    recheck.resolve(true);
    await waitFor(() => sent().length === 1, 'sent once the check passed');
    assert.deepEqual(sent(), ['Question']);
});

test('ask: empty text, readOnly and after destroy() do nothing', async () => {
    const lazy = askHarness({ column: { startOnOpen: true } });
    for (const text of ['', '   ', undefined, null]) lazy.chat.ask(text);
    const replay = askHarness({ init: { readOnly: true, transcript: [] } });
    replay.chat.ask('Question');
    for (const harness of [lazy, replay]) {
        await pause();
        assert.equal(harness.chat.isCollapsed(), true);
        assert.deepEqual([harness.calls.length, harness.sessions.length], [0, 0]);
    }

    const gone = await readyHarness();
    gone.chat.destroy();
    gone.chat.ask('Question');
    await pause();
    assert.deepEqual(gone.sent(), []);
    assert.equal(gone.chat.isCollapsed(), true);
});

test('ask: destroy() or a new mount drops a waiting question', async () => {
    const token = deferred();
    const gone = askHarness({ session: () => token.promise });
    gone.chat.ask('Question');
    gone.chat.destroy();
    token.resolve({ token: 'late' });
    await pause();
    assert.deepEqual(gone.sent(), []);

    let remounted = false;
    const again = await readyHarness({
        reply: heldStream(deferred(), (url) => {
            if (!remounted) return undefined;
            if (url.includes('/history')) return historyWith('Earlier question');
            // Never answers, so nothing tells the new mount it is free.
            return url.includes('/quota') ? new Promise(() => {}) : undefined;
        }),
    });
    again.chat.ask('First');
    again.chat.ask('Second');
    remounted = true;
    const next = again.window.WapChat.mount(again.document.body, { column: {} });
    await pause();
    next.ask('Third');
    await waitFor(() => again.sent().length === 2, 'the new mount sends');
    assert.deepEqual(again.sent(), ['First', 'Third']);
});

test('ask: column:false sends too', async () => {
    const { window, document, calls } = askHarness();
    const chat = window.WapChat.mount(document.body, { column: false });
    chat.ask('Inline');
    const sent = () => calls.filter((call) => call.url.includes('/chat/stream'));
    await waitFor(() => sent().length === 1, 'sent');
    assert.equal(sent()[0].body.message, 'Inline');
});

test('refreshSession: one plain call, no history request, nothing moves on screen', async () => {
    const { chat, sessions, to, rows, root } = await readyHarness({
        reply: (url) => (url.includes('/history') ? historyWith('Earlier question') : undefined),
    });
    const before = rows();
    chat.refreshSession();
    assert.equal(find(root, 'span', 'Connecting…'), undefined, 'no pill');
    await pause();
    assert.deepEqual(sessions, [false, false]);
    assert.equal(to('/history').length, 1);
    assert.deepEqual(rows(), before);
});

test('refreshSession: a running answer is not cut, and the next message carries the new token', async () => {
    const gate = deferred();
    const { chat, to, calls } = await readyHarness({ reply: heldStream(gate) });
    chat.ask('First');
    chat.refreshSession();
    await pause();
    gate.resolve(sse(ANSWER));
    await pause();
    chat.ask('Second');
    await waitFor(() => to('/chat/stream').length === 2, 'second sent');
    assert.deepEqual(to('/chat/stream').map((call) => call.token), ['Bearer token-1', 'Bearer token-2']);
    assert.equal(calls.some((call) => call.aborted), false);
});

test('refreshSession: a message in the same tick waits for the new token, and a double Enter sends one', async () => {
    const token = deferred();
    const { chat, to, root, composer, sendButton } = await readyHarness({
        session: (n) => (n === 1 ? { token: 'token-1' } : token.promise),
    });
    chat.refreshSession();
    chat.ask('Question');
    assert.ok(find(root, 'span', 'Thinking…'));
    composer.value = 'Question';
    composer.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(sendButton.title, 'Stop');
    await pause();
    assert.equal(to('/chat/stream').length, 0);
    token.resolve({ token: 'token-2' });
    await waitFor(() => to('/chat/stream').length === 1, 'sent');
    assert.equal(to('/chat/stream')[0].token, 'Bearer token-2');
});

test('refreshSession: the answer to a card waits for the new token too', async () => {
    const { chat, to, root } = await readyHarness({
        reply: (url) => (url.includes('/chat/stream') ? sse([permissionQuestionEvent(['rank-math/fix-site-seo'])]) : undefined),
    });
    chat.ask('Fix my SEO');
    await waitFor(() => !!root.querySelector('.wap-reply__option'), 'card');
    await pause();
    chat.refreshSession();
    root.querySelector('.wap-reply__option').click();
    await waitFor(() => to('/chat/resume').length === 1, 'resumed');
    assert.equal(to('/chat/resume')[0].token, 'Bearer token-2');
});

test('refreshSession: while a token is on its way, the last one asked for is used', async () => {
    const gates = [deferred(), deferred(), deferred()];
    const { chat, sessions, to } = askHarness({ session: (n) => gates[n - 1].promise });
    await waitFor(() => sessions.length === 1, 'first call');
    chat.refreshSession();
    chat.refreshSession();
    chat.refreshSession();
    await pause();
    assert.equal(sessions.length, 1);
    gates[0].resolve({ token: 'token-1' });
    await pause();
    assert.equal(sessions.length, 2, 'three calls in a row cost one more');
    assert.equal(to('/history').length, 0);
    chat.refreshSession();
    gates[1].resolve({ token: 'token-2' });
    await pause();
    assert.equal(sessions.length, 3);
    gates[2].resolve({ token: 'token-3' });
    await waitFor(() => to('/history').length === 1, 'history');
    await pause();
    assert.equal(to('/history')[0].token, 'Bearer token-3');
    assert.deepEqual(sessions, [false, false, false]);
});

test('refreshSession: never forced, even after a load where every call answered 401', async () => {
    const { chat, sessions, root } = askHarness({ reply: () => json({}, 401) });
    await waitFor(() => !!root.querySelector('.wap-auth-failure'), 'the terminal notice shows');
    await pause();
    const before = sessions.length;
    chat.refreshSession();
    await pause();
    assert.deepEqual(sessions.slice(before), [false]);
});

test('a permission saved while a refresh is on its way is in the next token', async () => {
    const gate = deferred();
    const { chat, sessions, root, to } = await readyHarness({
        layout: { showHeader: true, showSettings: true },
        init: { permissions: PERMISSION_ROWS, permissionState: { get: () => 'deny', set: () => Promise.resolve() } },
        session: (n) => (n === 2 ? gate.promise : { token: 'token-' + n }),
    });
    root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'Chat settings').click();
    const card = root.querySelector('.wap-settings__card');
    await waitFor(() => permissionControls(card).length === 2, 'rows');
    chat.refreshSession();
    const plugin = permissionControls(card)[0];
    plugin.value = 'allow';
    plugin.dispatchEvent({ type: 'change' });
    await pause();
    gate.resolve({ token: 'token-2' });
    await pause();
    assert.deepEqual(sessions, [false, false, false]);
    chat.ask('Question');
    await waitFor(() => to('/chat/stream').length === 1, 'sent');
    assert.equal(to('/chat/stream')[0].token, 'Bearer token-3');
});

test('refreshSession: a failure is silent, keeps the old token for the rest, and the next message asks again', async () => {
    const { chat, sessions, root, to } = await readyHarness({
        layout: { showHeader: true, showSettings: true, showDeleteData: true },
        session: (n) => { if (n === 2) throw new Error('Down'); return { token: 'token-' + n }; },
    });
    chat.refreshSession();
    await pause();
    assert.equal(errorNotices(root), 0);
    assert.equal(find(root, 'span', 'Disconnected'), undefined);

    chat.ask('Question');
    await waitFor(() => to('/chat/stream').length === 1, 'sent');
    assert.equal(sessions.length, 3);
    assert.equal(to('/chat/stream')[0].token, 'Bearer token-3');
});

test('refreshSession: "Delete my data" still works after a failed one', async () => {
    const { chat, root, to } = await readyHarness({
        layout: { showHeader: true, showSettings: true, showDeleteData: true },
        session: (n) => { if (n === 2) throw new Error('Down'); return { token: 'token-' + n }; },
    });
    chat.refreshSession();
    await pause();
    openDeleteMyData(root);
    await waitFor(() => to('/me/data/erase').length === 1, 'the erase is sent');
    assert.equal(to('/me/data/erase')[0].token, 'Bearer token-1');
});

test('refreshSession: a failure a message waits on shows one error and sends nothing', async () => {
    // AbortError: what a host's own timeout on getSession rejects with.
    for (const name of ['Error', 'AbortError']) {
        const gate = deferred();
        const { chat, root, to, sendButton } = await readyHarness({ session: (n) => (n === 1 ? { token: 'token-1' } : gate.promise) });
        chat.refreshSession();
        chat.ask('Question');
        gate.reject(Object.assign(new Error('Down'), { name }));
        await waitFor(() => errorNotices(root) > 0, 'the error shows');
        await pause();
        assert.equal(errorNotices(root), 1);
        assert.equal(find(root, 'span', 'Thinking…'), undefined);
        assert.equal(to('/chat/stream').length, 0);
        assert.ok(find(root, 'li', 'Question'), 'the message stays in the chat');
        assert.equal(sendButton.title, 'Send');
    }
});

test('a session refused while a handoff waits on it shows one error', async () => {
    let refuse = false;
    const harness = await readyHarness({
        session: (n) => { if (refuse) throw new Error('Down'); return { token: 'token-' + n }; },
        reply: (url, call) => {
            if (url.includes('/chat/resume')) {
                return sse([{ type: 'agent_handoff', sourceRole: 'wp-rocket:standard', sourceAgentId: 'source-id', targetRole: 'wp-rocket:performance', targetAgentId: 'target-id', handoffToken: 't' }]);
            }
            // The target's history: the last thing before its stream.
            if (url.includes('/history') && url.includes('performance')) {
                refuse = true;
                harness.chat.refreshSession();
            }
            return url.includes('/chat/stream') && call.body.message
                ? sse([{ type: 'question', question: 'Switch?', choices: HANDOFF_CHOICES, allow_free_text: false }]) : undefined;
        },
    });
    harness.chat.ask('Please help');
    await waitFor(() => !!harness.root.querySelector('.wap-reply__option'), 'handoff question');
    harness.root.querySelector('.wap-reply__option').click();
    await waitFor(() => errorNotices(harness.root) > 0, 'the error shows');
    await pause();
    assert.equal(errorNotices(harness.root), 1);
    assert.equal(harness.to('/chat/stream').length, 1, 'the handoff token was not spent');
});

test('Stop ends the wait on a session that never answers', async () => {
    const { chat, root, to, sendButton } = await readyHarness({
        session: (n) => (n === 1 ? { token: 'token-1' } : new Promise(() => {})),
    });
    chat.refreshSession();
    chat.ask('Question');
    await pause();
    sendButton.click();
    await pause();
    assert.equal(find(root, 'span', 'Thinking…'), undefined);
    assert.equal(sendButton.title, 'Send');
    assert.equal(to('/chat/stream').length, 0);
});

test('Stop ends the wait on a retry after a 401 too, and lets the waiting question go', async () => {
    const token = deferred();
    const { chat, sessions, sent, sendButton, composer } = await readyHarness({
        session: (n) => (n === 1 ? { token: 'token-1' } : token.promise),
        reply: (url, call) => (url.includes('/chat/stream') && call.token === 'Bearer token-1' ? json({}, 401) : undefined),
    });
    chat.ask('First');
    await waitFor(() => sessions.length === 2, 'a new session is asked for');
    chat.ask('Second');
    sendButton.click();
    await pause();
    assert.equal(composer.value, '', 'it left the composer without waiting for the session');
    token.resolve({ token: 'token-2' });
    await waitFor(() => sent().length === 2, 'the waiting question goes');
    await pause();
    assert.deepEqual(sent(), ['First', 'Second']);
});

test('refreshSession: refused for consent, then accepted, the conversation is on screen once', async () => {
    const { chat, sessions, root, to } = await readyHarness({
        consent: refusedConsent(() => Promise.resolve(true)),
        session: (n) => {
            if (n === 2) throw Object.assign(new Error('Consent'), { wapConsentRequired: true });
            return { token: 'token-' + n };
        },
        reply: (url) => (url.includes('/history') ? historyWith('Earlier question') : undefined),
    });
    chat.refreshSession();
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => sessions.length === 3, 'a token is asked for');
    await pause();
    assert.equal(to('/history').length, 1);
    assert.equal(root.querySelectorAll('li').filter((node) => node.textContent.includes('Earlier question')).length, 1);
});

test('refreshSession: a message whose token is refused for consent leaves the composer locked', async () => {
    const { chat, root, composer } = await readyHarness({
        layout: { showHeader: true, showNewChat: true },
        consent: refusedConsent(() => Promise.resolve(true)),
        session: (n) => {
            if (n === 2) throw Object.assign(new Error('Consent'), { wapConsentRequired: true });
            return { token: 'token-' + n };
        },
    });
    chat.refreshSession();
    chat.ask('Question');
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    await pause();
    assert.equal(composer.disabled, true);
    assert.equal(root.querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'New chat').disabled, true);
    assert.equal(errorNotices(root), 0);
});

test('refreshSession: no call before the session starts, without consent, in readOnly or after destroy()', async () => {
    const lazy = askHarness({ column: { startOnOpen: true } });
    const refused = askHarness({ consent: refusedConsent() });
    const replay = askHarness({ init: { readOnly: true, transcript: [] } });
    await pause();
    for (const harness of [lazy, refused, replay]) {
        harness.chat.refreshSession();
        await pause();
        assert.deepEqual(harness.sessions, []);
    }
    const gone = await readyHarness();
    gone.chat.destroy();
    gone.chat.refreshSession();
    await pause();
    assert.equal(gone.sessions.length, 1);
});

test('refreshSession: a new mount does not inherit an asking that was pending', async () => {
    const gate = deferred();
    const { chat, sessions, window, document } = askHarness({ session: () => gate.promise });
    await waitFor(() => sessions.length === 1, 'first call');
    chat.refreshSession();
    window.WapChat.mount(document.body, { column: { startOnOpen: true } });
    gate.resolve({ token: 'late' });
    await pause();
    assert.equal(sessions.length, 1, 'a collapsed lazy column makes no call');
});

test('a message sent after a refused session asks for a new one', async () => {
    const { chat, to } = await readyHarness({
        session: (n) => { if (n === 1) throw new Error('Down'); return { token: 'token-' + n }; },
    });
    chat.ask('Question');
    await waitFor(() => to('/chat/stream').length === 1, 'sent');
    assert.equal(to('/chat/stream')[0].token, 'Bearer token-2');
});

test('refreshSession: destroy() while a token is on its way ends the asking', async () => {
    const gate = deferred();
    const { chat, sessions } = askHarness({ session: () => gate.promise });
    await waitFor(() => sessions.length === 1, 'first call');
    chat.refreshSession();
    chat.destroy();
    gate.resolve({ token: 'late' });
    await pause();
    assert.equal(sessions.length, 1);
});

test('a new mount uses its own session, not the one a previous mount was waiting for', async () => {
    for (const outcome of ['resolve', 'reject']) {
        const old = deferred();
        const { chat, window, document, to, root, sessions } = askHarness({
            session: () => old.promise,
            reply: (url) => (url.includes('/history') ? historyWith('Earlier question') : undefined),
        });
        await waitFor(() => sessions.length === 1, 'the first mount asks');
        chat.destroy();
        const next = window.WapChat.mount(document.body, {
            column: {},
            getSession: async () => ({ token: 'new-mount' }),
        });
        old[outcome](outcome === 'resolve' ? { token: 'old-mount' } : new Error('Down'));
        await waitFor(() => to('/history').length > 0, 'history');
        await pause();
        assert.ok(to('/history').every((call) => call.token === 'Bearer new-mount'));
        assert.equal(next.root.querySelectorAll('li').filter((node) => node.textContent.includes('Earlier question')).length, 1);
        assert.equal(errorNotices(next.root) + errorNotices(root), 0);
    }
});

test('a collapsed lazy mount takes nothing from the request a previous mount was waiting for', async () => {
    for (const outcome of ['resolve', 'reject']) {
        const old = deferred();
        const { chat, window, document, sessions, calls } = askHarness({ session: () => old.promise });
        await waitFor(() => sessions.length === 1, 'the first mount asks');
        chat.destroy();
        const next = window.WapChat.mount(document.body, {
            column: { startOnOpen: true },
            getSession: async () => ({ token: 'new-mount' }),
        });
        old[outcome](outcome === 'resolve' ? { token: 'old-mount' } : new Error('Down'));
        await pause();
        assert.equal(errorNotices(next.root), 0);
        assert.deepEqual(calls.filter((call) => call.token === 'Bearer old-mount'), []);
        next.expand();
        await waitFor(() => calls.some((call) => call.url.includes('/history')), 'history');
        assert.ok(calls.every((call) => call.token === 'Bearer new-mount'));
    }
});

test('a new mount asks for no session before its own consent check, whatever was on its way', async () => {
    const old = deferred();
    const check = deferred();
    const { chat, window, document, sessions, calls } = askHarness({ session: () => old.promise });
    await waitFor(() => sessions.length === 1, 'the first mount asks');
    chat.destroy();
    let asked = 0;
    const next = window.WapChat.mount(document.body, {
        column: {},
        consent: refusedConsent(() => check.promise),
        getSession: async () => { asked++; return { token: 'new-mount' }; },
    });
    old.resolve({ token: 'old-mount' });
    await pause();
    assert.deepEqual([asked, calls.length], [0, 0]);
    assert.equal(next.root.querySelector('textarea').disabled, true);
    check.resolve(true);
    await waitFor(() => asked === 1, 'then it asks');
});

test('a getSession that never settles fails after 45 seconds, and the next message asks again', async () => {
    const late = deferred();
    let now = 0;
    const timers = new Map();
    // Only the long timer is faked: the rest of the widget keeps running.
    const context = {
        setTimeout: (fn, ms) => {
            if (!(ms >= 45000)) return setTimeout(fn, ms);
            const id = 'fake-' + timers.size;
            timers.set(id, { at: now + ms, fn });
            return id;
        },
        clearTimeout: (id) => { if (!timers.delete(id)) clearTimeout(id); },
    };
    const advance = (ms) => {
        now += ms;
        for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    };
    const { chat, root, to, sessions, sendButton } = await readyHarness({
        context,
        session: (n) => (n === 2 ? late.promise : { token: 'token-' + n }),
    });
    assert.equal(timers.size, 0, 'an answered call leaves no timer');
    chat.refreshSession();
    chat.ask('First');
    await pause();
    advance(44999);
    await pause();
    assert.equal(errorNotices(root), 0);
    assert.equal(sendButton.title, 'Stop');
    advance(1);
    await waitFor(() => errorNotices(root) === 1, 'the error shows');
    await pause();
    assert.ok(find(root, 'li', 'An error occurred. Please try again.'));
    assert.equal(sendButton.title, 'Send');
    assert.equal(to('/chat/stream').length, 0);

    chat.ask('Second');
    await waitFor(() => to('/chat/stream').length === 1, 'the next message goes');
    assert.equal(sessions.length, 3);
    assert.equal(to('/chat/stream')[0].token, 'Bearer token-3');

    late.resolve({ token: 'too-late' });
    await pause();
    chat.ask('Third');
    await waitFor(() => to('/chat/stream').length === 2, 'third');
    assert.equal(to('/chat/stream')[1].token, 'Bearer token-3', 'a late answer is ignored');
});

test('refreshSession: a token that lands after "Delete my data" does not grant consent again', async () => {
    for (const outcome of ['resolve', 'reject']) {
        const late = deferred();
        const erase = deferred();
        let granted = true;
        const { chat, root, composer, sessions, to } = await readyHarness({
            layout: { showHeader: true, showSettings: true, showDeleteData: true },
            consent: refusedConsent(() => Promise.resolve(granted)),
            session: (n) => (n === 2 ? late.promise : { token: 'token-' + n }),
            reply: (url) => (url.includes('/me/data/erase') ? erase.promise : undefined),
        });
        openDeleteMyData(root);
        await waitFor(() => to('/me/data/erase').length === 1, 'the erase is running');
        chat.refreshSession();
        chat.refreshSession();
        chat.ask('Question');
        granted = false;
        erase.resolve(json({}));
        await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
        late[outcome](outcome === 'resolve' ? { token: 'late' } : new Error('Down'));
        await pause();
        assert.equal(sessions.length, 2, 'no session is asked for without consent');
        assert.equal(composer.disabled, true, 'the composer stays locked');
        find(root, 'button', 'Cancel').click();
        assert.ok(root.querySelector('.wap-consent-gate'), 'the reminder shows');
        assert.equal(errorNotices(root), 0);

        find(root, 'button', 'Review Terms').click();
        find(root, 'button', 'Agree and continue').click();
        await waitFor(() => to('/chat/agents').length === 2, 'accepting loads the emptied chat again');
    }
});

test('terms accepted after a first token was refused load the conversation, even with a message typed', async () => {
    const first = deferred();
    const { window, document, sessions, to } = await readyHarness({
        consent: refusedConsent(() => Promise.resolve(true)),
        session: (n) => (n === 2 ? first.promise : { token: 'token-' + n }),
        reply: (url) => (url.includes('/history') ? historyWith('Earlier question') : undefined),
    });
    // A second mount: what the first one loaded must not count for it.
    const { root } = window.WapChat.mount(document.body, { column: {} });
    await waitFor(() => sessions.length === 2, 'its first token is on its way');
    type(root.querySelector('textarea'), 'Typed early');
    root.querySelector('button.gv-button-primary').click();
    first.reject(Object.assign(new Error('Consent'), { wapConsentRequired: true }));
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    await pause();
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => !!find(root, 'li', 'Earlier question'), 'the conversation loads');
    assert.equal(to('/chat/agents').length, 2);
});

test('terms accepted after a failed first load do not load the messages on screen again', async () => {
    const { chat, root, sent, sessions, to } = await readyHarness({
        consent: refusedConsent(() => Promise.resolve(true)),
        session: (n) => {
            if (n === 1) throw new Error('Down');
            if (n === 3) throw Object.assign(new Error('Consent'), { wapConsentRequired: true });
            return { token: 'token-' + n };
        },
        reply: (url) => (url.includes('/history') ? historyWith('Question') : undefined),
    });
    chat.ask('Question');
    await waitFor(() => sent().length === 1, 'sent');
    await pause();
    chat.refreshSession();
    await waitFor(() => !!root.querySelector('.wap-consent-modal'), 'the terms show');
    find(root, 'button', 'Agree and continue').click();
    await waitFor(() => sessions.length === 4, 'a token is asked for');
    await pause();
    assert.equal(to('/history').length, 0);
    assert.equal(root.querySelectorAll('li').filter((node) => node.textContent.includes('Question')).length, 1);
});

test('a handoff whose 401 retry gets no session shows one error', async () => {
    let refuse = false;
    const { root, to } = await acceptHandoff(() => { refuse = true; return json({}, 401); }, {
        session: (n) => { if (refuse) throw new Error('Down'); return { token: 'token-' + n }; },
    });
    await waitFor(() => errorNotices(root) > 0, 'the error shows');
    await pause();
    assert.equal(errorNotices(root), 1);
    assert.equal(to('/chat/stream').length, 2);
});

test('a dropped connection shows our own text, not the browser\'s', async () => {
    const { chat, root } = await readyHarness({
        reply: (url) => (url.includes('/chat/stream') ? Promise.reject(new TypeError('Failed to fetch')) : undefined),
    });
    chat.ask('Question');
    await waitFor(() => errorNotices(root) === 1, 'the error shows');
    assert.ok(find(root, 'li', 'An error occurred. Please try again.'));
    assert.equal(find(root, 'li', 'Failed to fetch'), undefined);
});

test('the Send and Stop icons are separate elements, so a late Stop icon cannot land on Send', async () => {
    const gate = deferred();
    const { chat, sendButton } = await readyHarness({ reply: heldStream(gate) });
    const icon = () => sendButton.querySelector('gv-icon');
    const send = icon();
    chat.ask('Question');
    await waitFor(() => icon().getAttribute('src').endsWith('/stop_fill.svg'), 'the Stop icon shows');
    const stop = icon();
    assert.notEqual(stop, send);
    gate.resolve(json({}, 500));
    await waitFor(() => icon().getAttribute('src').endsWith('/arrow_forward.svg'), 'the Send icon is back');

    assert.notEqual(icon(), stop);
    assert.equal(stop.getAttribute('src').endsWith('/stop_fill.svg'), true, 'the Stop element never becomes Send');
    assert.equal(sendButton.querySelectorAll('gv-icon').length, 1);
});

/** A <ul> may only hold list items, and a role on an <li> makes it something else. */
function assertValidList(root) {
    const rows = root.querySelector('.gv-chat-list').children;
    assert.deepEqual(rows.map((row) => [row.tagName, row.getAttribute('role')]), rows.map(() => ['LI', null]));
}

test('a notice in the conversation is announced from inside a list item', async () => {
    const failed = await readyHarness({ reply: (url) => (url.includes('/chat/stream') ? json({}, 500) : undefined) });
    failed.chat.ask('Question');
    await waitFor(() => errorNotices(failed.root) === 1, 'the error shows');
    assertValidList(failed.root);

    const refused = await failedAjaxAuth({ success: false, data: { message: 'Down' } });
    assertValidList(refused.root);
    assert.equal(refused.root.querySelector('.gv-notice-alert').getAttribute('role'), 'alert');
    assert.equal(refused.root.querySelector('.wap-welcome'), null, 'no welcome beside an error');

    const rejected = mount(rejectingWap());
    await waitFor(() => rejected.root.querySelector('.wap-auth-failure'), 'the sign in failure shows');
    assertValidList(rejected.root);
    assert.equal(rejected.root.querySelector('.gv-notice-alert').getAttribute('role'), 'alert');

    const erased = await readyHarness({ layout: { showHeader: true, showSettings: true, showDeleteData: true } });
    openDeleteMyData(erased.root);
    await waitFor(() => erased.root.querySelector('.gv-notice-success'), 'the confirmation shows');
    assertValidList(erased.root);
    await pause();
    assert.equal(erased.root.querySelector('.wap-welcome'), null, 'no welcome beside the confirmation');
    erased.chat.ask('Next question');
    await waitFor(() => erased.sent().length === 1, 'the question is sent');
    assert.equal(erased.root.querySelector('.wap-transient'), null, 'the whole row goes with the next message');
});

// ─────────────────────────────────────────────────────────────────────────────
// The preview's sample data (preview/, `npm run preview`).
//
// The preview answers this widget from preview/fake-wap.mjs. These tests run
// that same fake through this widget, so the preview cannot fall behind it
// unnoticed: a sample reply or case the widget no longer draws, a stream event
// the widget handles that no sample sends, or a WAP endpoint the widget calls
// that the fake does not answer, fails here. Nothing below lists the samples:
// a new reply or case in preview/ is covered as soon as it exists.
// ─────────────────────────────────────────────────────────────────────────────

/** fetch() answered by the preview's fake, the way preview/server.mjs answers it. */
function previewFetch(fake) {
    const calls = { pending: 0, paths: [] };
    const impl = async (url, init = {}) => {
        const target = new URL(url);
        const method = init.method || 'GET';
        calls.pending++;
        calls.paths.push(`${method} ${target.pathname}`);
        try {
            const token = String((init.headers || {}).Authorization || '').replace(/^Bearer /, '');
            const answer = fake.api(method, target, init.body ? JSON.parse(init.body) : null, token);
            if (answer.stream) {
                let text = '';
                for await (const chunk of answer.stream) text += chunk;
                return new Response(text, { status: answer.status, headers: { 'Content-Type': 'text/event-stream' } });
            }
            if (answer.json !== undefined) return json(answer.json, answer.status);
            return new Response(answer.body ?? null, { status: answer.status });
        } finally {
            calls.pending--;
        }
    };
    return { impl, calls };
}

/** The widget on the preview's fake, as a SaaS host mounts it, in `scenarios` with no streaming delay. */
function mountPreview(scenarios = []) {
    const warnings = [];
    const fake = new FakeWap({ warn: (line) => warnings.push(line) });
    const token = PreviewToken.encode({ product: 'wp-rocket', scenarios: ['instant', ...scenarios], tab: 'test' });
    const ask = (params) => fake.ajax(new URLSearchParams(params), token).json;
    const fetcher = previewFetch(fake);
    const harness = mount(fetcher.impl, {
        layout: { showHeader: true, showNewChat: true, showSettings: true },
        // The SaaS host's session and consent routes (preview/server.mjs, /saas/*).
        consent: {
            get: () => ask({ action: 'wap_client_consent', op: 'get' }).data.granted,
            set: () => ask({ action: 'wap_client_consent', op: 'grant' }),
        },
        init: {
            conversationId: '',
            getSession: async () => {
                const answer = ask({ action: 'wap_client_auth' });
                if (!answer.success) throw new Error(answer.data.message);
                return { token: answer.data.token };
            },
        },
    });
    return { ...harness, fake, token, calls: fetcher.calls, warnings };
}

/** Wait until the widget has no call in flight and has stopped streaming, for a while. */
async function settle({ root, calls }) {
    let quiet = 0;
    for (let tick = 0; tick < 2000 && quiet < 25; tick++) {
        const streaming = root.querySelectorAll('button').some((button) => button.getAttribute('aria-label') === 'Stop');
        quiet = calls.pending === 0 && !streaming ? quiet + 1 : 0;
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
}

// The widget shows every failure as a Gravity alert notice (appendErrorMessage, appendErrorToAssistant).
const errorNotices = (root) => root.querySelectorAll('.gv-notice-alert').length;

/** Every event a reply streams, its continuation included, for what it is expected to draw. */
function replyEvents(reply) {
    // The context the fake gives a reply: the default product and its agents, not restated here.
    const fake = new FakeWap({ warn: () => {} });
    const session = fake.session(PreviewToken.encode({ product: 'wp-rocket', scenarios: [], tab: 'test' }));
    const context = fake.context(session, session.agentFor(''));
    const steps = reply.steps ? reply.steps(context) : [];
    const question = steps.find((step) => step.then);
    const next = question ? question.then(firstChoiceValue(question.event)) : [];
    return { steps, question, next };
}

function firstChoiceValue(event) {
    const choice = event.choices[0];
    return typeof choice === 'string' ? choice : choice.value;
}

for (const reply of REPLIES.filter((r) => !r.hidden)) {
    test(`preview reply "${reply.name}" draws in the widget`, async () => {
        const harness = mountPreview();
        const { root } = harness;
        await settle(harness);
        assert.equal(errorNotices(root), 0, 'the preview starts without an error');

        root.querySelector('textarea').value = reply.words[0] || 'How do I speed up my site?';
        root.querySelector('button.gv-button-primary').click();
        await settle(harness);

        const { steps, question, next } = replyEvents(reply);
        const fails = !!reply.refuse || steps.some((step) => step.drop || (step.event && step.event.type === 'error'));
        assert.equal(errorNotices(root), fails ? 1 : 0, fails ? 'the failure is shown, once' : 'no error is shown');
        if (steps.some((step) => step.event && step.event.type === 'visual')) {
            assert.ok(root.querySelectorAll('.wap-visual').length > 0, 'the visual is drawn');
        }
        if (steps.some((step) => step.event && step.event.type === 'document')) {
            assert.equal(root.querySelectorAll('.wap-document').length, 1, 'the document card is drawn');
        }

        if (question) {
            const card = root.querySelector('.wap-reply');
            assert.ok(card, 'the question card is shown');
            card.querySelector('.wap-reply__option').click();
            // A multiple-choice card answers on Confirm; a single-choice one on the click.
            if (question.event.multi_select) card.querySelector('button.gv-button-primary').click();
            await settle(harness);
            assert.equal(errorNotices(root), 0, 'answering the question resumes without an error');
            assert.equal(root.querySelector('.wap-reply'), null, 'the card is gone once answered');
            if (next.some((step) => step.event && step.event.type === 'agent_handoff')) {
                assert.ok(harness.calls.paths.filter((p) => p === 'POST /api/v1/chat/stream').length >= 2, 'the target agent was asked to continue');
                assert.ok(root.querySelectorAll('.wap-visual').length > 0, 'the target agent answered');
            }
        }
        assert.deepEqual(harness.warnings, [], 'every call was answered');
    });
}

for (const name of Object.keys(SCENARIOS)) {
    test(`preview case "${name}" loads in the widget`, async () => {
        const harness = mountPreview([name]);
        await settle(harness);
        const { root } = harness;
        // A backend that is down shows once the user sends something; a failed sign in at once.
        if (name === 'backend-down') {
            root.querySelector('textarea').value = 'hello';
            root.querySelector('button.gv-button-primary').click();
            await settle(harness);
        }
        // Cases meant to end on an alert: two failures, and the limit-reached banner.
        const alerting = { 'sign-in-fails': 1, 'backend-down': 1, 'quota-spent': 1 };
        assert.equal(errorNotices(root), alerting[name] || 0, alerting[name] ? 'the alert is shown' : 'no error is shown');
        if (name === 'returning') {
            assert.ok(root.querySelectorAll('.wap-visual').length > 0, 'the chart comes back from history');
            assert.equal(root.querySelectorAll('.wap-document').length, 1, 'the invoice comes back from history');
        }
        if (name === 'paused-question') assert.ok(root.querySelector('.wap-reply'), 'the unanswered question comes back');
        if (name === 'first-visit') assert.ok(root.querySelector('.wap-consent-gate, .wap-consent-modal'), 'the consent gate is shown');
        if (name === 'expired-token') assert.ok(harness.calls.paths.length > 0, 'the widget recovered and loaded');
        assert.deepEqual(harness.warnings, [], 'every call was answered');
    });
}

test('every stream event the widget handles has a preview sample, and the preview sends no other', async () => {
    const reader = widgetSource.slice(widgetSource.indexOf('function readSSEStream'));
    const handled = new Set([...reader.slice(0, reader.indexOf('default:')).matchAll(/case '([a-z_]+)':/g)].map((m) => m[1]));
    assert.ok(handled.size > 5, 'found the stream reader in wap-chat.js');

    // What the fake really streams: every reply, and the continuation of every question.
    const sent = new Set();
    const collect = async (answer) => {
        if (!answer.stream) return;
        for await (const chunk of answer.stream) {
            const data = chunk.slice('data: '.length).trim();
            if (data !== '[DONE]') sent.add(JSON.parse(data).type);
        }
    };
    for (const reply of REPLIES) {
        const fake = new FakeWap({ warn: () => {} });
        const token = PreviewToken.encode({ product: 'wp-rocket', scenarios: ['instant'], tab: 'events' });
        const url = (path) => new URL(`https://wap.test${path}`);
        if (reply.hidden) continue;
        await collect(fake.api('POST', url('/api/v1/chat/stream'), { message: reply.words[0] || 'hello' }, token));
        const { question } = replyEvents(reply);
        if (question) {
            await collect(fake.api('POST', url('/api/v1/chat/resume'), { answer: firstChoiceValue(question.event) }, token));
        }
        const handoff = fake.sessions.size && [...fake.sessions.values()][0].handoffs;
        for (const handoffToken of handoff ? handoff.keys() : []) {
            await collect(fake.api('POST', url('/api/v1/chat/stream'), { handoff_token: handoffToken }, token));
        }
    }

    // Events the widget handles that py-backend/app never produces, so the preview must not send them:
    // a sample would show a state production never reaches.
    const WIDGET_ONLY = { routing: 'the widget draws it, but nothing in py-backend/app sends it' };
    const sentButNeverBackend = Object.keys(WIDGET_ONLY).filter((type) => sent.has(type));
    assert.deepEqual(sentButNeverBackend, [], `the preview sends events the backend never sends (${JSON.stringify(WIDGET_ONLY)}): remove the reply from preview/replies.mjs`);

    const unsampled = [...handled].filter((type) => !sent.has(type) && !(type in WIDGET_ONLY));
    const invented = [...sent].filter((type) => !handled.has(type));
    assert.deepEqual(unsampled, [], 'the widget handles these stream events but no preview reply sends them: add one to preview/replies.mjs, or list the event in WIDGET_ONLY (test-widget.mjs) if the backend never sends it');
    assert.deepEqual(invented, [], 'the preview sends stream events the widget does not handle');
});

/** The widget's code without its comment lines, which name routes the code does not call. */
const widgetCode = widgetSource.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');

test('the preview answers every WAP endpoint the widget calls', async () => {
    const thread = 'preview-endpoints:wp-rocket:standard';
    // One request per path written in wap-chat.js. A path the widget starts calling
    // fails the first assertion until it has a request here and an answer in the fake.
    const REQUESTS = {
        '/api/v1/agents/welcome': ['GET', '/api/v1/agents/welcome'],
        '/api/v1/chat/agents': ['GET', '/api/v1/chat/agents'],
        '/api/v1/chat/quota': ['GET', '/api/v1/chat/quota'],
        '/api/v1/chat/': ['GET', `/api/v1/chat/${encodeURIComponent(thread)}/history`],
        // The case starts paused on a question, which /resume answers before /new clears it.
        '/api/v1/chat/resume': ['POST', '/api/v1/chat/resume', { answer: 'Remove unused CSS' }],
        '/api/v1/chat/stream': ['POST', '/api/v1/chat/stream', { message: 'hello' }],
        '/api/v1/chat/new': ['POST', '/api/v1/chat/new', {}],
        '/api/v1/mcp/oauth/redeem': ['POST', '/api/v1/mcp/oauth/redeem', { state: thread, code: 'preview-code' }],
        '/api/v1/me/data/erase': ['POST', '/api/v1/me/data/erase'],
    };
    const fix = 'add the request to REQUESTS in npm/test-widget.mjs and its answer to preview/fake-wap.mjs';

    // Paths in single quotes, double quotes or template literals; every `api/v1` in the code must be one of them.
    const written = [...widgetCode.matchAll(/(['"`])(\/api\/v1(?:\/[A-Za-z0-9/_-]*)?)/g)].map((m) => m[2]);
    const mentions = widgetCode.match(/api\/v1/g) || [];
    // A path built from pieces ('/api/v' + '1/chat/') leaves an api/v with no api/v1 after it.
    assert.equal((widgetCode.match(/api\/v/g) || []).length, mentions.length, `wap-chat.js builds an api/v path from pieces, which this test cannot read: write the path whole, or ${fix}`);
    assert.equal(written.length, mentions.length, `wap-chat.js has an api/v1 path this test cannot read (a quote style or a built string): teach npm/test-widget.mjs to read it, or ${fix}`);
    assert.deepEqual([...new Set(written)].sort(), Object.keys(REQUESTS).sort(), `the WAP paths wap-chat.js calls: ${fix}`);

    const warnings = [];
    const fake = new FakeWap({ warn: (line) => warnings.push(line) });
    const token = PreviewToken.encode({ product: 'wp-rocket', scenarios: ['instant', 'paused-question'], tab: 'endpoints' });
    for (const [method, path, body] of Object.values(REQUESTS)) {
        const answer = fake.api(method, new URL(`https://wap.test${path}`), body || null, token);
        if (answer.stream) for await (const chunk of answer.stream) void chunk;
        assert.ok(answer.status < 400, `${method} ${path} answered ${answer.status}: ${fix}`);
    }
    assert.deepEqual(warnings, []);
});

test('the preview answers every admin-ajax action the widget posts', () => {
    // `action: 'wap_client_x'` in a request body and params.set('action', 'wap_client_x') are the two ways
    // wap-chat.js names one; other wap_client_* strings (an error code, a PHP filter) are not actions.
    const inBody = [...widgetCode.matchAll(/\baction:\s*(['"`])(wap_client_\w+)\1/g)].map((m) => m[2]);
    const inParams = [...widgetCode.matchAll(/\.set\(\s*(['"`])action\1\s*,\s*(['"`])(wap_client_\w+)\2/g)].map((m) => m[3]);
    const actions = [...new Set([...inBody, ...inParams])].sort();
    assert.ok(actions.length >= 5, `found the admin-ajax actions in wap-chat.js (${actions.join(', ')})`);

    const warnings = [];
    const fake = new FakeWap({ warn: (line) => warnings.push(line) });
    const token = PreviewToken.encode({ product: 'wp-rocket', scenarios: [], tab: 'ajax' });
    for (const action of actions) {
        const answer = fake.ajax(new URLSearchParams({ action }), token);
        assert.equal(answer.status, 200, `the preview does not answer the admin-ajax action ${action}: add it to preview/fake-wap.mjs`);
    }
    assert.deepEqual(warnings, []);
});

// ─────────────────────────────────────────────────────────────────────────────
// The preview's host pages against the PHP that builds them (includes/).
//
// preview/page.mjs and preview/wp-source.mjs read or restate what WordPress hands
// the widget. These tests compare them with the PHP, in both directions, so a key
// added or renamed there, a string the parser cannot read, or a changed mount
// point fails here and names the file to update.
// ─────────────────────────────────────────────────────────────────────────────

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const phpSource = (file) => readFileSync(join(packageRoot, 'includes', file), 'utf8');
const widgetPhp = phpSource('class-chat-widget.php');
const columnPhp = phpSource('class-chat-column.php');
const embedPhp = phpSource('class-chat-embed.php');

/**
 * The top-level entries of the PHP array literal that follows `marker` in `source`.
 * Strings are kept whole, nested brackets reduced to a placeholder. Comments are
 * dropped first: they hold apostrophes.
 */
function arrayAfter(source, marker) {
    const code = source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const at = code.indexOf(marker);
    assert.notEqual(at, -1, `the PHP source has no "${marker}"`);

    const entries = [];
    let depth = 0;
    let current = '';
    for (let i = code.indexOf('[', at); i < code.length; i++) {
        const char = code[i];
        if (char === "'" || char === '"') {
            let end = i + 1;
            while (code[end] !== char) end += code[end] === '\\' ? 2 : 1;
            if (depth === 1) current += code.slice(i, end + 1);
            i = end;
        } else if ('[({'.includes(char)) {
            depth++;
            if (depth === 2) current += '(…)';
        } else if ('])}'.includes(char)) {
            depth--;
            if (depth === 0) break;
        } else if (depth === 1 && char === ',') {
            entries.push(current.trim());
            current = '';
        } else if (depth === 1) {
            current += char;
        }
    }
    if (current.trim()) entries.push(current.trim());
    return entries;
}

const keysOf = (entries) => entries.map((entry) => /^'(\w+)'\s*=>/.exec(entry)?.[1]).filter(Boolean);

function pageFor(query) {
    const wordpress = new WordPressSource(packageRoot);
    const options = pageOptions(new URLSearchParams(query), wordpress.locales());
    return renderPage(options, { packageRoot, wordpress, origin: 'http://localhost:4100' });
}

function configIn(html) {
    const json = /var WapClientConfig = (.*?);<\/script>/s.exec(html);
    assert.ok(json, 'the page carries WapClientConfig');
    return JSON.parse(json[1]);
}

test('the config the preview page builds has the keys wp_localize_script writes, and no other', () => {
    const php = keysOf(arrayAfter(widgetPhp, "'WapClientConfig',"));
    assert.ok(php.length > 20, `read the WapClientConfig keys from class-chat-widget.php (${php.length})`);
    for (const query of ['', 'surface=column']) {
        const page = Object.keys(configIn(pageFor(query)));
        assert.deepEqual(php.filter((key) => !page.includes(key)), [], 'WapClientConfig keys the PHP writes that preview/page.mjs lacks: add them to config in renderPage()');
        assert.deepEqual(page.filter((key) => !php.includes(key)), [], 'WapClientConfig keys preview/page.mjs writes that includes/class-chat-widget.php does not: remove them from config in renderPage()');
    }
});

test('the preview reads every string and suggestion the PHP localises', () => {
    const defaults = arrayAfter(widgetPhp, '$i18n_defaults = [');
    const parsed = readI18nDefaults(widgetPhp);
    // assistantName is the one entry that is not a plain __(): the page fills it from the menu title.
    assert.deepEqual(
        keysOf(defaults).filter((key) => !(key in parsed) && key !== 'assistantName'),
        [],
        'strings in $i18n_defaults that readI18nDefaults (preview/wp-source.mjs) cannot read: teach it the new form',
    );
    assert.equal(Object.keys(parsed).length + 1, defaults.length, 'every $i18n_defaults entry is read, except assistantName');

    const suggestions = arrayAfter(widgetPhp, "'wap_client_suggestions',");
    assert.equal(readDefaultSuggestions(widgetPhp).length, suggestions.length, 'every default suggestion in class-chat-widget.php is read by readDefaultSuggestions (preview/wp-source.mjs)');

    const rendered = configIn(pageFor('locale=en_US'));
    assert.deepEqual(Object.keys(rendered.i18n).sort(), [...Object.keys(parsed), 'assistantName'].sort(), 'the page passes every localised string');
});

test('the preview renders the mount points and Gravity version the PHP prints', () => {
    const phpRoot = widgetPhp.slice(widgetPhp.indexOf('function render_chat_root'));
    const phpMarkup = phpRoot.slice(phpRoot.indexOf('<div'));
    const rootId = /string \$root_id = '([^']+)'/.exec(phpRoot)?.[1];
    const rootClass = /<div\s+id="[^"]*"\s+class="([^"]+)"\s+data-product=/s.exec(phpMarkup)?.[1];
    const loaderClass = /<div class="([^"]+)" aria-live="polite">/.exec(phpMarkup)?.[1];
    const loader = /<gv-loader src="([^"]+)"/.exec(phpMarkup)?.[1];
    const connecting = /esc_html_e\('([^']+)', 'wap-client'\)/.exec(phpMarkup)?.[1];
    assert.ok(rootId && rootClass && loaderClass && loader && connecting, 'read render_chat_root() in class-chat-widget.php');
    const fix = 'update chatRoot() and renderPage() in preview/page.mjs';

    const page = pageFor('');
    assert.ok(page.includes(`id="${rootId}" class="${rootClass}" data-product="wp-rocket"`), `the mount point of render_chat_root(): ${fix}`);
    assert.ok(page.includes(`<div class="${loaderClass}" aria-live="polite">`), `the loading state's wrapper: ${fix}`);
    assert.ok(page.includes(`<gv-loader src="${loader}"></gv-loader>`), `the loading spinner: ${fix}`);
    assert.ok(page.includes(`<p>${connecting}</p>`), `the connecting text: ${fix}`);

    // The version the page loads Gravity from is the PHP's, in the stylesheet and the spinner. Like
    // the PHP, the page loads no Gravity runtime script: wap-chat.js defines gv-icon and gv-loader.
    const version = readGravityVersion(widgetPhp);
    assert.equal(version, /gravity\.group-cdn\.one\/(v[\d.]+)\//.exec(loader)[1], 'one Gravity version in the PHP');
    assert.ok(page.includes(`gravity.group-cdn.one/${version}/css/brands/`), `the Gravity version of the PHP: ${fix}`);
    assert.ok(!widgetPhp.includes('index.umd.js') && !page.includes('index.umd.js'), `no Gravity runtime script: ${fix}`);

    const slug = 'wp-rocket-assistant';
    const columnPrefix = /'(wap-chat-column-root-)' \. \$id/.exec(columnPhp)?.[1];
    const embedPrefix = /'(wap-chat-embed-root-)' \. \$id/.exec(embedPhp)?.[1];
    assert.ok(pageFor('surface=column').includes(`id="${columnPrefix}${slug}"`), `the column's mount point id (class-chat-column.php root_id): ${fix}`);
    assert.ok(pageFor('surface=embed').includes(`id="${embedPrefix}${slug}"`), `the embed's mount point id (class-chat-embed.php root_id): ${fix}`);

    const wrapper = /class="(wap-chat-column)"\s+data-wap-chat-column="[^"]*"\s+data-wap-column-state="/s.exec(columnPhp)?.[1];
    assert.ok(wrapper && pageFor('surface=column').includes(`class="${wrapper}" data-wap-chat-column="${slug}" data-wap-column-state="expanded"`), `the column's wrapper element: ${fix}`);
});

// ── Gravity Subresource Integrity ────────────────────────────────────────────

const GRAVITY_CDN = /const GRAVITY_CDN_BASE = 'https:\/\/gravity\.group-cdn\.one\/' \+ GRAVITY_VERSION \+ '\/';/.test(widgetSource)
    ? `https://gravity.group-cdn.one/${/const GRAVITY_VERSION = '([^']+)'/.exec(widgetSource)[1]}/`
    : null;
const GRAVITY_SRI = Object.fromEntries(
    [.../'([^']+)':\s*'(sha384-[A-Za-z0-9+/=]+)'/g[Symbol.matchAll](/const GRAVITY_SRI = \{([\s\S]*?)\n {4}\};/.exec(widgetSource)?.[1] || '')]
        .map((m) => [m[1], m[2]]),
);

class FakeHTMLElement {
    constructor() {
        this.attrs = new Map();
        this.isConnected = false;
        this.innerHTML = '';
    }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    setAttribute(name, value) {
        const previous = this.getAttribute(name);
        this.attrs.set(name, String(value));
        if (this.constructor.observedAttributes.includes(name)) {
            this.attributeChangedCallback(name, previous, String(value));
        }
    }
    connect() {
        this.isConnected = true;
        this.connectedCallback();
    }
}

function fakeRegistry(preset = {}) {
    const defined = new Map(Object.entries(preset));
    return {
        defined,
        get: (tag) => defined.get(tag),
        define: (tag, ctor) => {
            if (defined.has(tag)) throw new Error(`${tag} is already defined`);
            defined.set(tag, ctor);
        },
    };
}

// Answers every .svg request with an SVG naming its URL, and records the request and its init.
// gate[url] holds that response back until the promise resolves; reject[url] fails it as a browser
// does on an integrity mismatch.
function svgFetch({ gate = {}, reject = {} } = {}) {
    const requests = [];
    const impl = (url, init) => {
        url = String(url);
        if (!url.endsWith('.svg')) return json({});
        requests.push({ url, init });
        if (reject[url]) return Promise.reject(new TypeError('Failed to fetch'));
        const response = () => new Response(`<svg data-src="${url}"></svg>`, { status: 200 });
        return gate[url] ? gate[url].then(response) : Promise.resolve(response());
    };
    return { impl, requests };
}

function withElements(registry) {
    return ({ window }) => {
        window.HTMLElement = FakeHTMLElement;
        window.customElements = registry;
    };
}

test('the widget defines gv-icon and gv-loader, which inline the SVG at their src', async () => {
    const registry = fakeRegistry();
    const svgs = svgFetch();
    mount(svgs.impl, { prepare: withElements(registry) });
    assert.deepEqual([...registry.defined.keys()].sort(), ['gv-icon', 'gv-loader']);

    const Icon = registry.get('gv-icon');
    const icon = new Icon();
    icon.setAttribute('src', 'https://site.test/icons/a.svg');
    assert.equal(svgs.requests.length, 0, 'a detached element fetches nothing');
    icon.connect();
    await waitFor(() => icon.innerHTML === '<svg data-src="https://site.test/icons/a.svg"></svg>', 'svg not inlined');

    const twin = new Icon();
    twin.setAttribute('src', 'https://site.test/icons/a.svg');
    twin.connect();
    await waitFor(() => twin.innerHTML !== '', 'twin not inlined');
    assert.equal(svgs.requests.length, 1, 'one request per src');

    const loader = new (registry.get('gv-loader'))();
    loader.setAttribute('src', 'https://site.test/loaders/spinner.svg');
    loader.connect();
    await waitFor(() => loader.innerHTML.includes('spinner.svg'), 'loader not inlined');
});

test('a Gravity SVG is fetched with its pinned integrity, an unpinned one is refused, any other SVG loads as Gravity loads it', async () => {
    assert.ok(GRAVITY_CDN, 'read GRAVITY_CDN_BASE in wap-chat.js');
    const registry = fakeRegistry();
    const svgs = svgFetch();
    mount(svgs.impl, { prepare: withElements(registry) });
    const Icon = registry.get('gv-icon');

    const pinned = new Icon();
    pinned.setAttribute('src', `${GRAVITY_CDN}icons/close.svg`);
    pinned.connect();
    const foreign = new Icon();
    foreign.setAttribute('src', 'https://site.test/icons/close.svg');
    foreign.connect();
    await waitFor(() => svgs.requests.length === 2, 'both icons requested');

    // The init object comes from the widget's realm, so compare its keys rather than the object.
    assert.deepEqual(Object.keys(svgs.requests[0].init), ['integrity']);
    assert.equal(svgs.requests[0].init.integrity, GRAVITY_SRI['icons/close.svg']);
    assert.match(svgs.requests[0].init.integrity, /^sha384-/);
    assert.equal(svgs.requests[1].init, undefined, 'no integrity for a URL outside the Gravity base');

    const unpinned = new Icon();
    unpinned.setAttribute('src', `${GRAVITY_CDN}icons/not_pinned.svg`);
    unpinned.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(svgs.requests.length, 2, 'a Gravity URL without a pinned hash is not fetched');
    assert.equal(unpinned.innerHTML, '');
});

test('a Gravity SVG that fails its integrity check is not inlined, and is retried', async () => {
    const src = `${GRAVITY_CDN}icons/close.svg`;
    const registry = fakeRegistry();
    const reject = { [src]: true };
    const svgs = svgFetch({ reject });
    mount(svgs.impl, { prepare: withElements(registry) });
    const Icon = registry.get('gv-icon');

    const icon = new Icon();
    icon.setAttribute('src', src);
    icon.connect();
    await waitFor(() => svgs.requests.length === 1, 'icon requested');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(icon.innerHTML, '', 'nothing inlined');

    delete reject[src];
    const next = new Icon();
    next.setAttribute('src', src);
    next.connect();
    await waitFor(() => next.innerHTML.includes('close.svg'), 'the next element retries the request');
    assert.equal(svgs.requests.length, 2);
});

test('a gv-icon that switches src keeps the newer SVG when the older one arrives last', async () => {
    let release;
    const slow = new Promise((resolve) => { release = resolve; });
    const registry = fakeRegistry();
    const svgs = svgFetch({ gate: { 'https://site.test/icons/send.svg': slow } });
    mount(svgs.impl, { prepare: withElements(registry) });
    const icon = new (registry.get('gv-icon'))();
    icon.connect();
    icon.setAttribute('src', 'https://site.test/icons/send.svg');
    icon.setAttribute('src', 'https://site.test/icons/stop.svg');
    await waitFor(() => icon.innerHTML.includes('stop.svg'), 'stop icon not inlined');
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(icon.innerHTML.includes('stop.svg'));
});

test('a page that already defined Gravity elements keeps its definitions', () => {
    class HostIcon {}
    const registry = fakeRegistry({ 'gv-icon': HostIcon });
    mount(() => json({}), { prepare: withElements(registry) });
    assert.equal(registry.get('gv-icon'), HostIcon);
    assert.ok(registry.get('gv-loader'), 'the missing one is still defined');
});

test('the injected brand stylesheet carries its pinned integrity, and only pinned brands load', () => {
    for (const [brand, expected] of [['rankmath', 'rankmath'], ['wp-rocket', 'wp-rocket'], [undefined, 'group-one'], ['one-com', 'group-one'], ['../evil', 'group-one']]) {
        const { document } = mount(() => json({}), { init: { loadGravity: true, brand } });
        const links = document.head.querySelectorAll('link');
        assert.equal(links.length, 1, String(brand));
        assert.equal(links[0].href, `${GRAVITY_CDN}css/brands/${expected}.min.css`, String(brand));
        assert.equal(links[0].getAttribute('integrity'), GRAVITY_SRI[`css/brands/${expected}.min.css`], String(brand));
        assert.equal(links[0].getAttribute('crossorigin'), 'anonymous', String(brand));
    }
    const { document } = mount(() => json({}), { init: { loadGravity: true } });
    assert.equal(document.head.querySelectorAll('script').length, 0, 'no Gravity runtime script');
});

test('a brand stylesheet that fails to load is reported with its expected integrity', () => {
    const { document } = mount(() => json({}), { init: { loadGravity: true, brand: 'wp-rocket' } });
    const link = document.head.querySelectorAll('link')[0];
    const warnings = [];
    const warn = console.warn;
    console.warn = (message) => warnings.push(message);
    try {
        link.dispatchEvent({ type: 'error' });
    } finally {
        console.warn = warn;
    }
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(`${GRAVITY_CDN}css/brands/wp-rocket.min.css`), warnings[0]);
    assert.ok(warnings[0].includes(GRAVITY_SRI['css/brands/wp-rocket.min.css']), warnings[0]);
});

test('every Gravity file the widget and the PHP load has a pinned hash, the same in both', () => {
    const fix = 'add the path to GRAVITY_SRI in assets/wap-chat.js (or the brand to GRAVITY_STYLESHEET_SRI in class-chat-widget.php), then run node scripts/gravity-sri.mjs --write';
    const used = new Set();
    for (const m of widgetSource.matchAll(/ICON_BASE \+ '([^']+)'/g)) used.add(`icons/${m[1]}`);
    for (const m of widgetSource.matchAll(/GRAVITY_CDN_BASE \+ '((?:loaders|icons)\/[^']+)'/g)) used.add(m[1]);
    for (const m of widgetPhp.matchAll(/gravity\.group-cdn\.one\/v[\d.]+\/((?:loaders|icons)\/[^'"]+)/g)) used.add(m[1]);

    const phpBlock = /private const GRAVITY_STYLESHEET_SRI = \[([\s\S]*?)\n {4}\];/.exec(widgetPhp)?.[1];
    assert.ok(phpBlock, 'read GRAVITY_STYLESHEET_SRI in class-chat-widget.php');
    const phpBrands = Object.fromEntries([...phpBlock.matchAll(/'([^']+)'\s*=>\s*'([^']*)'/g)].map((m) => [m[1], m[2]]));
    const jsBrands = Object.keys(GRAVITY_SRI).filter((path) => path.startsWith('css/brands/')).map((path) => path.slice(11, -8));
    assert.deepEqual(Object.keys(phpBrands).sort(), jsBrands.sort(), `the PHP and the JS pin the same brands: ${fix}`);
    for (const brand of ['group-one', 'rankmath', 'wp-rocket']) assert.ok(brand in phpBrands, `${brand} is pinned`);
    for (const [brand, hash] of Object.entries(phpBrands)) {
        used.add(`css/brands/${brand}.min.css`);
        assert.equal(GRAVITY_SRI[`css/brands/${brand}.min.css`], hash, `the ${brand} stylesheet hash differs between the PHP and the JS: ${fix}`);
    }

    assert.ok(used.has('loaders/spinner.svg') && used.has('icons/close.svg'), 'read the Gravity files the widget loads');
    for (const path of used) assert.match(GRAVITY_SRI[path] || '', /^sha384-[A-Za-z0-9+/]{64}$/, `${path} has no pinned hash: ${fix}`);
    assert.deepEqual(Object.keys(GRAVITY_SRI).filter((path) => !used.has(path)), [], 'GRAVITY_SRI lists a file the widget no longer loads');
});

test('a request naming an inherited property gets the default page and session', () => {
    const wordpress = new WordPressSource(packageRoot);
    for (const query of ['product=constructor', 'surface=toString', 'scenario=constructor,__proto__']) {
        const options = pageOptions(new URLSearchParams(query), wordpress.locales());
        assert.doesNotThrow(() => renderPage(options, { packageRoot, wordpress, origin: 'http://localhost:4100' }), query);
    }
    const fake = new FakeWap({ warn: () => {} });
    const session = fake.session(PreviewToken.encode({ product: 'constructor', scenarios: ['constructor'], tab: 'x' }));
    assert.equal(session.product.slug, 'wp-rocket');
});

test('only a stylesheet under assets/ is swapped in place; any other change reloads', () => {
    assert.equal(describeChange(['assets/wap-chat.css']).event, 'css');
    assert.equal(describeChange(['assets/wap-chat.css', 'assets/wap-standalone.css']).event, 'css');
    assert.equal(describeChange(['assets/wap-chat.js']).event, 'reload');
    assert.equal(describeChange(['assets/wap-chat.css', 'assets/wap-chat.js']).event, 'reload', 'a mix reloads');
    assert.equal(describeChange([]).event, 'reload', 'an empty list reloads');
    // restyle() in preview/public/harness.js swaps /assets/ stylesheets only.
    assert.equal(describeChange(['preview/public/harness.css']).event, 'reload');
    assert.equal(describeChange(['assets/wap-chat.css', 'preview/public/harness.css']).event, 'reload');

    const css = describeChange(['assets/wap-chat.css']);
    assert.equal(css.data, 'assets/wap-chat.css');
    assert.match(css.line, /changed: assets\/wap-chat\.css -> restyled/);
    const both = describeChange(['assets/wap-chat.js', 'preview/samples.json']);
    assert.match(both.line, /changed: assets\/wap-chat\.js, preview\/samples\.json -> reloaded/);
});

test('the samples are read again when their file changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wap-samples-'));
    const file = join(dir, 'samples.json');
    const at = (seconds) => utimesSync(file, seconds, seconds);
    try {
        writeFileSync(file, JSON.stringify({ title: 'first' }));
        at(1000);
        const read = samplesReader(file);
        assert.equal(read().title, 'first');

        writeFileSync(file, JSON.stringify({ title: 'second' }));
        at(1000);
        assert.equal(read().title, 'first', 'unchanged modification time: not read again');
        at(2000);
        assert.equal(read().title, 'second', 'a new modification time: read again');

        const warn = console.warn;
        const said = [];
        console.warn = (line) => said.push(line);
        try {
            writeFileSync(file, '{ "title": ');
            at(3000);
            assert.equal(read().title, 'second', 'a half-saved file keeps the last good copy');
        } finally {
            console.warn = warn;
        }
        assert.equal(said.length, 1, 'and says so');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a static request resolves to a file under its folder, or to an error status', () => {
    const folders = { '/assets/': join(tmpdir(), 'wap-static', 'assets'), '/preview/': join(tmpdir(), 'wap-static', 'public') };
    assert.equal(resolveStatic('/favicon.ico', folders), null, 'no prefix: not static');
    assert.deepEqual(resolveStatic('/assets/wap-chat.css', folders), { file: join(folders['/assets/'], 'wap-chat.css') });
    assert.deepEqual(resolveStatic('/assets/vendor/a%20b.js', folders), { file: join(folders['/assets/'], 'vendor', 'a b.js') });
    assert.deepEqual(resolveStatic('/assets/%E0%A4%A', folders), { status: 400 }, 'a malformed percent escape');
    assert.deepEqual(resolveStatic('/assets/..%2Fpublic%2Fharness.js', folders), { status: 403 }, 'a traversal');
    assert.deepEqual(resolveStatic('/assets/../../etc/passwd', folders), { status: 403 });
});

test('the message box is 14px with a mouse at any width and stays 16px on touch devices', () => {
    const css = readFileSync(new URL('../assets/wap-chat.css', import.meta.url), 'utf8');
    // The two queries cannot match together, so their order in the file does not matter.
    const fine = css.indexOf('@media (hover: hover) and (pointer: fine)');
    const touch = css.indexOf('@media (hover: none) and (pointer: coarse)');
    assert.ok(fine !== -1 && touch !== -1, 'both media blocks exist');

    const fineBlock = css.slice(fine, css.indexOf('\n}\n', fine));
    assert.match(fineBlock, /\.gv-input-ai \.gv-input \{[^}]*--font-size-text-form: var\(--font-size-text-sm\);/);
    assert.doesNotMatch(fineBlock, /min-width/, 'no width floor: Gravity already has one at 1024px');

    // iOS zooms into a focused field under 16px: the pin stays, and only touch sets it.
    const touchBlock = css.slice(touch, css.indexOf('\n}\n', touch));
    assert.match(touchBlock, /\.gv-input-ai \.gv-input-textarea textarea \{\s*font-size: 16px;/);
});

test('message text is 14px for the assistant answers and the user questions alike', () => {
    const css = readFileSync(new URL('../assets/wap-chat.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // Every rule that sets a font size on the message body itself (any selector ending in it).
    const sizes = [];
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const size = body.match(/(?:^|;)\s*font-size:\s*([^;]+)/);
        if (size && selectors.split(',').some((sel) => /\.gv-chat-message-body\s*$/.test(sel.trim()))) {
            sizes.push({ selectors: selectors.trim(), size: size[1].trim() });
        }
    }
    assert.deepEqual(sizes, [{ selectors: '.wap-chat-root .gv-chat-message-body', size: '.875rem' }],
        'only the shared rule sets the message body size, at 14px: no rule resizes questions or answers on its own');
});

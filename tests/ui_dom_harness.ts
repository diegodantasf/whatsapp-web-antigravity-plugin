import { createContext, Script } from "node:vm";

class FakeClassList {
  readonly #set: Set<string>;
  constructor(initial = "") {
    this.#set = new Set(initial.split(/\s+/).filter(Boolean));
  }
  add(...tokens: string[]): void {
    for (const t of tokens) this.#set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.#set.delete(t);
  }
  toggle(token: string): boolean {
    if (this.#set.has(token)) {
      this.#set.delete(token);
      return false;
    }
    this.#set.add(token);
    return true;
  }
  contains(token: string): boolean {
    return this.#set.has(token);
  }
  toString(): string {
    return Array.from(this.#set).join(" ");
  }
}

class FakeNode {
  textContent = "";
}

class FakeTextNode extends FakeNode {
  constructor(text: string) {
    super();
    this.textContent = text;
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly classList: FakeClassList;
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, ((ev: unknown) => void)[]>();
  children: FakeNode[] = [];
  disabled = false;
  open = false;

  constructor(tag: string, initialClass = "") {
    super();
    this.tagName = tag.toUpperCase();
    this.classList = new FakeClassList(initialClass);
  }
  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    for (const cur of this.classList.toString().split(/\s+/).filter(Boolean)) {
      this.classList.remove(cur);
    }
    for (const next of val.split(/\s+/).filter(Boolean)) {
      this.classList.add(next);
    }
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const n of nodes) {
      this.children.push(typeof n === "string" ? new FakeTextNode(n) : n);
    }
  }
  appendChild(node: FakeNode): FakeNode {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: (FakeNode | string)[]): void {
    this.children = [];
    this.append(...nodes);
  }
  remove(): void {
    this.children = [];
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  querySelector(): FakeElement | null {
    return null;
  }
  click(): void {
    if (this.disabled) return;
    for (const fn of this.listeners.get("click") ?? []) {
      fn({ preventDefault: () => undefined });
    }
  }
  collectText(): string {
    const childText = this.children
      .map((c) => (c instanceof FakeElement ? c.collectText() : c.textContent))
      .join(" ");
    return `${this.textContent} ${childText}`.trim();
  }
}

class FakeImageElement extends FakeElement {
  src = "";
}
class FakeFormElement extends FakeElement {}
class FakeInputElement extends FakeElement {
  value = "";
  checked = false;
}
class FakeButtonElement extends FakeElement {}

function instantiateTag(tag: string, cls: string): FakeElement {
  const lower = tag.toLowerCase();
  if (lower === "img") return new FakeImageElement(lower, cls);
  if (lower === "form") return new FakeFormElement(lower, cls);
  if (lower === "input") return new FakeInputElement(lower, cls);
  if (lower === "button") return new FakeButtonElement(lower, cls);
  return new FakeElement(lower, cls);
}

function parseElementsById(html: string): Map<string, FakeElement> {
  const map = new Map<string, FakeElement>();
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g;
  for (let m = tagRe.exec(html); m; m = tagRe.exec(html)) {
    const attrs = m[2] ?? "";
    const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!idMatch) continue;
    const clsMatch = /\bclass\s*=\s*["']([^"']+)["']/i.exec(attrs);
    map.set(idMatch[1], instantiateTag(m[1], clsMatch?.[1] ?? ""));
  }
  return map;
}

export interface SandboxedUiHarness {
  readonly byId: Map<string, FakeElement>;
  readonly apiCalls: { path: string; status: number }[];
  getModalBlockedCount(): number;
}

function buildSandboxGlobals(
  byId: Map<string, FakeElement>,
  sidecarFetch: (input: string, init?: RequestInit) => Promise<Response>,
  onBlockedModal: () => void,
): Record<string, unknown> {
  const winObj: Record<string, unknown> = {
    sidecar: { fetch: sidecarFetch },
    confirm: () => {
      onBlockedModal();
      return false;
    },
    alert: () => onBlockedModal(),
    prompt: () => {
      onBlockedModal();
      return null;
    },
    addEventListener: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
  };
  return {
    window: winObj,
    document: {
      documentElement: new FakeElement("html"),
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => instantiateTag(tag, ""),
      createTextNode: (txt: string) => new FakeTextNode(txt),
    },
    Node: FakeNode,
    HTMLElement: FakeElement,
    HTMLImageElement: FakeImageElement,
    HTMLFormElement: FakeFormElement,
    HTMLInputElement: FakeInputElement,
    HTMLButtonElement: FakeButtonElement,
    MutationObserver: class {
      observe(): void {
        return;
      }
    },
    getComputedStyle: () => ({ color: "rgb(247, 247, 248)" }),
    requestAnimationFrame: (cb: () => void) => cb(),
    confirm: winObj.confirm,
    alert: winObj.alert,
    prompt: winObj.prompt,
    setTimeout,
    clearTimeout,
    Date,
    Map,
    Set,
    Promise,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Error,
  };
}

export function bootSandboxedUiApp(
  html: string,
  appJs: string,
  uiPort: number,
  uiToken: string,
): SandboxedUiHarness {
  const byId = parseElementsById(html);
  const apiCalls: { path: string; status: number }[] = [];
  let modalBlockedCalls = 0;

  const sidecarFetch = async (
    input: string,
    init?: RequestInit,
  ): Promise<Response> => {
    const res = await fetch(`http://127.0.0.1:${uiPort}${input}`, {
      ...init,
      headers: { "X-Sidecar-Token": uiToken, ...(init?.headers ?? {}) },
    });
    apiCalls.push({ path: input, status: res.status });
    return res;
  };

  const sandbox = buildSandboxGlobals(byId, sidecarFetch, () => {
    modalBlockedCalls += 1;
  });
  new Script(appJs, { filename: "served-app.js" }).runInContext(
    createContext(sandbox),
  );
  return { byId, apiCalls, getModalBlockedCount: () => modalBlockedCalls };
}

// Hot method profiles: the methods a run of a program compiled, saved so the
// next run of it compiles them sooner. A profile holds names only, never code,
// so a stale or wrong one costs time at most: everything is still compiled
// from the classes this run loaded.

import type { JMethod } from "./runtime.ts";

export const MAX_METHODS = 6000;
// how long after a compile the profile is saved, for a program or page that never exits
const SAVE_DELAY = 5000;

export interface ProfileStore {
  // the value save was given for key, or anything else if it was lost or damaged
  load: (key: string) => unknown;
  save: (key: string, methods: string[]) => void;
}

export class Profile {
  private readonly store: ProfileStore;
  private readonly key: string;
  // class name -> keys of the methods an earlier run compiled
  private readonly known = new Map<string, Set<string>>();
  private readonly compiled = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onSave: () => void;

  // onSave runs whenever the profile is saved, for what is kept along with it
  constructor(store: ProfileStore, key: string, saved: unknown, onSave: () => void) {
    this.onSave = onSave;
    this.store = store;
    this.key = key;
    if (!Array.isArray(saved)) return;
    for (const id of saved.slice(0, MAX_METHODS)) {
      if (typeof id !== "string") continue;
      // class names use "/", so the first "." starts the method key
      const dot = id.indexOf(".");
      const cls = id.slice(0, dot);
      let keys = this.known.get(cls);
      if (!keys) this.known.set(cls, (keys = new Set()));
      keys.add(id.slice(dot + 1));
    }
  }

  methodsOf(className: string): Set<string> | undefined {
    return this.known.get(className);
  }

  note(m: JMethod) {
    if (this.compiled.size >= MAX_METHODS) return;
    this.compiled.add(`${m.cls.name}.${m.key}`);
    if (this.timer !== null) return;
    this.timer = setTimeout(() => this.save(), SAVE_DELAY);
    (this.timer as { unref?: () => void }).unref?.();
  }

  // a profile is only a cache: failing to keep one never fails the run
  save() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.compiled.size) return;
    try {
      this.store.save(this.key, [...this.compiled]);
    } catch {
      // the next run starts without it
    }
    this.onSave();
  }
}

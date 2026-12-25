/**
 * One thing at a time, across panes (review F20). RemNote gives every pane a frame of its own, and a popup another:
 * two menus showing a paper each made it a page, and a Zotero item, when ＋Add was clicked in both. What the frames
 * share is session storage, which has no "set if free". So each leaves its mark, waits until another's would show,
 * and goes on only if the mark is still its own.
 */
import type { RNPlugin } from '@remnote/plugin-sdk';
import { SESSION } from './consts';

/** A mark older than this was left by a frame that was closed halfway: one still at work renews its mark. */
const STALE_MS = 3 * 60_000;
const RENEW_MS = 60_000;
const SETTLE_MS = 120;

type Mark = { by: string; at: number };

/** Does `work`, unless another frame is doing `what` just now: undefined then. */
export async function onlyOnce<T>(plugin: RNPlugin, what: string, work: () => Promise<T>): Promise<T | undefined> {
  const key = SESSION.lockPrefix + what;
  const read = () => plugin.storage.getSession<Mark>(key);
  const held = await read();
  if (held && Date.now() - held.at < STALE_MS) return undefined;
  const mark: Mark = { by: Math.random().toString(36).slice(2), at: Date.now() };
  await plugin.storage.setSession(key, mark);
  await new Promise<void>((r) => setTimeout(r, SETTLE_MS));
  if ((await read())?.by !== mark.by) return undefined;
  const renew = setInterval(() => {
    plugin.storage.setSession(key, { by: mark.by, at: Date.now() }).catch(() => undefined);
  }, RENEW_MS);
  try {
    return await work();
  } finally {
    clearInterval(renew);
    await plugin.storage.setSession(key, undefined).catch(() => undefined); // it goes stale by itself
  }
}

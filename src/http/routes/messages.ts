import { Router } from 'express';
import type { Store } from '../../services/store.js';
import { SWITCH_TEXT } from '../../switches.js';
import { SUPPORT_ID, type DirectMessage, type DmClearedEvent, type DmDeletedEvent, type DmReadEvent, type SupportChatsResponse } from '../../types.js';
import { asPayload, parseBefore, parseContactText, parseDmText, parseMessageId, parseUserId } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, currentUser, requireUser, userRateLimit } from '../middleware.js';

/** a saved message goes live to both people's open apps */
/** with `only`: to that account's apps alone (a player's copy says 'support' where an admin's id would be) */
export type DeliverDm = (msg: DirectMessage, only?: string) => void;

/** someone read a thread: both people's open apps hear it */
export type DmRead = (event: DmReadEvent, only?: string) => void;

/** a sender deleted a message: both people's open apps drop it */
export type DmDeleted = (event: DmDeletedEvent, only?: string) => void;

/** a friendship ended and its chat was deleted: both people's open apps drop it */
export type DmCleared = (event: DmClearedEvent) => void;

/** messages a sender may send per minute */
export const DM_PER_MINUTE = 20;

/** private messages between friends and in support chats (an admin and someone who isn't their friend), under /api/friends */
export function messageRoutes(store: Store, deliver: DeliverDm, onRead: DmRead, onDeleted: DmDeleted): Router {
  const r = Router();
  r.use(requireUser(store));
  const sendLimit = userRateLimit(DM_PER_MINUTE, 60_000, "You're sending messages too fast. Wait a minute and try again");

  r.get(
    '/unread',
    ah(async (_req, res) => {
      res.json(await store.messages.unread(currentUser(res)._id.toHexString()));
    }),
  );

  // support chats: password requests and admins' messages to people who aren't their friends
  // a player gets ONE chat, 'support', never a chat per admin; an admin their chat per player, and 'support' only for the game's notices
  r.get(
    '/support',
    ah(async (_req, res) => {
      const user = currentUser(res);
      const own = await store.support.chats(user);
      const chats = user.role === 'admin' ? [...(await store.messages.supportChats(user._id.toHexString())), ...own] : own;
      const body: SupportChatsResponse = { chats: chats.sort((a, b) => (b.last?.at ?? '').localeCompare(a.last?.at ?? '')) };
      res.json(body);
    }),
  );

  r.get(
    '/:id/messages',
    ah(async (req, res) => {
      const me = currentUser(res)._id.toHexString();
      // my one Support thread
      if (req.params.id === SUPPORT_ID) {
        res.json(await store.support.history(me, parseBefore(req.query.before)));
        return;
      }
      res.json(await store.messages.history(me, parseUserId(req.params.id), parseBefore(req.query.before)));
    }),
  );

  r.post(
    '/:id/messages',
    sendLimit,
    ah(async (req, res) => {
      // an admin switched private messages off: reading, deleting and unread counts still work
      if (!store.settings.switches.chat().dm) throw new ApiError(403, SWITCH_TEXT.dm);
      const me = currentUser(res)._id.toHexString();
      // blocked words are saved and sent as ***
      const text = store.settings.switches.words.mask(parseDmText(asPayload(req.body).text));
      // the reply box of the Support thread: the player's one message to the admins for now (POST /api/me/contact, kind 'other')
      // now one of the day's CONTACT_PER_DAY
      if (req.params.id === SUPPORT_ID) {
        if (currentUser(res).role === 'admin') throw new ApiError(403, 'You can only message friends');
        const sent = await store.support.contact(currentUser(res)._id, 'other', parseContactText(text));
        for (const l of sent.live) deliver(l.body, l.to);
        res.status(201).json({ message: sent.message });
        return;
      }
      const { message, live } = await store.messages.send(me, parseUserId(req.params.id), text);
      for (const l of live) deliver(l.body, l.to);
      res.status(201).json({ message });
    }),
  );

  r.post(
    '/:id/messages/read',
    ah(async (req, res) => {
      const me = currentUser(res)._id.toHexString();
      const live = req.params.id === SUPPORT_ID ? await store.support.markRead(me) : await store.messages.markRead(me, parseUserId(req.params.id));
      for (const l of live) onRead(l.body, l.to);
      res.status(204).end();
    }),
  );

  r.post(
    '/:id/messages/:messageId/delete',
    ah(async (req, res) => {
      const me = currentUser(res)._id.toHexString();
      const id = parseMessageId(req.params.messageId);
      const live = req.params.id === SUPPORT_ID ? await store.support.unsend(me, id) : await store.messages.unsend(me, parseUserId(req.params.id), id);
      for (const l of live) onDeleted(l.body, l.to);
      res.status(204).end();
    }),
  );

  return r;
}

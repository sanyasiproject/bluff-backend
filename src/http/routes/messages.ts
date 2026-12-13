import { Router } from 'express';
import type { Store } from '../../services/store.js';
import { SWITCH_TEXT } from '../../switches.js';
import type { DirectMessage, DmClearedEvent, DmDeletedEvent, DmReadEvent, SupportChatsResponse } from '../../types.js';
import { asPayload, parseBefore, parseDmText, parseMessageId, parseUserId } from '../../validate.js';
import { ApiError } from '../errors.js';
import { ah, currentUser, requireUser, userRateLimit } from '../middleware.js';

/** a saved message goes live to both people's open apps */
export type DeliverDm = (msg: DirectMessage) => void;

/** someone read a thread: both people's open apps hear it */
export type DmRead = (event: DmReadEvent) => void;

/** a sender deleted a message: both people's open apps drop it */
export type DmDeleted = (event: DmDeletedEvent) => void;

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
  r.get(
    '/support',
    ah(async (_req, res) => {
      const body: SupportChatsResponse = { chats: await store.messages.supportChats(currentUser(res)._id.toHexString()) };
      res.json(body);
    }),
  );

  r.get(
    '/:id/messages',
    ah(async (req, res) => {
      const me = currentUser(res)._id.toHexString();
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
      const msg = await store.messages.send(me, parseUserId(req.params.id), text);
      deliver(msg);
      res.status(201).json({ message: msg });
    }),
  );

  r.post(
    '/:id/messages/read',
    ah(async (req, res) => {
      const me = currentUser(res)._id.toHexString();
      const other = parseUserId(req.params.id);
      if ((await store.messages.markRead(me, other)) > 0) onRead({ reader: me, other });
      res.status(204).end();
    }),
  );

  r.post(
    '/:id/messages/:messageId/delete',
    ah(async (req, res) => {
      const me = currentUser(res)._id.toHexString();
      onDeleted(await store.messages.unsend(me, parseUserId(req.params.id), parseMessageId(req.params.messageId)));
      res.status(204).end();
    }),
  );

  return r;
}

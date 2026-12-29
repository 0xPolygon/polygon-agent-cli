import { z } from 'zod/v4';

import { errorMessage, parseBody, post } from './api.js';
import { addCardBody } from './cards.js';

const CardSchema = z.looseObject({
  id: z.string(),
  brand: z.string(),
  last4: z.string(),
  expMonth: z.number(),
  expYear: z.number(),
  default: z.boolean(),
  expired: z.boolean()
});
export type Card = z.infer<typeof CardSchema>;

const CardsReply = z.looseObject({
  cards: z.array(CardSchema),
  collect: z.looseObject({ vaultId: z.string(), environment: z.string() })
});
export type CollectConfig = z.infer<typeof CardsReply>['collect'];

const CardListReply = z.looseObject({ cards: z.array(CardSchema) });
const CardReply = z.looseObject({ card: CardSchema });
const TokenReply = z.looseObject({ accessToken: z.string(), expiresIn: z.number() });

export type CardsState =
  | { state: 'ready'; cards: Card[]; collect: CollectConfig }
  | { state: 'unavailable' };

const FALLBACK = 'Something went wrong. Try again.';

async function readJson(res: Response): Promise<unknown> {
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(errorMessage(data) ?? FALLBACK);
  return data;
}

/** 503 means this deployment doesn't take cards, so the tab stays hidden. */
export async function fetchCards(): Promise<CardsState> {
  const res = await fetch('/api/cards');
  if (res.status === 503) return { state: 'unavailable' };
  const { cards, collect } = parseBody(CardsReply, await readJson(res));
  return { state: 'ready', cards, collect };
}

/** A token that can only update cards, for the approval page's code field. */
export async function fetchCvcToken(url: string): Promise<string> {
  return (await post(url, {}, TokenReply)).accessToken;
}

export async function fetchCollectToken(): Promise<{ accessToken: string; expiresIn: number }> {
  return post('/api/cards/token', {}, TokenReply);
}

/** Tells the worker which card VGS now holds; it reads the details from VGS itself. */
export async function saveCard(cardId: string): Promise<Card> {
  return (await post('/api/cards', addCardBody(cardId), CardReply)).card;
}

export async function setDefaultCard(id: string): Promise<Card[]> {
  const res = await fetch(`/api/cards/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ default: true })
  });
  return parseBody(CardListReply, await readJson(res)).cards;
}

export async function removeCard(id: string): Promise<Card[]> {
  const res = await fetch(`/api/cards/${encodeURIComponent(id)}`, { method: 'DELETE' });
  return parseBody(CardListReply, await readJson(res)).cards;
}

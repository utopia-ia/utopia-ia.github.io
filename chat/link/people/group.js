// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Group state machine (plan §Sessions 9, data-model §Group, message.md
// group.change).
//
//   state  { v, chat_id, epoch, prev_state_hash, name, members: [card],
//            admins, creator, kids, parents: {child: [person_id]},
//            alone: {child: [person_id]} }
//   card   { person_id, ik_pub, roster_hash, name }
//   change { state, by, sig }   sig = IK_by over "…/group-change" || canon(state)
//
// A change carries the full new state. It applies only if epoch = current + 1
// and prev_state_hash is the hash of the current state, and it does exactly
// one kind of thing:
//
//   removal   members leave, an «alone» permission or a parent is withdrawn
//   admins    the admin list of the members who stay changes (v2: or perm,
//             approve or the link)
//   addition  members join, an «alone» permission or a parent is granted
//   rename    the group name changes (v2: or the description or the photo)
//   card      one member's own card changes (signed by that member)
//   exit      a member leaves on their own (signed by that member, below)
//
// Every kind but `card` is signed by an admin of the previous state (epoch 0:
// by the creator, who in a kids chat is a parent of every child); v2 lets
// members rename or add when the state's perm says so (below). A change that
// mixes kinds is refused, so a hostile admin cannot wrap an addition in a
// token removal to win.
//
// Competing changes for one epoch: removal > admins > addition > rename and
// card. Between removals, one that removes the other's signer wins; between
// admins changes, one that takes the other's signer out of the admins. Then the
// creator's, then one that sets no new link before one that does, then the
// lower state hash. A link id is 16 bytes its setter chooses: without that
// step an admin who sees herself demoted could answer with a link reset whose
// id she grinds until its hash is below the demotion's. The state hash never
// covers the signature, so re-signing the same change cannot change the
// outcome. Keep every valid change seen for an epoch and pick over all of them
// (pickWinner): the removal rule is not a total order, so picking pair by pair
// could split.
//
// Exit: any member may sign a change whose only effect is to remove
// themselves, with their link and their own «alone» and parent marks. When
// the signer is the last admin, the same change makes the successor admin:
// the creator if they stay, else the adult who stays with the lowest
// person_id. An exit ranks with rename and card, so it never knocks out a
// concurrent change of a higher kind; the leaver sends it again on the next
// epoch. The last member does not sign anything: the chat just ends for them.
//
// Kids chats: only the creator adds a child; afterwards only a parent of a
// child listed in the previous state changes that child's `parents` or
// `alone`, removes one of that child's parents from the chat, or takes one of
// them out of the admins while they stay: only a parent of the child demotes
// the child's parent. A kids chat carries no edits and no shared contacts
// (maySend refuses `edit` and `card` there, from everyone).
//
// What this module cannot see is left to the caller: that every added person
// accepted the invitation. A CHILD'S DEVICE MUST call checkAgainstPolicy (or
// pass { asChild } to verifyGenesis, verifyChange and settle) on every state
// it accepts: who is a parent and who may talk alone with the child is decided
// by the Central-signed policy, never by the chat's own fields.
//
// State v2 (002, message.md «002 additions») adds the group info and its
// settings:
//
//   desc     description (≤512, line breaks allowed) or null
//   photo?   the group photo, an attachment reference (message.js checkPhotoRef)
//   perm     { info, send, add }, each 'all' or 'admins'
//   approve  newcomers are added by an admin only
//   link?    { id, by }: the invite link and the admin who holds it
//
// Categories: perm, approve and link change as `admins` (and rank with it);
// name, desc and photo change as `rename`. Who signs: removal and admins, an
// admin; rename, an admin or any member when perm.info = 'all'; addition, an
// admin or any member when perm.add = 'all' and approve is off; card, that
// member. The link belongs to an admin: whoever sets it holds it, and it goes
// away in the same change that removes or demotes its holder. A kids chat
// keeps info and additions with its admins and has no link. A v1 state reads
// as v2 with perm { info: 'admins', send: 'all', add: 'admins' }, approve off,
// no description, photo or link: v1 chats keep their rules and may move to
// v2 with any change; a chat never goes back to v1.
//
// The photo is a blob, and a home keeps a blob 30 days: before then, one of
// those who may rename uploads the same image again and signs a rename that
// changes only `photo` (photoRefreshDay says who and when). Its thumbnail
// stays in the state, so a photo whose blob is gone still shows, small.
//
// A group.sync carries the changes a device holds for one epoch, eight at
// most and as many as fit MAX_CONTENT: encodeContent says 'length' when they
// do not, and the sender sends fewer. One change always fits (MAX_STATE). The
// order: the change the sender applied goes first; the rest follow in further
// group.sync messages.

import { LinkError, concat } from '../core/bytes.js';
import { canonicalBytes, canonicalJson } from '../core/canon.js';
import { sha256 } from '../core/primitives.js';
import { HASH_LEN, ID_LEN, L, checkDisplayName, nfc, checkPub, checkShownText, dec, enc, equalCT, exactKeys } from './common.js';
import { personId } from './identity.js';
import { checkPhotoRef } from './message.js';
import { mustVerify, sign } from './sig.js';

export const MAX_MEMBERS = 32;
export const MAX_NAME = 60;
export const MAX_MEMBER_NAME = 40;
export const MAX_DESC = 512;
/**
 * A state's canonical bytes at most. The widest state the other limits allow
 * (a kids chat of 16 adults and 16 children, every list full, the longest
 * names, a photo) is about 32 KB; the cap keeps any one change inside a
 * group.change and a group.sync, two at the cap side by side (review F1b C18).
 */
export const MAX_STATE = 48 * 1024;
export const RANK = Object.freeze({ none: 0, card: 1, rename: 1, exit: 1, addition: 2, admins: 3, removal: 4 });
export const PERMS = Object.freeze(['all', 'admins']);
/** What a v1 state allows, and what a new chat starts with. */
export const V1_PERM = Object.freeze({ info: 'admins', send: 'all', add: 'admins' });
/** Kinds perm.send = 'admins' keeps to admins (`pin` follows perm.info). */
// `timer` (disappearing messages, 2026-12-28) changes what everyone's next messages do: who may send decides it.
export const SEND_GATED = Object.freeze(['text', 'attach', 'card', 'elffuss', 'edit', 'typing', 'timer']);
/** Kinds a kids chat never carries, from anyone: edits and shared contacts (message.md «Kids chats»). */
const KIDS_REFUSED = Object.freeze(['edit', 'card']);
const ZERO_HASH = enc(new Uint8Array(HASH_LEN));
const KEYS_V1 = Object.freeze(['v', 'chat_id', 'epoch', 'prev_state_hash', 'name', 'members', 'admins', 'creator', 'kids', 'parents', 'alone']);
const KEYS_V2 = Object.freeze([...KEYS_V1, 'desc', 'perm', 'approve']);

// ---------------------------------------------------------------- shape

function sortedUnique(list, what) {
  if (!Array.isArray(list)) throw new LinkError('schema', `${what} must be a list`);
  for (let i = 0; i < list.length; i++) {
    dec(list[i], ID_LEN, what);
    if (i > 0 && !(list[i - 1] < list[i])) throw new LinkError('schema', `${what} must be sorted and unique`);
  }
  return list;
}

function checkName(n, max, what) {
  checkDisplayName(n, max, what);
}

function checkMap(m, what) {
  if (!m || typeof m !== 'object' || Array.isArray(m) || Object.getPrototypeOf(m) !== Object.prototype) throw new LinkError('schema', `${what} must be an object`);
  for (const [k, v] of Object.entries(m)) {
    dec(k, ID_LEN, what);
    sortedUnique(v, what);
  }
  return m;
}

/**
 * Check a state on its own: fields, sizes, cards bound to their keys, and
 * the membership rules that must hold at every epoch. Returns a view with
 * sets for quick lookups.
 */
export async function checkState(s) {
  if (s?.v === 2) exactKeys(s, KEYS_V2, ['photo', 'link']);
  else exactKeys(s, KEYS_V1);
  if (s.v !== 1 && s.v !== 2) throw new LinkError('schema', 'group state version');
  dec(s.chat_id, ID_LEN, 'chat_id');
  if (!Number.isSafeInteger(s.epoch) || s.epoch < 0) throw new LinkError('schema', 'epoch');
  dec(s.prev_state_hash, HASH_LEN, 'prev_state_hash');
  if (s.epoch === 0 && s.prev_state_hash !== ZERO_HASH) throw new LinkError('schema', 'epoch 0 has no previous state');
  if (s.name !== null) checkName(s.name, MAX_NAME, 'group name');
  if (!Array.isArray(s.members) || s.members.length < 1 || s.members.length > MAX_MEMBERS) throw new LinkError('schema', 'members');
  const members = new Map();
  let last = '';
  for (const c of s.members) {
    exactKeys(c, ['person_id', 'ik_pub', 'roster_hash', 'name']);
    if (!(last < c.person_id)) throw new LinkError('schema', 'members must be sorted by person_id and unique');
    last = c.person_id;
    const ik = checkPub(dec(c.ik_pub, 65, 'ik_pub'));
    if (!equalCT(dec(c.person_id, ID_LEN, 'person_id'), await personId(ik))) throw new LinkError('identity', 'member card: person_id does not match ik_pub');
    dec(c.roster_hash, HASH_LEN, 'roster_hash');
    checkName(c.name, MAX_MEMBER_NAME, 'member name');
    members.set(c.person_id, c);
  }
  sortedUnique(s.admins, 'admins');
  if (s.admins.length < 1) throw new LinkError('group', 'a group needs an admin');
  for (const a of s.admins) if (!members.has(a)) throw new LinkError('group', 'admins must be members');
  dec(s.creator, ID_LEN, 'creator');
  if (typeof s.kids !== 'boolean') throw new LinkError('schema', 'kids');
  checkMap(s.parents, 'parents');
  checkMap(s.alone, 'alone');
  const children = new Set(Object.keys(s.parents));
  if (!s.kids) {
    if (children.size || Object.keys(s.alone).length) throw new LinkError('group', 'children only in a kids chat');
  } else {
    if (!children.size) throw new LinkError('group', 'a kids chat lists its children');
    for (const c of children) {
      if (!members.has(c)) throw new LinkError('group', 'every child listed is a member');
      if (s.admins.includes(c)) throw new LinkError('group', 'a child is never an admin');
      const ps = s.parents[c];
      if (!ps.length) throw new LinkError('group', 'a child needs a parent');
      if (ps.some((p) => children.has(p))) throw new LinkError('group', 'a child is not a parent here');
    }
    for (const [c, list] of Object.entries(s.alone)) {
      if (!children.has(c)) throw new LinkError('group', '«alone» names a child of this chat');
      if (list.some((p) => children.has(p))) throw new LinkError('group', '«alone» lists adults');
    }
    // A parent of each child is present, unless every other adult may talk alone with that child.
    const adults = [...members.keys()].filter((p) => !children.has(p));
    for (const c of children) {
      const parentIn = s.parents[c].some((p) => members.has(p));
      const allAlone = adults.every((a) => (s.alone[c] ?? []).includes(a));
      if (!parentIn && !allAlone) throw new LinkError('group', 'a parent of each child must be in the chat');
    }
    // v1: children of one family per chat (the creator is a parent of each).
    for (const c of children) if (!s.parents[c].includes(s.creator)) throw new LinkError('group', 'kids chats are created by a parent of every child');
  }
  if (s.v === 2) checkSettings(s);
  if (canonicalBytes(s).length > MAX_STATE) throw new LinkError('length', 'group state too large');
  return { state: s, members, children };
}

function checkSettings(s) {
  if (s.desc !== null) checkShownText(s.desc, MAX_DESC, 'group description');
  if (s.photo !== undefined) checkPhotoRef(s.photo);
  exactKeys(s.perm, ['info', 'send', 'add']);
  for (const k of ['info', 'send', 'add']) if (!PERMS.includes(s.perm[k])) throw new LinkError('schema', `perm.${k}`);
  if (typeof s.approve !== 'boolean') throw new LinkError('schema', 'approve');
  if (s.link !== undefined) {
    exactKeys(s.link, ['id', 'by']);
    dec(s.link.id, ID_LEN, 'link id');
    dec(s.link.by, ID_LEN, 'link holder');
    if (!s.admins.includes(s.link.by)) throw new LinkError('group', 'the invite link belongs to an admin');
  }
  if (s.kids && (s.perm.info !== 'admins' || s.perm.add !== 'admins' || s.link !== undefined)) {
    throw new LinkError('group', 'a kids chat keeps info and additions with its admins and has no link');
  }
}

/** A state as v2: a v1 state with the rules v1 had. */
function view(s) {
  return s.v === 1 ? { ...s, desc: null, perm: V1_PERM, approve: false } : s;
}

/** perm, approve and link as they apply to a state (v1 included). */
export function settingsOf(state) {
  const v = view(state);
  return { perm: v.perm, approve: v.approve, link: v.link ?? null };
}

export async function stateHash(s) {
  return sha256(concat(L('group-state'), canonicalBytes(s)));
}

export async function changeHash(change) {
  return sha256(concat(L('group-change-hash'), canonicalBytes(change)));
}

function changeMessage(state) {
  return concat(L('group-change'), canonicalBytes(state));
}

// ---------------------------------------------------------------- building

/** Member card for a person (fields from their verified roster). */
export async function memberCard({ ikPub, rosterHash, name }) {
  return { person_id: enc(await personId(ikPub)), ik_pub: enc(checkPub(ikPub, 'IK')), roster_hash: enc(rosterHash), name };
}

export function sortCards(cards) {
  return [...cards].sort((a, b) => (a.person_id < b.person_id ? -1 : a.person_id > b.person_id ? 1 : 0));
}

/** Sign a state as `by` (person_id bytes or base64url). */
export async function signChange(ik, by, state) {
  await checkState(state);
  return { state, by: typeof by === 'string' ? by : enc(by), sig: enc(await sign(ik, changeMessage(state))) };
}

/** Epoch-0 state; `chatId` is 16 random bytes chosen by the creator. New chats are v2; `v: 1` builds the old shape. */
export async function genesis({ chatId, v = 2, name = null, desc = null, photo, perm = V1_PERM, approve = false, link, members, admins, creator, kids = false, parents = {}, alone = {} }) {
  const state = {
    v,
    chat_id: enc(chatId),
    epoch: 0,
    prev_state_hash: ZERO_HASH,
    name: name === null ? null : nfc(name),
    members: sortCards(members),
    admins: [...admins].sort(),
    creator,
    kids,
    parents,
    alone,
  };
  if (v === 2) {
    Object.assign(state, { desc: nfc(desc), perm: { ...perm }, approve });
    if (photo !== undefined) state.photo = photo;
    if (link !== undefined) state.link = link;
  }
  await checkState(state);
  return state;
}

/** Next state from the current one with `edit` applied to a copy. */
export async function nextState(current, edit) {
  const s = structuredClone(current);
  edit(s);
  // A name or description typed now is written in NFC; one already in the state stays byte for byte.
  if (typeof s.name === 'string' && s.name !== current.name) s.name = nfc(s.name);
  if (typeof s.desc === 'string' && s.desc !== current.desc) s.desc = nfc(s.desc);
  s.epoch = current.epoch + 1;
  s.prev_state_hash = enc(await stateHash(current));
  s.members = sortCards(s.members);
  s.admins = [...new Set(s.admins)].sort();
  await checkState(s);
  return s;
}

// ---------------------------------------------------------------- applying

function grants(map) {
  const out = new Set();
  for (const [c, list] of Object.entries(map)) for (const p of list) out.add(`${c}:${p}`);
  return out;
}

function lost(a, b) {
  for (const x of a) if (!b.has(x)) return true;
  return false;
}

function sameCard(a, b) {
  return a.ik_pub === b.ik_pub && a.roster_hash === b.roster_hash && a.name === b.name;
}

/** Same optional object (photo, link, perm), compared by canonical form. */
function same(a, b) {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

/**
 * What a change does relative to `prev`: { rank, kinds, added, removed, cards }.
 * `kinds` lists every kind it touches (a valid change has exactly one).
 */
export function classify(prev, next) {
  const P = view(prev);
  const N = view(next);
  const before = new Map(prev.members.map((m) => [m.person_id, m]));
  const after = new Map(next.members.map((m) => [m.person_id, m]));
  const added = [...after.keys()].filter((p) => !before.has(p));
  const removed = [...before.keys()].filter((p) => !after.has(p));
  const cards = [...after.keys()].filter((p) => before.has(p) && !sameCard(before.get(p), after.get(p)));
  const [a0, a1, p0, p1] = [grants(prev.alone), grants(next.alone), grants(prev.parents), grants(next.parents)];
  // The link of a holder who leaves goes with them: part of the removal, not a settings change.
  const linkLeaves = P.link !== undefined && N.link === undefined && removed.includes(P.link.by);
  const settings = !same(P.perm, N.perm) || P.approve !== N.approve || (!same(P.link, N.link) && !linkLeaves);
  const kinds = [];
  if (removed.length || lost(a0, a1) || lost(p0, p1)) kinds.push('removal');
  if (next.admins.join() !== prev.admins.filter((a) => after.has(a)).join() || settings) kinds.push('admins');
  if (added.length || lost(a1, a0) || lost(p1, p0)) kinds.push('addition');
  if (P.name !== N.name || P.desc !== N.desc || !same(P.photo, N.photo)) kinds.push('rename');
  if (cards.length) kinds.push('card');
  const rank = kinds.length ? Math.max(...kinds.map((k) => RANK[k])) : RANK.none;
  return { rank, kinds, added, removed, cards };
}

/** The admin who follows `by` when the last admin leaves: the creator if they stay, else the adult who stays with the lowest person_id (or null). */
export function successor(current, by) {
  const stay = current.members.map((m) => m.person_id).filter((p) => p !== by && !Object.prototype.hasOwnProperty.call(current.parents, p));
  if (stay.includes(current.creator)) return current.creator;
  return stay.length ? stay[0] : null; // members are sorted by person_id
}

const listOf = (map, k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : []);

/** Does `c` (classify(current, state)) only take `by` out, as an exit must? */
function isExit(current, state, by, c) {
  if (c.removed.length !== 1 || c.removed[0] !== by || c.added.length || c.cards.length) return false;
  if (c.kinds.some((k) => k !== 'removal' && k !== 'admins')) return false;
  // Only the signer's own marks go: as a child (its key) or as an adult (in a list).
  for (const field of ['parents', 'alone']) {
    const before = current[field];
    const after = state[field];
    for (const child of Object.keys(after)) if (child === by || !Object.prototype.hasOwnProperty.call(before, child)) return false;
    for (const child of Object.keys(before)) {
      if (child === by) continue;
      if (!sameList(listOf(before, child).filter((p) => p !== by), listOf(after, child))) return false;
    }
  }
  // Settings stay, except the signer's link, which leaves with them.
  const P = view(current);
  const N = view(state);
  if (!same(P.perm, N.perm) || P.approve !== N.approve) return false;
  if (!same(P.link, N.link) && !(P.link !== undefined && N.link === undefined && P.link.by === by)) return false;
  // The other admins stay; the last admin names the successor.
  const others = current.admins.filter((a) => a !== by);
  const want = others.length ? others : [successor(current, by)];
  return want[0] !== null && state.admins.join() === want.join();
}

/** classify, with a member's own exit told apart from a removal. */
export function classifyChange(current, change) {
  const c = classify(current, change.state);
  if (isExit(current, change.state, change.by, c)) return { ...c, kinds: ['exit'], rank: RANK.exit };
  return c;
}

/**
 * The child's device: is this state allowed by the Central-signed policy?
 * `policy` = { parents: [person_id], contacts: [{ person_id, alone }] }
 * (base64url ids). Every member is the child, a policy parent or an approved
 * contact; the chat's parents of the child are policy parents (at least one);
 * «alone» only for contacts the policy lets talk alone. Throws
 * LinkError('policy').
 */
export function checkAgainstPolicy(state, child, policy) {
  const me = typeof child === 'string' ? child : enc(child);
  if (!policy || !Array.isArray(policy.parents) || !Array.isArray(policy.contacts)) throw new LinkError('policy', 'no kids policy');
  if (state.kids !== true || !Object.prototype.hasOwnProperty.call(state.parents, me)) throw new LinkError('policy', 'not a kids chat for this child');
  const parents = new Set(policy.parents);
  const contacts = new Map(policy.contacts.map((c) => [c.person_id, c]));
  for (const m of state.members) {
    if (m.person_id !== me && !parents.has(m.person_id) && !contacts.has(m.person_id)) throw new LinkError('policy', 'a member is not approved for this child');
  }
  const ps = state.parents[me];
  if (!ps.length || ps.some((p) => !parents.has(p))) throw new LinkError('policy', 'the chat names a parent the policy does not');
  for (const p of state.alone[me] ?? []) {
    if (!parents.has(p) && contacts.get(p)?.alone !== true) throw new LinkError('policy', '«alone» for someone the policy does not allow');
  }
  return true;
}

/** Check an epoch-0 change (a new chat, or a join where the newcomer sees the state for the first time at epoch 0). */
export async function verifyGenesis(change, { asChild = null } = {}) {
  exactKeys(change, ['state', 'by', 'sig']);
  const { state, members } = await checkState(change.state);
  if (state.epoch !== 0) throw new LinkError('group', 'not a new chat');
  if (change.by !== state.creator) throw new LinkError('group', 'a new chat is signed by its creator');
  if (!state.admins.includes(state.creator)) throw new LinkError('group', 'the creator starts as an admin');
  if (state.link !== undefined && state.link.by !== change.by) throw new LinkError('group', 'a new link belongs to the admin who makes it');
  const card = members.get(change.by);
  await mustVerify(dec(card.ik_pub, 65), dec(change.sig, 64, 'sig'), changeMessage(state), 'group change');
  if (asChild) checkAgainstPolicy(state, asChild.personId, asChild.policy);
  return state;
}

function sameList(a, b) {
  return (a ?? []).join() === (b ?? []).join();
}

/** Who may sign a change of this kind, under the settings of the current state (see the header). */
function checkSigner(current, state, by, c, member) {
  if (!member) throw new LinkError('group', 'the signer is not a member');
  const { perm, approve, link } = settingsOf(current);
  const admin = current.admins.includes(by);
  const kind = c.kinds[0];
  if (kind === 'exit') {
    // Any member leaves on their own (isExit checked that it takes out only the signer).
  } else if (kind === 'card') {
    if (c.cards.length !== 1 || c.cards[0] !== by) throw new LinkError('group', 'only a member changes their own card');
  } else if (kind === 'rename') {
    if (!admin && perm.info !== 'all') throw new LinkError('group', 'only an admin changes the group info here');
  } else if (kind === 'addition') {
    if (!admin && (perm.add !== 'all' || approve)) throw new LinkError('group', 'only an admin adds people here');
  } else if (!admin) throw new LinkError('group', 'only an admin of the current state can change it');
  if (state.link !== undefined && !same(state.link, link) && state.link.by !== by) throw new LinkError('group', 'a new link belongs to the admin who makes it');
}

/** Kids rules that depend on who signs (see the header). */
function checkKidsSigner(current, state, by, removed) {
  for (const c of Object.keys(state.parents)) {
    if (!Object.prototype.hasOwnProperty.call(current.parents, c)) {
      if (by !== current.creator) throw new LinkError('group', 'only the creator adds a child');
      continue;
    }
    const was = current.parents[c];
    if ((!sameList(was, state.parents[c]) || !sameList(current.alone[c], state.alone[c])) && !was.includes(by)) {
      throw new LinkError('group', "only a parent of the child changes the child's parents or «alone»");
    }
    for (const p of removed) if (was.includes(p) && !was.includes(by)) throw new LinkError('group', "only a parent of the child removes the child's parent");
    // A parent who stays but loses admin could be shut out of the child's chat (perm.send = 'admins') for good.
    for (const p of current.admins) {
      if (was.includes(p) && !state.admins.includes(p) && !removed.includes(p) && !was.includes(by)) throw new LinkError('group', "only a parent of the child demotes the child's parent");
    }
  }
}

/**
 * Check `change` against the current state. Returns { state, rank, kinds,
 * added, removed, cards } or throws. Pure: the caller stores the result.
 * `asChild` = { personId, policy } on a child's device.
 */
export async function verifyChange(current, change, { asChild = null } = {}) {
  exactKeys(change, ['state', 'by', 'sig']);
  const cur = await checkState(current);
  const { state } = await checkState(change.state);
  if (state.chat_id !== current.chat_id) throw new LinkError('group', 'change for another chat');
  if (state.epoch !== current.epoch + 1) throw new LinkError('group', state.epoch <= current.epoch ? 'stale change' : 'change from the future');
  if (!equalCT(dec(state.prev_state_hash, HASH_LEN), await stateHash(current))) throw new LinkError('group', 'change does not follow the current state');
  if (state.v < current.v) throw new LinkError('group', 'a chat never goes back to v1');
  if (state.creator !== current.creator) throw new LinkError('group', 'the creator never changes');
  if (state.kids !== current.kids) throw new LinkError('group', 'a chat cannot become or stop being a kids chat');
  // A member who stays keeps its child or adult mark.
  for (const m of state.members) {
    if (cur.members.has(m.person_id) && (m.person_id in current.parents) !== (m.person_id in state.parents)) throw new LinkError('group', 'a member cannot change between child and adult');
  }
  const c = classifyChange(current, change);
  if (!c.kinds.length) throw new LinkError('group', 'empty change');
  if (c.kinds.length > 1) throw new LinkError('schema', `a change does one thing, not ${c.kinds.join(' + ')}`);
  checkSigner(current, state, change.by, c, cur.members.has(change.by));
  if (current.kids && c.kinds[0] !== 'exit') checkKidsSigner(current, state, change.by, c.removed);
  // The signer's key is the one the current state holds (a continuing member keeps its key: person_id = hash(ik_pub)).
  const card = cur.members.get(change.by);
  await mustVerify(dec(card.ik_pub, 65), dec(change.sig, 64, 'sig'), changeMessage(state), 'group change');
  if (asChild) checkAgainstPolicy(state, asChild.personId, asChild.policy);
  return { state, ...c };
}

/**
 * Among valid changes for the same epoch, the one every device keeps.
 * Each entry is a change that passed verifyChange against `current`; pass
 * every one seen for that epoch.
 */
export async function pickWinner(current, changes) {
  if (!changes.length) throw new LinkError('group', 'no change to pick');
  const scored = [];
  for (const ch of changes) {
    const c = classifyChange(current, ch);
    const newLink = ch.state.link !== undefined && !same(ch.state.link, current.link) ? 1 : 0;
    const demoted = new Set(current.admins.filter((a) => !ch.state.admins.includes(a)));
    scored.push({ ch, rank: c.rank, removed: new Set(c.removed), demoted, creator: ch.by === current.creator ? 1 : 0, newLink, h: await stateHash(ch.state), chH: await changeHash(ch) });
  }
  const top = Math.max(...scored.map((s) => s.rank));
  let pool = scored.filter((s) => s.rank === top);
  // A removal that removes the signer of another (and is not removed back by it)
  // beats it; so does an admins change that takes the signer of another out of
  // the admins. Otherwise an admin who sees herself demoted could answer with a
  // settings change whose hash she picks among the perm and approve values.
  const knocks = top === RANK.removal ? 'removed' : top === RANK.admins ? 'demoted' : null;
  if (knocks && pool.length > 1) {
    const beaten = (s) => pool.some((o) => o !== s && o[knocks].has(s.ch.by) && !s[knocks].has(o.ch.by));
    const unbeaten = pool.filter((s) => !beaten(s));
    if (unbeaten.length) pool = unbeaten;
  }
  // The creator's first; then one that sets no new link (its 16 free bytes could grind the hash); then the lower hash.
  pool.sort((a, b) => b.creator - a.creator || a.newLink - b.newLink || compareHash(a.h, b.h) || compareHash(a.chH, b.chH));
  return pool[0].ch;
}

function compareHash(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * A device that applied `applied` and then sees `other` for the same epoch.
 * `seen` = the other valid changes already held for that epoch. Returns
 * { keep: change, rollback: bool }: the same winner on every device.
 *
 * A CHILD'S DEVICE MUST check every state it accepts against the policy, the
 * one it keeps here included: it passes `asChild` = { personId, policy }, and
 * settle checks the winner with verifyChange(previous, winner, { asChild }).
 * When the winner fails, settle throws LinkError('policy') and the child's
 * device refuses the chat. It never falls back to another candidate: a child
 * that kept a state the rest of the chat does not would split from it.
 */
export async function settle(previous, applied, other, seen = [], { asChild = null } = {}) {
  await verifyChange(previous, other);
  const winner = await pickWinner(previous, [applied, other, ...seen]);
  if (asChild) await verifyChange(previous, winner, { asChild });
  return { keep: winner, rollback: winner !== applied };
}

/** Is `personIdB64` a member of the state? */
export function isMember(state, personIdB64) {
  return state.members.some((m) => m.person_id === personIdB64);
}

/** Days, from when a device first saw the current photo, of the turns to renew it: the home lets a blob go after 30. */
export const PHOTO_REFRESH_DAYS = Object.freeze({ first: 24, last: 29 });

/**
 * When `personIdB64` renews the group photo: the day, counted from when their
 * device first saw the current `photo`, on which it uploads the same image
 * again (a new blob, key and digest; the same thumbnail) and signs a rename
 * that changes only `photo`. Null when there is no photo or it is not their
 * turn to keep. Those who may rename take turns a day apart, admins first and
 * then, when perm.info is 'all', the other members, each in person_id order;
 * six turns, the last before the blob is gone. A device with a turn fetches
 * the image when it first sees the photo, so it has it to upload again. A
 * renewal seen ends everyone's wait (its photo is a new one), and pickWinner
 * settles two at once.
 */
export function photoRefreshDay(state, personIdB64) {
  if (state.photo === undefined) return null;
  const { perm } = settingsOf(state);
  const turns = [...state.admins, ...(perm.info === 'all' ? state.members.map((m) => m.person_id).filter((p) => !state.admins.includes(p)) : [])];
  const i = turns.indexOf(personIdB64);
  if (i < 0 || PHOTO_REFRESH_DAYS.first + i > PHOTO_REFRESH_DAYS.last) return null;
  return PHOTO_REFRESH_DAYS.first + i;
}

/** May `adult` talk to `child` in a chat with no parent of `child` present? */
export function mayTalkAlone(state, child, adult) {
  return (state.alone[child] ?? []).includes(adult);
}

/**
 * May member `personIdB64` send a message of `kind` in this group? The chat
 * drops what fails. perm.send = 'admins' keeps SEND_GATED kinds to admins;
 * a pin follows perm.info; reactions, receipts and deleting one's own
 * messages stay open to every member. A kids chat carries no edits and no
 * shared contacts: `edit` and `card` fail there, whoever sends them.
 */
export function maySend(state, personIdB64, kind) {
  if (!isMember(state, personIdB64)) return false;
  if (state.kids && KIDS_REFUSED.includes(kind)) return false;
  const { perm } = settingsOf(state);
  const admin = state.admins.includes(personIdB64);
  if (kind === 'pin') return admin || perm.info === 'all';
  if (SEND_GATED.includes(kind)) return admin || perm.send === 'all';
  return true;
}

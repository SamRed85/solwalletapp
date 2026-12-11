import { couponApi, entryApi, reductionApi, revealApi, slipApi } from './api'
import { lockUntil } from './timelock'
import {
  COUPON_KEY_MESSAGE, claimCanopySlipIx, claimIx, claimSlipIx, colorsBytes, computeBudgetIx, couponCapacity, couponCommitment, couponCount, couponKeyFromSignature, couponPda, eventPda,
  fetchEvent, fetchTotals, picksFromSystem, placeCanopySlipIx, placeSlipIx, PROGRAM_ID, refundCanopySlipIx, refundIx, refundSlipIx, revealCanopySlipIx, revealCouponIx,
  revealNonceFromInstruction, revealSlipIx, scoreCanopySlipIx, scoreSlipIx, sealCoupon,
  sendProgramTransaction, slipCommitment, systemFromPicks, unsealCoupon, vaultSchedule, walletCoupons
} from './program'
import { combinationCount } from '../utils/coupons.js'
import { pendingSlipAddress, publishedSlipPatch, slipFromArchive, slipIndexFromLogs, slipNumbered } from './slipStatus'
import { bottomProof, canopyChunk, hexToBytes, slipLeaf, slipMark, slipRevealLeaf, sparseProof } from './slipTree'
import { base58Decode, getTransaction, sendPayment, signMessageBytes, waitForConfirmation } from './solana'

// Payments are kept here until the backend has accepted the entry, so a closed tab or a
// failed request does not lose a paid coupon. The backend accepts payments up to 1 hour old.
export const PAYMENT_MAX_AGE_MS = 60 * 60 * 1000

const key = wallet => `sol.pendingPayments.${wallet}`

export function loadPending (wallet) {
  try {
    return JSON.parse(localStorage.getItem(key(wallet))) || []
  } catch {
    return []
  }
}

function savePending (wallet, list) {
  if (list.length) localStorage.setItem(key(wallet), JSON.stringify(list))
  else localStorage.removeItem(key(wallet))
}

export function removePending (wallet, signature) {
  savePending(wallet, loadPending(wallet).filter(p => p.signature !== signature))
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const hexBytes = bytes => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')

function leavesOf (entries) {
  const leaves = []
  const sorted = [...(entries || [])].sort((a, b) => a.index - b.index)
  for (let index = 0; index < sorted.length; index += 1) {
    const row = sorted[index]
    if (row.index !== index) throw new Error('The coupon list is still catching up. Nothing was paid; please submit again.')
    leaves.push(slipLeaf(row.index, row.owner, row.combinations, row.commitment))
  }
  return leaves
}

// The archive can lag behind a coupon this wallet just signed. Fill that gap from
// the local record. A wrong leaf makes the program reject the proof and nothing is paid.
function leavesForIndex (archiveEntries, index, wallet, eventId) {
  const known = new Map()
  for (const row of archiveEntries || []) known.set(row.index, row)
  for (const row of loadChainCoupons(wallet)) {
    if (row.slip && row.eventId === eventId && Number.isInteger(row.index) && !known.has(row.index)) {
      known.set(row.index, { index: row.index, owner: wallet, combinations: row.combinations, commitment: row.commitment })
    }
  }
  const rows = []
  for (let cursor = 0; cursor < index; cursor += 1) {
    const row = known.get(cursor)
    if (!row) throw new Error('The coupon list is still catching up. Nothing was paid; please submit again.')
    rows.push(row)
  }
  return leavesOf(rows)
}

function markedNodes (rows, count) {
  const nodes = Array.from({ length: count }, () => null)
  for (const row of rows || []) nodes[row.index] = slipMark()
  return nodes
}

async function slipProofs (eventAddress) {
  const archive = await slipApi.get(eventAddress)
  const leaves = leavesOf(archive.entries)
  const reveals = Array.from({ length: leaves.length }, () => null)
  for (const row of archive.reveals || []) {
    reveals[row.index] = slipRevealLeaf(row.index, row.owner, row.combinations, row.commitment, hexToBytes(row.picks), row.colors || '')
  }
  const taken = [...(archive.claims || []), ...(archive.refunds || [])]
  return { archive, leaves, reveals, claimed: markedNodes(taken, leaves.length) }
}

// The leaves of one chunk of an event with a canopy. A proof there stays inside the chunk,
// so the rest of the event is not loaded. Every coupon placed in the chunk has to be in
// the list, or the proof folds to a node the program does not have.
async function chunkProofs (eventAddress, index, state) {
  const { from, to } = canopyChunk(index, state.canopy)
  const archive = await slipApi.range(eventAddress, from, to)
  const leaves = new Map()
  for (const row of archive.entries || []) leaves.set(row.index, slipLeaf(row.index, row.owner, row.combinations, row.commitment))
  if (leaves.size < Math.min(state.couponCount, to) - from) {
    throw new Error('The coupon list is still catching up. Try again in a minute.')
  }
  const reveals = new Map()
  for (const row of archive.reveals || []) {
    reveals.set(row.index, slipRevealLeaf(row.index, row.owner, row.combinations, row.commitment, hexToBytes(row.picks), row.colors || ''))
  }
  return { archive, leaves, reveals }
}

// Recounting the kept rows of a colored coupon can pass the default 200,000 compute units.
// A coupon with no colors stays far below it and sends no limit.
const colorBudget = colors => colors?.length ? [computeBudgetIx(400_000)] : []

export async function paymentMemo (eventId, system) {
  const canonical = `${eventId}\n${system.join(',')}`
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  const hex = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return `sol-entry-v1:${hex}`
}

// The RPC node used by the backend can lag a few seconds behind the one that confirmed the payment.
async function submitWithRetry (eventId, system, signature) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await entryApi.create(eventId, system, signature)
    } catch (error) {
      if (attempt >= 5 || !/not found or not (?:confirmed|finalized)|rate limit/i.test(error.message)) throw error
      await sleep(2000 * attempt)
    }
  }
}

const chainKey = wallet => `sol.chainCoupons.${wallet}`

function readChain (wallet) {
  try {
    const saved = JSON.parse(localStorage.getItem(chainKey(wallet))) || []
    return Array.isArray(saved) ? saved : []
  } catch {
    return []
  }
}

function writeChain (wallet, list) {
  if (list.length) localStorage.setItem(chainKey(wallet), JSON.stringify(list))
  else localStorage.removeItem(chainKey(wallet))
}

const couponText = value => value == null ? '' : String(value)
const couponNum = value => value ? String(value) : ''
const couponFlag = value => value ? '1' : '0'

function couponChanged (left, right) {
  const fields = ['signature', 'programId', 'eventId', 'eventTitle', 'admin', 'address', 'revealNonce', 'commitment', 'armError']
  if (fields.some(field => couponText(left[field]) !== couponText(right[field]))) return true
  const numbers = ['nonce', 'index', 'combinations', 'lamports', 'placedAt']
  if (numbers.some(field => couponNum(left[field]) !== couponNum(right[field]))) return true
  if (['slip', 'revealed', 'claimed', 'refunded'].some(field => couponFlag(left[field]) !== couponFlag(right[field]))) return true
  return JSON.stringify(left.system || []) !== JSON.stringify(right.system || [])
    || JSON.stringify(left.colors || []) !== JSON.stringify(right.colors || [])
}

// The server copy is the one another device will see. Picks already stored there stay,
// and a coupon only moves forward: revealed, claimed, or refunded.
function mergeCoupon (remote, local) {
  const next = { ...remote, ...local }
  if (remote.system?.length) {
    next.system = remote.system
    if (remote.revealNonce) next.revealNonce = remote.revealNonce
    if (remote.colors?.length) next.colors = remote.colors
  }
  if (!next.signature) next.signature = remote.signature
  if (!next.eventId) next.eventId = remote.eventId
  if (!next.eventTitle) next.eventTitle = remote.eventTitle
  if (!next.admin) next.admin = remote.admin
  if (!next.commitment) next.commitment = remote.commitment
  if (!next.nonce) next.nonce = remote.nonce
  if (!next.index) next.index = remote.index
  if (!next.combinations) next.combinations = remote.combinations
  if (!next.lamports) next.lamports = remote.lamports
  if (remote.placedAt > 0 && (!next.placedAt || next.placedAt > remote.placedAt)) next.placedAt = remote.placedAt
  next.revealed = !!(next.revealed || remote.revealed)
  next.claimed = !!(next.claimed || remote.claimed)
  next.refunded = !!(next.refunded || remote.refunded)
  next.slip = !!(next.slip || remote.slip)
  if (remote.address) next.address = remote.address
  return next
}

function pushCoupons (coupons) {
  const batches = []
  for (let start = 0; start < coupons.length; start += 50) batches.push(coupons.slice(start, start + 50))
  return batches.reduce((chain, batch) => chain.then(() => couponApi.saveMany(batch)), Promise.resolve())
}

function publishCouponDiff (previous, list) {
  const before = new Map(previous.map(coupon => [couponId(coupon), coupon]))
  const afterIds = new Set()
  const changed = []
  for (const coupon of list) {
    const id = couponId(coupon)
    afterIds.add(id)
    const prior = before.get(id)
    if (!prior || couponChanged(prior, coupon)) changed.push(coupon)
  }
  if (changed.length) pushCoupons(changed).catch(() => {})
  for (const id of before.keys()) {
    if (!afterIds.has(id)) couponApi.remove(id).catch(() => {})
  }
}

export function loadChainCoupons (wallet) {
  try {
    const saved = readChain(wallet)
    const current = saved.filter(coupon => coupon.programId === PROGRAM_ID)
    if (current.length !== saved.length) saveChainCoupons(wallet, current)
    return current
  } catch {
    return []
  }
}

function saveChainCoupons (wallet, list) {
  const previous = readChain(wallet)
  writeChain(wallet, list)
  publishCouponDiff(previous, list)
}

// Loads this wallet's coupons from the server and uploads any that exist only in this browser.
export async function pullChainCoupons (wallet) {
  let remote = []
  try {
    remote = await couponApi.list()
  } catch {
    return
  }
  if (!Array.isArray(remote)) return
  const local = loadChainCoupons(wallet)
  const remoteById = new Map(remote.map(coupon => [couponId(coupon), coupon]))
  const merged = []
  const seen = new Set()
  const upload = []
  for (const coupon of local) {
    const id = couponId(coupon)
    seen.add(id)
    const have = remoteById.get(id)
    const next = have ? mergeCoupon(have, coupon) : coupon
    merged.push(next)
    if (!have || couponChanged(have, next)) upload.push(next)
  }
  for (const coupon of remote) {
    if (seen.has(couponId(coupon))) continue
    merged.push(coupon)
  }
  writeChain(wallet, merged)
  if (upload.length) await pushCoupons(upload).catch(() => {})
}

// Coupons are identified by their on-chain address; the entry signature is only known for
// coupons placed in this browser.
export const couponId = coupon => coupon.address || couponPda(eventPda(coupon.admin, coupon.nonce), coupon.index)

function rememberCoupon (wallet, coupon) {
  const id = couponId(coupon)
  saveChainCoupons(wallet, [...loadChainCoupons(wallet).filter(saved => couponId(saved) !== id), coupon])
}

const keyCacheName = wallet => `sol.couponKey.${wallet}`

// The key is derived from a deterministic wallet signature, so it can be recreated on any
// device. It is kept for this browser session only.
export async function couponKey (wallet) {
  const cached = sessionStorage.getItem(keyCacheName(wallet))
  if (cached) return Uint8Array.from(atob(cached), char => char.charCodeAt(0))
  const key = couponKeyFromSignature(await signMessageBytes(COUPON_KEY_MESSAGE(wallet)))
  sessionStorage.setItem(keyCacheName(wallet), btoa(String.fromCharCode(...key)))
  return key
}

// Stored with the coupon and in the time lock. Sign bits are a decimal string so JSON keeps them exact.
const savedColors = colors => colors.map(color => ({ signs: color.signs.toString(), min: color.min, max: color.max, ...(color.id ? { id: color.id } : {}) }))

function assertCouponAllowed ({ minRows, maxCoupons, count }, combinations) {
  if (combinations < minRows) {
    throw new Error(`This event requires at least ${minRows.toLocaleString()} rows on a coupon`)
  }
  if (count >= maxCoupons) {
    throw new Error(`This event is full at ${maxCoupons.toLocaleString()} coupons`)
  }
}

// A colored coupon is one slip over the whole frame. `combinations` is the kept rows, which
// the program recounts from the colors at reveal, score and claim.
export async function placeOnChain ({ config, wallet, event, system, combinations, colors = [], onStep = () => {} }) {
  onStep('sign')
  const admin = event.chain.admin
  const nonce = event.chain.nonce
  const eventAddress = eventPda(admin, nonce)
  const capacity = await couponCapacity(config.solanaRpcUrl, eventAddress)
  assertCouponAllowed(capacity, combinations)
  const index = capacity.count
  const picks = picksFromSystem(system)
  const revealNonce = crypto.getRandomValues(new BigUint64Array(1))[0]
  const commitment = slipCommitment(wallet, picks, revealNonce, colorsBytes(colors))
  if (!colors.length) {
    const key = await couponKey(wallet)
    const sealed = sealCoupon(key, commitment, picks, revealNonce)
    if (!unsealCoupon(key, { owner: wallet, commitment, sealed })) throw new Error('The coupon backup could not be verified')
  }
  const { signature, lastValidBlockHeight } = await sendSlip({
    config, wallet, admin, nonce, capacity, commitment, combinations,
    leaves: async () => {
      const archive = await slipApi.get(eventAddress).catch(() => ({ entries: [] }))
      const leaves = leavesOf(archive.entries || [])
      if (leaves.length !== index) throw new Error('The coupon list is still catching up. Nothing was paid; please submit again.')
      return leaves
    }
  })
  const coupon = {
    signature, programId: PROGRAM_ID, eventId: event.id, eventTitle: event.title, admin, nonce, index, slip: true,
    address: capacity.canopy ? pendingSlipAddress(eventAddress, hexBytes(commitment)) : `slip:${eventAddress}:${index}`,
    revealNonce: revealNonce.toString(), commitment: hexBytes(commitment),
    system, combinations, lamports: event.couponPriceLamports * combinations, placedAt: Date.now(), revealed: false,
    ...(colors.length ? { colors: savedColors(colors) } : {})
  }
  return settleSlip({ config, wallet, event, eventAddress, capacity, coupon, lastValidBlockHeight, onStep })
}

// An event with a canopy numbers the coupon itself and takes no proof. An older event
// needs the leaves of every coupon before this one.
async function sendSlip ({ config, wallet, admin, nonce, capacity, commitment, combinations, leaves }) {
  try {
    const instruction = capacity.canopy
      ? placeCanopySlipIx({ player: wallet, admin, nonce, commitment, combinations })
      : placeSlipIx({ player: wallet, admin, nonce, commitment, combinations, proof: sparseProof(await leaves(), capacity.count) })
    return await sendProgramTransaction(config.solanaRpcUrl, wallet, [instruction])
  } catch (error) {
    if (/already in use/i.test(error.message)) {
      throw new Error('Another player took this coupon number at the same moment. Nothing was paid; please submit again.', { cause: error })
    }
    throw error
  }
}

// Saves a signed coupon, waits for it to confirm, and arms its automatic reveal.
async function settleSlip ({ config, wallet, event, eventAddress, capacity, coupon, lastValidBlockHeight, onStep }) {
  rememberCoupon(wallet, coupon)
  onStep('confirm')
  let numbered = true
  try {
    await waitForConfirmation(config.solanaRpcUrl, coupon.signature, lastValidBlockHeight)
    if (capacity.canopy) numbered = await confirmSlipNumber({ config, wallet, coupon, eventAddress })
    await slipApi.ingest(coupon.signature).catch(() => {})
  } catch (error) {
    if (/No SOL was sent|failed on chain/.test(error.message)) {
      saveChainCoupons(wallet, loadChainCoupons(wallet).filter(item => item.signature !== coupon.signature))
    }
    throw error
  }
  onStep('schedule')
  try {
    if (!numbered) throw new Error('the coupon number could not be read yet')
    const { deadline, revealDeadline } = vaultSchedule(event)
    await armWithRetry({ wallet, coupon, deadline, revealDeadline })
  } catch (error) {
    // Not final: the background check arms it again on its next pass, with no signature.
    coupon.armError = error.message
    rememberCoupon(wallet, coupon)
  }
  window.dispatchEvent(new Event(COUPON_PLACED))
  return coupon
}

const ARM_TRIES = 4

// The server arms a reveal only for a coupon its own archive has. Its Solana node can be a
// few seconds behind the one that confirmed the coupon, so the coupon is sent to the archive
// and the save is tried again before the page reports it as not saved.
async function armWithRetry ({ wallet, coupon, deadline, revealDeadline }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await armCouponReveal({ wallet, coupon, deadline, revealDeadline })
      return
    } catch (error) {
      if (attempt >= ARM_TRIES || !/archive|could not be read|rate limit|network|timeout/i.test(error.message)) throw error
      await sleep(2000 * attempt)
      if (coupon.signature) await slipApi.ingest(coupon.signature).catch(() => {})
    }
  }
}

// On an event with a canopy the program numbers the coupon when the transaction lands.
// The number read before signing is a guess: another player can sign at the same moment.
// The confirmed transaction logs the real one.
async function confirmSlipNumber ({ config, wallet, coupon, eventAddress }) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const tx = await getTransaction(config.solanaRpcUrl, coupon.signature).catch(() => null)
    const index = slipIndexFromLogs(tx?.meta?.logMessages, eventAddress, wallet, coupon.commitment)
    if (index != null) {
      Object.assign(coupon, numberSlip(wallet, coupon, eventAddress, index))
      return true
    }
    await sleep(1500)
  }
  return false
}

// Moves a coupon saved under its commitment to the number the chain gave it.
// Its picks and nonce stay with it.
function numberSlip (wallet, coupon, eventAddress, index) {
  const old = couponId(coupon)
  const next = { ...coupon, index, address: `slip:${eventAddress}:${index}` }
  saveChainCoupons(wallet, [...loadChainCoupons(wallet).filter(saved => couponId(saved) !== old && couponId(saved) !== next.address), next])
  return next
}

// A tab closed before its coupon confirmed leaves the coupon without a number.
// The archive has it once the transaction is read.
function numberPendingSlips (wallet, eventAddress, archive) {
  const waiting = loadChainCoupons(wallet).filter(saved => saved.slip && !slipNumbered(saved) && String(saved.address).startsWith(`slip:${eventAddress}:`))
  for (const coupon of waiting) {
    const row = (archive.entries || []).find(entry => entry.owner === wallet && entry.commitment === coupon.commitment)
    if (row) numberSlip(wallet, coupon, eventAddress, Number(row.index))
  }
}

const NOT_NUMBERED = 'This coupon is still waiting for its number. Open My Coupons again in a minute.'

// Places one piece of a reduction that was sealed before the first signature.
// The same commitment is reused on resume, and a piece already in this browser is not paid again.
async function placePreparedSlip ({ config, wallet, event, system, combinations, revealNonce, commitment, onStep = () => {} }) {
  onStep('sign')
  const admin = event.chain.admin
  const nonce = event.chain.nonce
  const eventAddress = eventPda(admin, nonce)
  const capacity = await couponCapacity(config.solanaRpcUrl, eventAddress)
  assertCouponAllowed(capacity, combinations)
  const index = capacity.count
  const commitmentBytes = commitment instanceof Uint8Array ? commitment : hexToBytes(commitment)
  const { signature, lastValidBlockHeight } = await sendSlip({
    config, wallet, admin, nonce, capacity, commitment: commitmentBytes, combinations,
    leaves: async () => {
      const archive = await slipApi.get(eventAddress).catch(() => ({ entries: [] }))
      return leavesForIndex(archive.entries || [], index, wallet, event.id)
    }
  })
  const coupon = {
    signature, programId: PROGRAM_ID, eventId: event.id, eventTitle: event.title, admin, nonce, index, slip: true,
    address: capacity.canopy ? pendingSlipAddress(eventAddress, hexBytes(commitmentBytes)) : `slip:${eventAddress}:${index}`,
    revealNonce: revealNonce.toString(), commitment: hexBytes(commitmentBytes),
    system, combinations, lamports: event.couponPriceLamports * combinations, placedAt: Date.now(), revealed: false
  }
  return settleSlip({ config, wallet, event, eventAddress, capacity, coupon, lastValidBlockHeight, onStep })
}

function sealPiece (wallet, key, system) {
  const picks = picksFromSystem(system)
  const revealNonce = crypto.getRandomValues(new BigUint64Array(1))[0]
  const commitment = couponCommitment(wallet, picks, revealNonce)
  const sealed = sealCoupon(key, commitment, picks, revealNonce)
  if (!unsealCoupon(key, { owner: wallet, commitment, sealed })) throw new Error('The coupon backup could not be verified')
  const combinations = combinationCount(system)
  if (combinations < 1) throw new Error('A coupon in this reduction has no rows')
  return {
    system, picks, revealNonce, commitment, sealed, combinations,
    stored: { commitment: hexBytes(commitment), sealed: hexBytes(sealed), combinations }
  }
}

function openPiece (wallet, key, piece, gameCount) {
  const commitment = hexToBytes(piece.commitment)
  const sealed = hexToBytes(piece.sealed)
  const opened = unsealCoupon(key, { owner: wallet, commitment, sealed })
  if (!opened) throw new Error('This reduction could not be opened with this wallet')
  return {
    picks: opened.picks,
    revealNonce: opened.revealNonce,
    commitment,
    system: systemFromPicks(opened.picks, gameCount),
    combinations: piece.combinations
  }
}

// Saves the sealed pieces, then asks for one signature per coupon. A later call with the
// same group continues at the first piece that is not signed yet.
export async function placeReduction ({ config, wallet, event, pieces, group, onStep = () => {}, onProgress = () => {} }) {
  const key = await couponKey(wallet)
  let saved = group
  let prepared = null
  if (!saved) {
    prepared = pieces.map(system => sealPiece(wallet, key, system))
    saved = await reductionApi.create(event.id, prepared.map(piece => piece.stored))
  }
  const total = saved.pieces.length
  let signed = saved.pieces.filter(piece => piece.status === 'signed').length
  for (let index = 0; index < total; index += 1) {
    const piece = saved.pieces[index]
    onProgress(signed, total)
    if (piece.status === 'signed') continue
    const local = loadChainCoupons(wallet).find(coupon => coupon.commitment === piece.commitment && coupon.eventId === event.id && coupon.signature)
    if (local) {
      saved = await reductionApi.mark(saved.id, index, local.signature, local.index)
      signed += 1
      continue
    }
    const opened = prepared
      ? prepared[index]
      : openPiece(wallet, key, piece, event.gameCount)
    if (combinationCount(opened.system) !== piece.combinations) throw new Error('A saved coupon does not match its row count')
    let placed
    try {
      placed = await placePreparedSlip({
        config, wallet, event, system: opened.system, combinations: opened.combinations,
        revealNonce: opened.revealNonce, commitment: opened.commitment, onStep
      })
    } catch (error) {
      error.placed = signed
      error.group = saved
      throw error
    }
    try {
      saved = await reductionApi.mark(saved.id, index, placed.signature, placed.index)
    } catch (error) {
      error.placed = signed + 1
      error.group = saved
      throw error
    }
    signed += 1
  }
  onProgress(signed, total)
  return saved
}

const armedKey = wallet => `sol.revealArmed.v2.${wallet}`

export function loadArmed (wallet) {
  try {
    return JSON.parse(localStorage.getItem(armedKey(wallet))) || []
  } catch {
    return []
  }
}

function rememberArmed (wallet, address) {
  const list = loadArmed(wallet).filter(item => item !== address)
  list.push(address)
  localStorage.setItem(armedKey(wallet), JSON.stringify(list.slice(-200)))
}

// Time-locks the committed picks until entries close. No second signature: after the deadline
// the keeper publishes them, and the program rejects anything that misses the commitment.
export async function armCouponReveal ({ wallet, coupon, deadline, revealDeadline }) {
  if (!slipNumbered(coupon)) throw new Error(NOT_NUMBERED)
  if (loadArmed(wallet).includes(coupon.address)) return
  if (Math.floor(Date.now() / 1000) >= revealDeadline) throw new Error('The reveal window has closed')
  if (!coupon.system || coupon.revealNonce == null) throw new Error('This browser does not have the picks for that coupon')
  const payload = new TextEncoder().encode(JSON.stringify({
    revealNonce: coupon.revealNonce.toString(),
    picks: [...picksFromSystem(coupon.system)],
    ...(coupon.colors?.length ? { colors: coupon.colors } : {})
  }))
  await revealApi.arm(coupon.address, await lockUntil(payload, deadline))
  rememberArmed(wallet, coupon.address)
}

// True when this call saved the time-locked picks of a coupon that was not armed before.
// A coupon that is already armed, or that cannot be armed from this browser, returns false.
async function armQuietly (wallet, coupon, state) {
  if (loadArmed(wallet).includes(coupon.address) || !coupon.system?.length || coupon.revealNonce == null) return false
  try {
    if (coupon.signature) await slipApi.ingest(coupon.signature).catch(() => {})
    await armCouponReveal({ wallet, coupon, deadline: state.deadline, revealDeadline: state.revealDeadline })
  } catch {
    return false
  }
  if (coupon.armError) patchCoupon(wallet, coupon, { armError: '' })
  return true
}

export const COUPON_PLACED = 'sol:coupon-placed'
export const COUPONS_REVEALED = 'sol:coupons-revealed'
const REVEALS_PER_TRANSACTION = 6

// Backup for coupons the keeper has not published. The owner signs these in the browser.
// Returns how many were revealed, which coupons were due, and the next entry deadline.
export async function autoRevealCoupons ({ config, wallet, events, skip = new Set(), lagSeconds = 0 }) {
  const rpcUrl = config.solanaRpcUrl
  const unrevealed = (await walletCoupons(rpcUrl, wallet)).filter(coupon => !coupon.revealed && !skip.has(coupon.address))
  const states = new Map()
  for (const address of new Set(unrevealed.map(coupon => coupon.event))) {
    states.set(address, await fetchEvent(rpcUrl, address))
  }
  const now = Math.floor(Date.now() / 1000)
  const open = unrevealed.filter(coupon => states.get(coupon.event).status === 'open')
  const due = open.filter(coupon => states.get(coupon.event).deadline + lagSeconds <= now && now < states.get(coupon.event).revealDeadline)
  const upcoming = open.map(coupon => states.get(coupon.event).deadline + lagSeconds).filter(deadline => deadline > now)
  const result = { revealed: 0, armed: 0, due: due.map(coupon => coupon.address), nextDeadline: upcoming.length ? Math.min(...upcoming) : null }
  if (await syncPublishedSlips(wallet)) window.dispatchEvent(new Event(COUPONS_REVEALED))
  const slipStates = new Map()
  for (const coupon of loadChainCoupons(wallet).filter(item => item.slip && slipNumbered(item) && !item.revealed && !skip.has(item.address))) {
    const address = eventPda(coupon.admin, coupon.nonce)
    if (!slipStates.has(address)) slipStates.set(address, await fetchEvent(rpcUrl, address))
    const state = slipStates.get(address)
    if (state.status !== 'open' || now >= state.revealDeadline) continue
    // A coupon whose time-locked picks never reached the server is saved now. This needs no
    // signature and also works after entries close: the keeper then publishes it at once.
    if (await armQuietly(wallet, coupon, state)) {
      result.armed += 1
      continue
    }
    if (state.deadline + lagSeconds <= now) {
      await revealOnChain({ config, wallet, coupon })
      result.revealed += 1
    }
  }
  if (!due.length) return result

  try {
    const savedById = () => new Map(loadChainCoupons(wallet).map(saved => [couponId(saved), saved]))
    let saved = savedById()
    const missing = due.filter(coupon => !backupMatches(wallet, saved.get(coupon.address), coupon))
    if (missing.length && events) {
      await recoverFromChain({ wallet, onChain: missing, events })
      saved = savedById()
    }
    const ready = due.map(coupon => saved.get(coupon.address)).filter((local, i) => backupMatches(wallet, local, due[i]))
    for (let start = 0; start < ready.length; start += REVEALS_PER_TRANSACTION) {
      const batch = ready.slice(start, start + REVEALS_PER_TRANSACTION)
      const { signature, lastValidBlockHeight } = await sendProgramTransaction(rpcUrl, wallet, batch.map(local => revealCouponIx({
        player: wallet, admin: local.admin, nonce: local.nonce, index: local.index,
        picks: picksFromSystem(local.system), revealNonce: BigInt(local.revealNonce)
      })))
      await waitForConfirmation(rpcUrl, signature, lastValidBlockHeight)
      for (const local of batch) patchCoupon(wallet, local, { revealed: true })
      result.revealed += batch.length
      window.dispatchEvent(new Event(COUPONS_REVEALED))
    }
  } catch (error) {
    error.due = result.due
    throw error
  }
  return result
}

function patchCoupon (wallet, coupon, patch) {
  const id = couponId(coupon)
  saveChainCoupons(wallet, loadChainCoupons(wallet).map(saved => couponId(saved) === id ? { ...saved, ...patch } : saved))
}

function colorsFromHex (hex) {
  const raw = hexToBytes(hex)
  if (!raw.length || raw.length % 10 !== 0 || raw.length / 10 > 4) return []
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const colors = []
  for (let at = 0; at < raw.length; at += 10) {
    colors.push({ signs: view.getBigUint64(at, true).toString(), min: raw[at + 8], max: raw[at + 9] })
  }
  return colors
}

function withPublishedPicks (coupon) {
  if (!coupon?.picksHex) return coupon
  const picks = hexToBytes(coupon.picksHex)
  const next = { ...coupon, system: systemFromPicks(picks, picks.length), revealed: true }
  delete next.picksHex
  if (coupon.colorsHex) {
    const colors = colorsFromHex(coupon.colorsHex)
    if (colors.length) next.colors = colors
  }
  delete next.colorsHex
  return next
}

// Pulls this wallet's slips out of the server archive. Coupons saved with the wallet
// already include their picks. The archive fills slips that were published without one.
export async function adoptArchiveSlips (wallet, events) {
  let adopted = 0
  for (const event of events || []) {
    if (!event?.chain?.admin || event.chain.nonce == null) continue
    const address = event.chain.address || eventPda(event.chain.admin, event.chain.nonce)
    let archive
    try {
      archive = await slipApi.mine(address, wallet)
    } catch {
      continue
    }
    numberPendingSlips(wallet, address, archive)
    const claimed = new Set((archive.claims || []).map(row => Number(row.index)))
    const refunded = new Set((archive.refunds || []).map(row => Number(row.index)))
    const reveals = new Map((archive.reveals || []).filter(row => row.owner === wallet).map(row => [Number(row.index), row]))
    const known = new Set(loadChainCoupons(wallet).map(couponId))
    for (const row of archive.entries || []) {
      const built = slipFromArchive({
        wallet,
        event: { id: event.id, title: event.title, admin: event.chain.admin, nonce: event.chain.nonce },
        address,
        row,
        reveal: reveals.get(Number(row.index)),
        claimed: claimed.has(Number(row.index)),
        refunded: refunded.has(Number(row.index))
      })
      if (!built) continue
      const coupon = { programId: PROGRAM_ID, placedAt: 0, lamports: Number(event.couponPriceLamports || 0) * built.combinations, ...withPublishedPicks(built) }
      const existing = loadChainCoupons(wallet).find(saved => couponId(saved) === coupon.address)
      if (!existing) {
        if (known.has(coupon.address)) continue
        rememberCoupon(wallet, coupon)
        adopted += 1
        continue
      }
      const patch = {}
      if (coupon.revealed && !existing.system?.length && coupon.system) {
        patch.system = coupon.system
        patch.revealed = true
        if (coupon.colors) patch.colors = coupon.colors
      }
      if (coupon.claimed && !existing.claimed) patch.claimed = true
      if (coupon.refunded && !existing.refunded) patch.refunded = true
      if (!Object.keys(patch).length) continue
      patchCoupon(wallet, existing, patch)
      adopted += 1
    }
  }
  return adopted
}

// Copies keeper publishes into this browser so a slip is not offered for reveal again.
export async function syncPublishedSlips (wallet) {
  const open = item => item.slip && !item.claimed && !item.refunded
  const events = new Set(loadChainCoupons(wallet).filter(open).map(coupon => eventPda(coupon.admin, coupon.nonce)))
  let changed = false
  for (const event of events) {
    let archive
    try {
      archive = await slipApi.mine(event, wallet)
    } catch {
      continue
    }
    numberPendingSlips(wallet, event, archive)
    // Read the list again: a coupon that just got its number is saved under a new key.
    const rows = loadChainCoupons(wallet).filter(item => open(item) && slipNumbered(item) && String(item.address).startsWith(`slip:${event}:`))
    for (const coupon of rows) {
      const patch = publishedSlipPatch(coupon, archive, wallet)
      if (!Object.keys(patch).length) continue
      patchCoupon(wallet, coupon, patch)
      changed = true
    }
  }
  return changed
}

export async function revealOnChain ({ config, wallet, coupon }) {
  if (!slipNumbered(coupon)) throw new Error(NOT_NUMBERED)
  const picks = picksFromSystem(coupon.system)
  const instructions = coupon.slip
    ? await revealSlipInstructions(wallet, coupon, picks, config.solanaRpcUrl)
    : [revealCouponIx({
      player: wallet, admin: coupon.admin, nonce: coupon.nonce, index: coupon.index,
      picks, revealNonce: BigInt(coupon.revealNonce)
    })]
  const { signature, lastValidBlockHeight } = await sendProgramTransaction(config.solanaRpcUrl, wallet, instructions)
  await waitForConfirmation(config.solanaRpcUrl, signature, lastValidBlockHeight)
  if (coupon.slip) await slipApi.ingest(signature).catch(() => {})
  patchCoupon(wallet, coupon, { revealed: true })
}

async function revealSlipInstructions (caller, coupon, picks, rpcUrl) {
  const event = eventPda(coupon.admin, coupon.nonce)
  const fields = {
    caller, admin: coupon.admin, nonce: coupon.nonce, index: coupon.index, owner: caller,
    combinations: coupon.combinations, picks, revealNonce: BigInt(coupon.revealNonce),
    commitment: hexToBytes(coupon.commitment), colors: colorsBytes(coupon.colors)
  }
  const state = await fetchEvent(rpcUrl, event)
  if (state.canopy) {
    const { leaves, reveals } = await chunkProofs(event, coupon.index, state)
    return [...colorBudget(coupon.colors), revealCanopySlipIx({
      ...fields,
      entryProof: bottomProof(leaves, coupon.index, state.canopy),
      revealProof: bottomProof(reveals, coupon.index, state.canopy)
    })]
  }
  const { reveals } = await slipProofs(event)
  return [revealSlipIx({ ...fields, proof: sparseProof(reveals, coupon.index) })]
}

export async function claimOnChain ({ config, wallet, coupon }) {
  if (!slipNumbered(coupon)) throw new Error(NOT_NUMBERED)
  const event = eventPda(coupon.admin, coupon.nonce)
  const instructions = coupon.slip
    ? await claimSlipInstructions(wallet, coupon, config.solanaRpcUrl)
    : [claimIx({ owner: wallet, event, coupon: couponPda(event, coupon.index) })]
  const { signature, lastValidBlockHeight } = await sendProgramTransaction(config.solanaRpcUrl, wallet, instructions)
  await waitForConfirmation(config.solanaRpcUrl, signature, lastValidBlockHeight)
  if (coupon.slip) await slipApi.ingest(signature).catch(() => {})
  patchCoupon(wallet, coupon, { claimed: true })
}

// The claim checks the nonce against the commitment. A slip adopted from the archive does not
// have it saved locally; the reveal transaction that published the picks still carries it.
async function revealNonceForClaim (owner, coupon, archive, rpcUrl) {
  if (coupon.revealNonce != null && coupon.revealNonce !== '') return BigInt(coupon.revealNonce)
  const published = (archive.reveals || []).find(row => Number(row.index) === Number(coupon.index))
  if (!published?.signature) throw new Error('This browser does not have the reveal nonce for that coupon, and its reveal transaction is not in the archive.')
  const tx = await getTransaction(rpcUrl, published.signature)
  const lists = [
    tx?.transaction?.message?.instructions || [],
    ...(tx?.meta?.innerInstructions || []).map(group => group.instructions || [])
  ]
  for (const list of lists) {
    for (const instruction of list) {
      if (!instruction?.data) continue
      const nonce = revealNonceFromInstruction(base58Decode(instruction.data))
      if (nonce != null) {
        patchCoupon(owner, coupon, { revealNonce: nonce.toString() })
        return nonce
      }
    }
  }
  throw new Error('The reveal transaction does not contain the nonce for that coupon.')
}

async function claimSlipInstructions (owner, coupon, rpcUrl) {
  const event = eventPda(coupon.admin, coupon.nonce)
  const state = await fetchEvent(rpcUrl, event)
  const { archive, leaves, reveals, claimed } = state.canopy ? await chunkProofs(event, coupon.index, state) : await slipProofs(event)
  const picks = picksFromSystem(coupon.system)
  const commitment = hexToBytes(coupon.commitment)
  const colors = colorsBytes(coupon.colors)
  const reveal = {
    index: coupon.index, owner, combinations: coupon.combinations, picks,
    revealNonce: await revealNonceForClaim(owner, coupon, archive, rpcUrl), commitment, colors
  }
  const leaf = slipRevealLeaf(coupon.index, owner, coupon.combinations, commitment, picks, colors)
  if (state.canopy) {
    reveals.set(coupon.index, leaf)
    return [...colorBudget(coupon.colors), claimCanopySlipIx({
      owner, admin: coupon.admin, nonce: coupon.nonce, reveal, revealProof: bottomProof(reveals, coupon.index, state.canopy),
      capped: state.settlementPath === 2
    })]
  }
  reveals[coupon.index] = leaf
  return [claimSlipIx({
    owner, admin: coupon.admin, nonce: coupon.nonce, reveal,
    entryProof: sparseProof(leaves, coupon.index),
    revealProof: sparseProof(reveals, coupon.index),
    claimedProof: sparseProof(claimed, coupon.index),
    capped: state.settlementPath === 2
  })]
}

export async function refundOnChain ({ config, wallet, coupon }) {
  if (!slipNumbered(coupon)) throw new Error(NOT_NUMBERED)
  const event = eventPda(coupon.admin, coupon.nonce)
  const instructions = coupon.slip
    ? [await refundSlipInstruction(wallet, coupon, config.solanaRpcUrl)]
    : [refundIx({ owner: wallet, event, coupon: couponPda(event, coupon.index) })]
  const { signature, lastValidBlockHeight } = await sendProgramTransaction(config.solanaRpcUrl, wallet, instructions)
  await waitForConfirmation(config.solanaRpcUrl, signature, lastValidBlockHeight)
  if (coupon.slip) await slipApi.ingest(signature).catch(() => {})
  patchCoupon(wallet, coupon, { refunded: true })
}

async function refundSlipInstruction (owner, coupon, rpcUrl) {
  const event = eventPda(coupon.admin, coupon.nonce)
  const fields = {
    owner, admin: coupon.admin, nonce: coupon.nonce, index: coupon.index,
    combinations: coupon.combinations, commitment: hexToBytes(coupon.commitment)
  }
  const state = await fetchEvent(rpcUrl, event)
  if (state.canopy) {
    const { leaves } = await chunkProofs(event, coupon.index, state)
    return refundCanopySlipIx({ ...fields, entryProof: bottomProof(leaves, coupon.index, state.canopy) })
  }
  const { leaves, claimed } = await slipProofs(event)
  return refundSlipIx({ ...fields, entryProof: sparseProof(leaves, coupon.index), refundProof: sparseProof(claimed, coupon.index) })
}

export async function scoreNextSlip ({ config, wallet, admin, event }) {
  const state = await fetchEvent(config.solanaRpcUrl, event)
  const index = state.tallied
  const { archive, leaves, reveals } = state.canopy ? await chunkProofs(event, index, state) : await slipProofs(event)
  const row = (archive.entries || []).find(entry => entry.index === index)
  if (!row) throw new Error('The coupon list is still catching up. Try the count again.')
  const revealedRow = (archive.reveals || []).find(entry => entry.index === index)
  const picks = revealedRow ? hexToBytes(revealedRow.picks) : new Uint8Array(13)
  const colors = hexToBytes(revealedRow?.colors || '')
  const commitment = hexToBytes(row.commitment)
  if (revealedRow && !state.canopy) reveals[index] = slipRevealLeaf(index, row.owner, row.combinations, commitment, picks, colors)
  const reveal = {
    index, owner: row.owner, combinations: row.combinations, picks,
    revealNonce: 0n, commitment, colors
  }
  const recount = state.status === 'recount' ? await fetchTotals(config.solanaRpcUrl, event) : null
  // The canopy holds the order, so its count sends one proof: the reveal leaf, or the empty one.
  const instructions = state.canopy
    ? [...colorBudget(colors), scoreCanopySlipIx({
      caller: wallet, admin, event, reveal, revealed: !!revealedRow, revealProof: bottomProof(reveals, index, state.canopy), recount
    })]
    : [scoreSlipIx({
      caller: wallet, admin, event, reveal, revealed: !!revealedRow,
      entryProof: sparseProof(leaves, index),
      revealProof: sparseProof(reveals, index),
      scoredProof: sparseProof(Array.from({ length: index }, () => slipMark()), index),
      recount
    })]
  const { signature, lastValidBlockHeight } = await sendProgramTransaction(config.solanaRpcUrl, wallet, instructions)
  await waitForConfirmation(config.solanaRpcUrl, signature, lastValidBlockHeight)
  await slipApi.ingest(signature).catch(() => {})
}

// Opens the sealed backups of on-chain coupons that this browser does not know, using the
// wallet-signature key. Returns how many coupons were restored.
export async function recoverFromChain ({ wallet, onChain, events }) {
  const known = new Set(loadChainCoupons(wallet).filter(saved => saved.revealNonce).map(couponId))
  const missing = onChain.filter(coupon => !coupon.revealed && !known.has(coupon.address))
  if (!missing.length) return 0
  const key = await couponKey(wallet)
  let restored = 0
  for (const coupon of missing) {
    const opened = unsealCoupon(key, coupon)
    const event = events.get(coupon.event)
    if (!opened || !event) continue
    rememberCoupon(wallet, {
      programId: PROGRAM_ID, eventId: event.id, eventTitle: event.title, admin: event.chain.admin, nonce: event.chain.nonce,
      index: coupon.index, address: coupon.address, revealNonce: opened.revealNonce.toString(),
      system: systemFromPicks(opened.picks, coupon.gameCount), combinations: coupon.combinations,
      lamports: Number(coupon.lamportsPaid), placedAt: Date.now(), revealed: false
    })
    restored++
  }
  if (restored < missing.length) {
    throw new Error(`Restored ${restored} of ${missing.length} coupons. The rest were not saved with this wallet.`)
  }
  return restored
}

export function exportCouponBackup (wallet) {
  return JSON.stringify({ version: 1, wallet, programId: PROGRAM_ID, coupons: loadChainCoupons(wallet) }, null, 2)
}

export function importCouponBackup (wallet, textValue) {
  const backup = JSON.parse(textValue)
  if (backup?.version !== 1 || backup.wallet !== wallet || backup.programId !== PROGRAM_ID || !Array.isArray(backup.coupons)) {
    throw new Error('This backup belongs to a different wallet or program')
  }
  let added = 0
  for (const coupon of backup.coupons) {
    if (!coupon.revealNonce || !Array.isArray(coupon.system) || coupon.programId !== PROGRAM_ID) continue
    rememberCoupon(wallet, { ...coupon, address: couponId(coupon) })
    added++
  }
  return added
}

// True when the saved picks and nonce open the on-chain commitment, so a reveal will succeed.
export function backupMatches (wallet, saved, onChain) {
  if (!saved?.revealNonce || !saved.system) return false
  const commitment = couponCommitment(wallet, picksFromSystem(saved.system), BigInt(saved.revealNonce))
  return commitment.every((byte, index) => byte === onChain.commitment[index])
}

export async function submitPending (wallet, pending) {
  const entry = await submitWithRetry(pending.eventId, pending.system, pending.signature)
  removePending(wallet, pending.signature)
  return entry
}

// onStep receives 'sign', 'confirm' and 'submit' so the UI can show progress.
export async function payAndEnter ({ config, wallet, event, system, combinations, onStep = () => {} }) {
  onStep('sign')
  assertCouponAllowed({
    minRows: event.minRows || 1,
    maxCoupons: event.maxCoupons || (1 << 20),
    count: event.entryCount || 0
  }, combinations)
  const lamports = event.couponPriceLamports * combinations
  const memo = await paymentMemo(event.id, system)
  const { signature, lastValidBlockHeight } = await sendPayment(config.solanaRpcUrl, wallet, config.treasuryWallet, lamports, memo)
  const pending = { signature, eventId: event.id, eventTitle: event.title, system, combinations, lamports, memo, paidAt: Date.now() }
  savePending(wallet, [...loadPending(wallet), pending])

  onStep('confirm')
  try {
    await waitForConfirmation(config.solanaRpcUrl, signature, lastValidBlockHeight)
  } catch (error) {
    if (/No SOL was sent|failed on chain/.test(error.message)) removePending(wallet, signature)
    throw error
  }

  onStep('submit')
  return submitPending(wallet, pending)
}

import { ed25519 } from '@noble/curves/ed25519'
import { sha256 } from '@noble/hashes/sha256'
import { base58Decode, base58Encode, getAccount, getProgramAccounts, latestBlockhash, signAndSendTransaction } from './solana.js'
import { slipZero } from './slipTree.js'
import { keptCounts } from '../utils/reduce.js'

export const PROGRAM_ID = 'AaXABVJE79W6za8ntvto8wvtP6Kqgs5kQgHCS2uoHoaX'
export const SYSTEM_PROGRAM = '11111111111111111111111111111111'
export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111'
export const RESULT_COSIGNER = '4gGayWwFTHeuwK2o1chizBDPaMwqUBUvmBdpaYXzFEHH'
export const COUPON_COUNT_OFFSET = 130
export const MAX_OPEN_VAULT_EVENTS = 16
export const VOID_RESULT = 'C'
// Coupons per tally transaction. Each one adds 33 bytes to a 1232-byte transaction.
export const TALLY_BATCH = 12
export const RESOLVE_WINDOW_SECONDS = 7 * 24 * 3600

const EVENT_ACCOUNT_SIZE = 8 + 448
const COUPON_ACCOUNT_SIZE = 8 + 149
const SEALED_LEN = 21
export const EVENT_STATUSES = ['open', 'resolved', 'cancelled', 'tallying', 'window', 'recount']
export const CHALLENGE_SLOTS = 54_000n
export const POSTER_BOND = 3_000_000_000n
export const SOL_LAMPORTS = 1_000_000_000n

const text = value => new TextEncoder().encode(value)

function concat (parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function u32 (value) {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, value, true)
  return out
}

function u64 (value) {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true)
  return out
}

const compactU16 = value => {
  const out = []
  let rest = value
  for (;;) {
    const byte = rest & 0x7f
    rest >>= 7
    if (rest === 0) return Uint8Array.from([...out, byte])
    out.push(byte | 0x80)
  }
}

function onCurve (bytes) {
  try {
    ed25519.ExtendedPoint.fromHex(bytes)
    return true
  } catch {
    return false
  }
}

export function findPda (seeds) {
  const program = base58Decode(PROGRAM_ID, 32)
  for (let bump = 255; bump >= 0; bump--) {
    const hash = sha256(concat([...seeds, Uint8Array.of(bump), program, text('ProgramDerivedAddress')]))
    if (!onCurve(hash)) return base58Encode(hash)
  }
  throw new Error('No program address for those seeds')
}

export function eventPda (admin, nonce) {
  return findPda([text('event'), base58Decode(admin, 32), u64(nonce)])
}

export function vaultPda (event) {
  return findPda([text('vault'), base58Decode(event, 32)])
}

export function couponPda (event, index) {
  return findPda([text('coupon'), base58Decode(event, 32), u32(index)])
}

export function gatePda (admin) {
  return findPda([text('gate'), base58Decode(admin, 32)])
}

export function schedulePda (admin) {
  return findPda([text('schedule'), base58Decode(admin, 32)])
}

export function totalsPda (event) {
  return findPda([text('totals'), base58Decode(event, 32)])
}

export function recountFeePda (event, payer) {
  return findPda([text('recount-fee'), base58Decode(event, 32), base58Decode(payer, 32)])
}

export function signersPda (event) {
  return findPda([text('signers'), base58Decode(event, 32)])
}

export function kindsPda (admin) {
  return findPda([text('schedule-kinds'), base58Decode(admin, 32)])
}

export function leaguePda () {
  return findPda([text('league')])
}

export function radPda (owner) {
  return findPda([text('rad'), base58Decode(owner, 32)])
}

export function escrowPda (admin) {
  return findPda([text('rollover-escrow'), base58Decode(admin, 32)])
}

// The canopy holds the upper nodes of an event's slip trees. Events made before it have none.
export const CANOPY_LEVELS = 10
export const CANOPY_CHUNK = 1 << CANOPY_LEVELS
// Each coupon pays this toward the rent of the nodes it adds: the rent of 256 bytes over 1,024 coupons.
export const CANOPY_STORAGE_LAMPORTS = 1_740

export function canopyPda (event) {
  return findPda([text('canopy'), base58Decode(event, 32)])
}

export function couponCommitment (player, picks, nonce) {
  return sha256(concat([base58Decode(player, 32), picks, u64(nonce)]))
}

// Ten bytes per color: the sign bits, then min, then max. `signs` may be a BigInt or a decimal string.
export function colorsBytes (colors = []) {
  return concat(colors.map(color => concat([u64(color.signs), Uint8Array.of(color.min, color.max)])))
}

// A slip with no colors commits exactly as a coupon did before colors existed.
export function slipCommitment (player, picks, nonce, colorBytes = new Uint8Array(0)) {
  if (!colorBytes.length) return couponCommitment(player, picks, nonce)
  return sha256(concat([base58Decode(player, 32), picks, u64(nonce), text('colors-v1'), colorBytes]))
}

export function picksFromSystem (system) {
  const bits = { 1: 0b001, X: 0b010, 2: 0b100 }
  const picks = new Uint8Array(13)
  system.forEach((game, index) => {
    picks[index] = [...game].reduce((mask, outcome) => mask | bits[outcome], 0)
  })
  return picks
}

function discriminator (name) {
  return sha256(text(`global:${name}`)).slice(0, 8)
}

// The reveal nonce sits after the 8-byte discriminator, the index, owner, combination
// count and the 13 pick masks. Claim checks it against the commitment, and a published
// slip does not keep the nonce anywhere else.
export function revealNonceFromInstruction (data) {
  const marks = [discriminator('reveal_slip'), discriminator('reveal_canopy_slip')]
  if (data.length < 69 || !marks.some(mark => mark.every((byte, index) => data[index] === byte))) return null
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(61, true)
}

function ix (name, accounts, data) {
  return { programId: PROGRAM_ID, accounts, data: concat([discriminator(name), data]) }
}

const writable = pubkey => ({ pubkey, isSigner: false, isWritable: true })
const readonly = pubkey => ({ pubkey, isSigner: false, isWritable: false })
const signer = (pubkey, isWritable) => ({ pubkey, isSigner: true, isWritable })

// Reveals stay open until the end time, which is also the earliest resolution time.
// The backend checks these exact values before it attaches a vault to an event.
export function vaultSchedule (event) {
  const deadline = Math.floor(new Date(event.startTime).getTime() / 1000)
  const endTime = Math.floor(new Date(event.endTime).getTime() / 1000)
  if (!(endTime > deadline)) throw new Error('The event end time must be after entries close')
  return { deadline, revealDeadline: endTime, endTime, resolveTimeout: endTime + RESOLVE_WINDOW_SECONDS }
}

export const DEFAULT_MIN_ROWS = 1
export const DEFAULT_MAX_COUPONS = 250_000
export const HARD_MAX_COUPONS = 1_000_000

export function createEventIx ({ admin, other, nonce, deadline, revealDeadline, endTime, resolveTimeout, gameCount = 7, price = 1_000_000, tiers, league = false, kind = 0, minRows = DEFAULT_MIN_ROWS, maxCoupons = DEFAULT_MAX_COUPONS, disputeMin = 10, disputeMax = 50 }) {
  const event = eventPda(admin, nonce)
  const prizeTiers = tiers?.length ? tiers : [{ correct: gameCount, percent: league ? 100 : 90 }]
  if (!Number.isInteger(disputeMin) || !Number.isInteger(disputeMax) || disputeMin < 1 || disputeMax > 100 || disputeMin > disputeMax) {
    throw new Error('The challenge bond limits are whole SOL from 1 to 100, and the minimum cannot be above the maximum')
  }
  const data = concat([
    u64(nonce), Uint8Array.of(gameCount), u64(price), u64(deadline), u64(revealDeadline), u64(endTime ?? revealDeadline), u64(resolveTimeout ?? revealDeadline + 10_000),
    Uint8Array.of(2), u32(2), base58Decode(admin, 32), base58Decode(other, 32),
    u32(prizeTiers.length), Uint8Array.from(prizeTiers.flatMap(tier => [tier.correct, tier.percent])),
    Uint8Array.of(league ? 1 : kind), u32(minRows), u32(maxCoupons), Uint8Array.of(disputeMin, disputeMax)
  ])
  return ix('create_event', [
    signer(admin, true), writable(event), writable(vaultPda(event)), writable(escrowPda(admin)),
    writable(schedulePda(admin)), writable(signersPda(event)), writable(gatePda(admin)),
    writable(kindsPda(admin)), writable(leaguePda()), writable(canopyPda(event)), readonly(SYSTEM_PROGRAM)
  ], data)
}

export function placeCouponIx ({ player, admin, nonce, index, commitment, combinations, sealed = new Uint8Array(SEALED_LEN) }) {
  const event = eventPda(admin, nonce)
  if (sealed.length !== SEALED_LEN) throw new Error('The sealed coupon backup has the wrong size')
  return ix('place_coupon', [
    signer(player, true), writable(event), writable(vaultPda(event)), writable(couponPda(event, index)),
    readonly(gatePda(admin)), writable(radPda(player)), readonly(SYSTEM_PROGRAM)
  ], concat([commitment, u32(combinations), sealed]))
}

// The owner signs this when revealing by hand. After entries close the program also accepts
// the same instruction with the owner as a non-signer, which is how the keeper publishes picks.
export function revealCouponIx ({ player, admin, nonce, index, picks, revealNonce }) {
  const event = eventPda(admin, nonce)
  return ix('reveal_coupon', [
    signer(player, false), writable(couponPda(event, index)), readonly(event)
  ], concat([picks, u64(revealNonce)]))
}

const approveAccounts = (signerKey, admin, event) => [
  signer(signerKey, false), writable(event), readonly(signersPda(event)), writable(schedulePda(admin)),
  writable(kindsPda(admin)), writable(vaultPda(event)), writable(leaguePda())
]

// results is a string such as "1X21C11": one of 1, X, 2 or C (void) per game.
export function approveResolutionIx ({ signer: signerKey, admin, event, results }) {
  if (!/^[1X2C]+$/.test(results)) throw new Error('Every game needs a result of 1, X, 2 or C')
  const bytes = text(results)
  return ix('approve_resolution', approveAccounts(signerKey, admin, event), concat([u32(bytes.length), bytes]))
}

export function approveCancelIx ({ signer: signerKey, admin, event, poster }) {
  const accounts = approveAccounts(signerKey, admin, event)
  if (poster) accounts.push(writable(totalsPda(event)), writable(poster))
  return ix('approve_cancel', accounts, new Uint8Array())
}

export function signTotalsIx ({ signer: signerKey, poster, event, totals }) {
  if (!poster) throw new Error('The reveal keeper is not configured')
  if (!Array.isArray(totals) || totals.length !== 14) throw new Error('The counted totals are incomplete')
  const rows = concat(totals.map(count => u64(count)))
  return ix('sign_totals', [
    signer(signerKey, true), writable(poster), writable(event), writable(vaultPda(event)),
    readonly(signersPda(event)), readonly(canopyPda(event)), writable(totalsPda(event)), readonly(SYSTEM_PROGRAM)
  ], rows)
}

// The keeper also signs, which is what lets this signature lock the bond.
export function signTotalsLockIx ({ signer: signerKey, poster, event, totals }) {
  if (!poster) throw new Error('The reveal keeper is not configured')
  if (!Array.isArray(totals) || totals.length !== 14) throw new Error('The counted totals are incomplete')
  const rows = concat(totals.map(count => u64(count)))
  return ix('sign_totals', [
    signer(signerKey, true), signer(poster, true), writable(event), writable(vaultPda(event)),
    readonly(signersPda(event)), readonly(canopyPda(event)), writable(totalsPda(event)), readonly(SYSTEM_PROGRAM)
  ], rows)
}

// True when this wallet's signature reaches the signer threshold for the list already on chain.
export function totalsSignatureLocks ({ wallet, members, threshold, approvals = 0, sameList = false }) {
  if (!sameList || !Array.isArray(members) || !members.includes(wallet)) return false
  let count = 0
  for (let index = 0; index < members.length && index < 8; index++) {
    if (members[index] === wallet || (approvals & (1 << index)) !== 0) count += 1
  }
  return count >= threshold
}

export function openCountIx ({ signer: signerKey, event }) {
  return ix('open_count', [signer(signerKey, false), writable(event), readonly(signersPda(event))], new Uint8Array())
}

export function tallyIx ({ admin, event, coupons }) {
  return ix('tally', [
    writable(event), writable(vaultPda(event)), writable(schedulePda(admin)),
    writable(kindsPda(admin)), writable(leaguePda()), ...coupons.map(readonly)
  ], new Uint8Array())
}

export function computeBudgetIx (units) {
  return { programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: concat([Uint8Array.of(2), u32(units)]) }
}

export function expireEventIx ({ caller, admin, event }) {
  return ix('expire_event', [
    signer(caller, false), writable(event), writable(schedulePda(admin)),
    writable(kindsPda(admin)), writable(vaultPda(event)), writable(leaguePda())
  ], new Uint8Array())
}

export function setPauseIx ({ admin, paused }) {
  return ix('set_pause', [signer(admin, false), writable(gatePda(admin))], Uint8Array.of(paused ? 1 : 0))
}

export function refundIx ({ owner, event, coupon }) {
  return ix('refund', [writable(coupon), writable(event), writable(vaultPda(event)), signer(owner, true)], new Uint8Array())
}

export function withdrawHouseIx ({ admin, event }) {
  return ix('withdraw_house', [signer(admin, true), writable(event), writable(vaultPda(event))], new Uint8Array())
}

export function forwardRolloverIx ({ admin, source, destination }) {
  return ix('forward_rollover', [
    writable(source), writable(vaultPda(source)), writable(destination), writable(vaultPda(destination)),
    writable(schedulePda(admin)), readonly(kindsPda(admin))
  ], new Uint8Array())
}

export function parkRolloverIx ({ admin, source }) {
  return ix('park_rollover', [
    writable(source), writable(vaultPda(source)), writable(escrowPda(admin)), writable(schedulePda(admin)),
    readonly(kindsPda(admin)), writable(leaguePda())
  ], new Uint8Array())
}

const view = data => new DataView(data.buffer, data.byteOffset, data.byteLength)
const accountDiscriminator = name => sha256(text(`account:${name}`)).slice(0, 8)
const sameBytes = (a, b) => a.length === b.length && a.every((byte, index) => byte === b[index])
const ascii = bytes => String.fromCharCode(...bytes)

export function decodeEvent (data) {
  if (!data || data.length < EVENT_ACCOUNT_SIZE || !sameBytes(data.slice(0, 8), accountDiscriminator('Event'))) {
    throw new Error('The account is not a vault event')
  }
  const v = view(data)
  const gameCount = data[48]
  const tierCount = data[57]
  const tiers = []
  for (let i = 0; i < tierCount; i++) tiers.push({ correct: data[58 + 2 * i], percent: data[59 + 2 * i] })
  const perWinner = []
  for (let i = 0; i < 13; i++) perWinner.push(v.getBigUint64(175 + 8 * i, true))
  const winners = []
  for (let i = 0; i < 14; i++) winners.push(v.getBigUint64(309 + 8 * i, true))
  return {
    admin: base58Encode(data.slice(8, 40)),
    nonce: v.getBigUint64(40, true),
    gameCount,
    price: v.getBigUint64(49, true),
    tiers,
    deadline: Number(v.getBigInt64(84, true)),
    revealDeadline: Number(v.getBigInt64(92, true)),
    endTime: Number(v.getBigInt64(100, true)),
    resolveTimeout: Number(v.getBigInt64(108, true)),
    status: EVENT_STATUSES[data[116]] ?? 'unknown',
    results: ascii(data.slice(117, 117 + gameCount)),
    couponCount: v.getUint32(130, true),
    sales: v.getBigUint64(134, true),
    rolloverIn: v.getBigUint64(142, true),
    house: v.getBigUint64(150, true),
    paid: v.getBigUint64(158, true),
    rolloverOut: v.getBigUint64(166, true),
    rolloverForwarded: data[174] === 1,
    // perWinner[n - 1] is the payout per row with n correct picks.
    perWinner,
    rentReserve: v.getBigUint64(281, true),
    houseWithdrawn: data[289] === 1,
    proposalKind: ['none', 'resolve', 'cancel'][data[290]] ?? 'none',
    proposalResults: ascii(data.slice(291, 291 + gameCount)),
    approvals: data[304],
    tallied: v.getUint32(305, true),
    winners,
    kind: data.length > 421 ? data[421] : 0,
    league: data.length > 421 && data[421] === 1,
    leagueCut: data.length >= 430 ? v.getBigUint64(422, true) : 0n,
    // Zero means the account was created before these limits. The program then requires 1 row
    // and allows the tree cap of 2^20 coupons.
    minRows: data.length >= 434 ? v.getUint32(430, true) : 0,
    maxCoupons: data.length >= 438 ? v.getUint32(434, true) : 0,
    canopy: data.length > 438 ? data[438] : 0,
    disputeMin: data.length > 440 ? data[440] : 0,
    disputeMax: data.length > 441 ? data[441] : 0,
    settlementPath: data.length > 442 ? data[442] : 0,
    countStarted: data.length > 443 ? data[443] : 0,
    approvedAt: data.length >= 448 ? v.getUint32(444, true) : 0
  }
}

// disputeBond is 10% of the player pot, clamped to the event's whole-SOL limits.
// Zero limits mean 10 and 50. The player pot is the sales the tiers take, plus rollover.
export function disputeBond ({ sales = 0n, rolloverIn = 0n, tiers = [], disputeMin = 0, disputeMax = 0 }) {
  const percent = tiers.reduce((sum, tier) => sum + BigInt(tier.percent), 0n)
  const pot = BigInt(sales) * percent / 100n + BigInt(rolloverIn)
  let raw = pot / 10n
  const min = BigInt(disputeMin || 10) * SOL_LAMPORTS
  const max = BigInt(disputeMax || 50) * SOL_LAMPORTS
  if (raw < min) raw = min
  if (raw > max) raw = max
  return raw
}

export function decodeTotals (data) {
  if (!data || data.length < 8 + 476 || !sameBytes(data.slice(0, 8), accountDiscriminator('SignedTotals'))) {
    throw new Error('The account is not signed totals')
  }
  const v = view(data)
  const totals = []
  const recount = []
  for (let i = 0; i < 14; i++) {
    totals.push(v.getBigUint64(72 + 8 * i, true))
    recount.push(v.getBigUint64(372 + 8 * i, true))
  }
  return {
    poster: base58Encode(data.slice(40, 72)),
    totals,
    approvals: data[184],
    locked: data[185] === 1,
    windowSlot: v.getBigUint64(186, true),
    challenger: base58Encode(data.slice(194, 226)),
    challengeBond: v.getBigUint64(226, true),
    posterBond: v.getBigUint64(234, true),
    feePot: v.getBigUint64(362, true),
    rejected: data[370] === 1,
    recount
  }
}

export async function fetchTotals (rpcUrl, event) {
  const data = await getAccount(rpcUrl, totalsPda(event))
  if (!data) throw new Error('The signed totals were not found')
  return decodeTotals(data)
}

export function decodeCoupon (data) {
  if (!data || data.length < COUPON_ACCOUNT_SIZE || !sameBytes(data.slice(0, 8), accountDiscriminator('Coupon'))) {
    throw new Error('The account is not a coupon')
  }
  const v = view(data)
  return {
    event: base58Encode(data.slice(8, 40)),
    owner: base58Encode(data.slice(40, 72)),
    index: v.getUint32(72, true),
    gameCount: data[76],
    picks: data.slice(77, 90),
    commitment: data.slice(90, 122),
    revealed: data[122] === 1,
    combinations: v.getUint32(123, true),
    lamportsPaid: v.getBigUint64(127, true),
    sealed: data.slice(136, 136 + SEALED_LEN)
  }
}

export function decodeSigners (data) {
  if (!data || data.length < 8 + 195 || !sameBytes(data.slice(0, 8), accountDiscriminator('ResultSigners'))) {
    throw new Error('The account is not a result signer list')
  }
  const count = data[41]
  const members = []
  for (let i = 0; i < count; i++) members.push(base58Encode(data.slice(42 + 32 * i, 74 + 32 * i)))
  return { event: base58Encode(data.slice(8, 40)), threshold: data[40], members }
}

export function decodeSchedule (data) {
  if (!data || data.length < 8 + 33 || !sameBytes(data.slice(0, 8), accountDiscriminator('Schedule'))) return { entries: [] }
  const v = view(data)
  const entries = []
  for (let i = 0; i < data[40]; i++) {
    const at = 41 + 40 * i
    entries.push({ event: base58Encode(data.slice(at, at + 32)), deadline: Number(v.getBigInt64(at + 32, true)) })
  }
  return { entries }
}

// The admin's parking account holds a rollover until the next event of its type is created.
// It holds one event type at a time: the kind sits in the top byte of the amount.
export function decodeParked (data) {
  if (!data || data.length < 16) return { amount: 0n, kind: 0 }
  const raw = view(data).getBigUint64(8, true)
  return { amount: raw & ((1n << 56n) - 1n), kind: Number(raw >> 56n) }
}

export async function fetchParked (rpcUrl, admin) {
  return decodeParked(await getAccount(rpcUrl, escrowPda(admin)))
}

// True when a rollover of this kind cannot be parked, because the parking account already
// holds another event type's rollover. The program refuses that park.
export function parkingTaken (parked, kind) {
  return !!parked && parked.amount > 0n && parked.kind !== kind
}

// Settled or cancelled events of this admin whose rollover has not moved yet, oldest first.
// With a kind, only that event type. League events park into the league vault and are left out.
export async function fetchWaitingRollovers (rpcUrl, admin, kind = null) {
  const accounts = await getProgramAccounts(rpcUrl, PROGRAM_ID, [
    { dataSize: EVENT_ACCOUNT_SIZE },
    { memcmp: { offset: 8, bytes: admin } }
  ])
  return accounts
    .map(({ pubkey, data }) => ({ address: pubkey, ...decodeEvent(data) }))
    .filter(event => ['resolved', 'cancelled'].includes(event.status) && event.rolloverOut > 0n && !event.rolloverForwarded && !event.league)
    .filter(event => kind == null || event.kind === kind)
    .sort((a, b) => a.deadline - b.deadline)
}

export async function fetchRad (rpcUrl, owner) {
  const data = await getAccount(rpcUrl, radPda(owner))
  if (!data || data.length < 8 + 32 + 16) return { balance: 0n, lifetime: 0n }
  const v = view(data)
  return { balance: v.getBigUint64(40, true), lifetime: v.getBigUint64(48, true) }
}

export async function fetchEvent (rpcUrl, address) {
  const data = await getAccount(rpcUrl, address)
  if (!data) throw new Error('The on-chain event was not found')
  return decodeEvent(data)
}

export function decodeKinds (data) {
  if (!data || data.length < 8 + 16) return []
  return Array.from(data.slice(8, 8 + 16))
}

export async function fetchSchedule (rpcUrl, admin) {
  return decodeSchedule(await getAccount(rpcUrl, schedulePda(admin)))
}

export async function fetchKinds (rpcUrl, admin) {
  return decodeKinds(await getAccount(rpcUrl, kindsPda(admin)))
}

export async function fetchGatePaused (rpcUrl, admin) {
  const data = await getAccount(rpcUrl, gatePda(admin))
  return Boolean(data && data.length > 40 && data[40] === 1)
}

export async function fetchSigners (rpcUrl, event) {
  return decodeSigners(await getAccount(rpcUrl, signersPda(event)))
}

// Every coupon account the wallet owns, straight from the program, so a cleared browser
// or a new device still finds them. Claimed or refunded coupons are closed and do not appear.
export async function walletCoupons (rpcUrl, owner) {
  const accounts = await getProgramAccounts(rpcUrl, PROGRAM_ID, [
    { dataSize: COUPON_ACCOUNT_SIZE },
    { memcmp: { offset: 40, bytes: owner } }
  ])
  return accounts.map(({ pubkey, data }) => ({ address: pubkey, ...decodeCoupon(data) }))
}

export async function eventCoupons (rpcUrl, event) {
  const accounts = await getProgramAccounts(rpcUrl, PROGRAM_ID, [
    { dataSize: COUPON_ACCOUNT_SIZE },
    { memcmp: { offset: 8, bytes: event } }
  ])
  return accounts.map(({ pubkey, data }) => ({ address: pubkey, ...decodeCoupon(data) })).sort((a, b) => a.index - b.index)
}

export async function couponCount (rpcUrl, eventAddress) {
  const data = await getAccount(rpcUrl, eventAddress)
  if (!data || data.length < COUPON_COUNT_OFFSET + 4) throw new Error('The on-chain event was not found')
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(COUPON_COUNT_OFFSET, true)
}

// count is the coupons already placed. A zero limit is an event created before limits existed.
// canopy is the number of tree levels a coupon still proves. Zero is an event with no canopy.
export async function couponCapacity (rpcUrl, eventAddress) {
  const event = decodeEvent(await getAccount(rpcUrl, eventAddress))
  return {
    count: event.couponCount,
    canopy: event.canopy,
    minRows: event.minRows || DEFAULT_MIN_ROWS,
    maxCoupons: event.maxCoupons || (1 << 20),
    sales: event.sales,
    rolloverIn: event.rolloverIn
  }
}

export function systemFromPicks (picks, gameCount) {
  return [...picks.slice(0, gameCount)].map(mask => ['1', 'X', '2'].filter((_, bit) => mask & (1 << bit)).join(''))
}

// Rows of a system entry by number of correct picks; a void result (C) matches every pick.
export function correctCounts (picks, results) {
  let counts = [1]
  for (let game = 0; game < results.length; game++) {
    const result = results[game]
    const resultBits = result === VOID_RESULT ? 0b111 : { 1: 0b001, X: 0b010, 2: 0b100 }[result]
    const mask = picks[game] & 0b111
    const choices = popcount(mask)
    const correct = popcount(mask & resultBits)
    const next = new Array(counts.length + 1).fill(0)
    counts.forEach((rows, score) => {
      next[score] += rows * (choices - correct)
      next[score + 1] += rows * correct
    })
    counts = next
  }
  return counts
}

const popcount = mask => (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1)

// Best row and the prize tiers this coupon actually hit. `each` is the payout of one row at that tier.
export function couponScore (coupon, event) {
  if (!coupon?.revealed || event?.status !== 'resolved' || !event.results) return null
  const results = event.results.slice(0, coupon.gameCount)
  const counts = coupon.colors?.length ? keptCounts(coupon.picks, coupon.colors, results) : correctCounts(coupon.picks, results)
  let best = 0
  for (let score = counts.length - 1; score > 0; score--) {
    if (counts[score]) {
      best = score
      break
    }
  }
  const lines = event.tiers.flatMap(tier => {
    const rows = counts[tier.correct] ?? 0
    if (!rows) return []
    const each = event.perWinner[tier.correct - 1] ?? 0n
    const pool = event.winners?.[tier.correct]
    const total = pool > 0n ? Number(pool) : rows
    return [{ correct: tier.correct, rows, each, total }]
  }).sort((a, b) => b.correct - a.correct)
  return { best, games: coupon.gameCount, lines }
}

export function couponPayout (coupon, event) {
  const score = couponScore(coupon, event)
  if (!score) return 0n
  return score.lines.reduce((sum, line) => sum + line.each * BigInt(line.rows), 0n)
}

// The sealed backup is the 13 pick masks and the reveal nonce, XORed with a keystream from
// a wallet-signature key and the coupon commitment. Only the wallet owner can open it.
export const COUPON_KEY_MESSAGE = wallet =>
  `Sol Predictions coupon key v1\nWallet: ${wallet}\nSigning this lets the app back up and recover your coupon picks. It does not move funds.`

export function couponKeyFromSignature (signature) {
  return sha256(signature)
}

function keystream (key, commitment) {
  return sha256(concat([key, commitment])).slice(0, SEALED_LEN)
}

export function sealCoupon (key, commitment, picks, revealNonce) {
  const plain = concat([picks, u64(revealNonce)])
  const stream = keystream(key, commitment)
  return plain.map((byte, index) => byte ^ stream[index])
}

export function unsealCoupon (key, coupon) {
  const stream = keystream(key, coupon.commitment)
  const plain = coupon.sealed.map((byte, index) => byte ^ stream[index])
  const picks = plain.slice(0, 13)
  const revealNonce = view(plain).getBigUint64(13, true)
  if (!sameBytes(couponCommitment(coupon.owner, picks, revealNonce), coupon.commitment)) return null
  return { picks, revealNonce }
}

// The fee payer signs in the connected wallet, which also broadcasts the transaction.
export function serializeTransaction (compiled) {
  const signatures = compiled.signers.map((address, index) => {
    if (index === 0) return new Uint8Array(64)
    throw new Error(`No signer for ${address}`)
  })
  return packTransaction(compiled, signatures)
}

// Every signature slot is left empty. The wallet fills its own, and the server fills the keeper's.
export function serializeUnsigned (compiled) {
  return packTransaction(compiled, compiled.signers.map(() => new Uint8Array(64)))
}

function packTransaction (compiled, signatures) {
  const transaction = concat([compactU16(signatures.length), ...signatures, compiled.message])
  if (transaction.length > 1232) throw new Error('The transaction is too large for Solana')
  return transaction
}

export async function sendProgramTransaction (rpcUrl, feePayer, instructions) {
  const { value } = await latestBlockhash(rpcUrl)
  const compiled = compileMessage(feePayer, instructions, value.blockhash)
  const signature = await signAndSendTransaction(serializeTransaction(compiled))
  return { signature, lastValidBlockHeight: value.lastValidBlockHeight }
}

export function lotteryPda (admin) {
  return findPda([text('lottery'), base58Decode(admin, 32)])
}

export function lotteryVaultPda (lottery) {
  return findPda([text('lottery-vault'), base58Decode(lottery, 32)])
}

export function slipsPda (event) {
  return findPda([text('slips'), base58Decode(event, 32)])
}

function sameProofNode (left, right) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false
  return true
}

// Empty subtrees sit at the end of a proof. The program fills those hashes itself,
// which keeps a count of several coupons inside Solana's transaction size limit.
function compactProof (proof) {
  let end = proof.length
  while (end > 0 && sameProofNode(proof[end - 1], slipZero(end - 1))) end -= 1
  return proof.slice(0, end)
}

function proofBytes (proof) {
  const compact = compactProof(proof)
  return concat([u32(compact.length), ...compact])
}

function revealArg ({ index, owner, combinations, picks, revealNonce, commitment, colors = new Uint8Array(0) }) {
  const padded = new Uint8Array(13)
  padded.set(picks.subarray(0, 13))
  return concat([
    u32(index), base58Decode(owner, 32), u32(combinations), padded, u64(revealNonce), commitment,
    u32(colors.length / 10), colors
  ])
}

export function placeSlipIx ({ player, admin, nonce, commitment, combinations, proof }) {
  const event = eventPda(admin, nonce)
  return ix('place_slip', [
    signer(player, true), writable(event), writable(vaultPda(event)), writable(slipsPda(event)),
    readonly(gatePda(admin)), writable(radPda(player)), readonly(SYSTEM_PROGRAM)
  ], concat([commitment, u32(combinations), proofBytes(proof)]))
}

export function revealSlipIx ({ caller, admin, nonce, index, owner, combinations, picks, revealNonce, commitment, colors, proof }) {
  const event = eventPda(admin, nonce)
  return ix('reveal_slip', [
    signer(caller, false), readonly(event), writable(slipsPda(event))
  ], concat([revealArg({ index, owner, combinations, picks, revealNonce, commitment, colors }), proofBytes(proof)]))
}

export function scoreSlipIx ({ caller, admin, event, reveal, revealed, entryProof, revealProof, scoredProof, recount = null }) {
  const accounts = [
    signer(caller, !!recount), writable(event), writable(vaultPda(event)), writable(slipsPda(event)), writable(schedulePda(admin)),
    writable(kindsPda(admin)), writable(leaguePda())
  ]
  if (recount) {
    accounts.push(
      writable(totalsPda(event)), writable(recountFeePda(event, caller)), readonly(SYSTEM_PROGRAM),
      writable(recount.poster), writable(recount.challenger)
    )
  }
  return ix('score_slip', accounts, concat([
    revealArg(reveal), Uint8Array.of(revealed ? 1 : 0),
    proofBytes(entryProof), proofBytes(revealProof), proofBytes(scoredProof)
  ]))
}

export function claimSlipIx ({ owner, admin, nonce, reveal, entryProof, revealProof, claimedProof, capped = false }) {
  const event = eventPda(admin, nonce)
  const accounts = [
    signer(owner, true), readonly(event), writable(vaultPda(event)), writable(slipsPda(event))
  ]
  if (capped) accounts.push(writable(totalsPda(event)))
  return ix('claim_slip', accounts, concat([revealArg(reveal), proofBytes(entryProof), proofBytes(revealProof), proofBytes(claimedProof)]))
}

export function refundSlipIx ({ owner, admin, nonce, index, combinations, commitment, entryProof, refundProof }) {
  const event = eventPda(admin, nonce)
  return ix('refund_slip', [
    signer(owner, true), readonly(event), writable(vaultPda(event)), writable(slipsPda(event)),
    writable(radPda(owner)), readonly(SYSTEM_PROGRAM)
  ], concat([u32(index), u32(combinations), commitment, proofBytes(entryProof), proofBytes(refundProof)]))
}

// A canopy event keeps the upper nodes on chain. Each proof is the hashes inside the
// coupon's chunk of 1,024, sent whole: the program reads the rest from the canopy.
function bottomProofBytes (proof) {
  if (proof.length !== CANOPY_LEVELS) throw new Error(`A canopy proof has ${CANOPY_LEVELS} hashes`)
  return concat([u32(proof.length), ...proof])
}

export function placeCanopySlipIx ({ player, admin, nonce, commitment, combinations }) {
  const event = eventPda(admin, nonce)
  return ix('place_canopy_slip', [
    signer(player, true), writable(event), writable(vaultPda(event)), writable(canopyPda(event)),
    readonly(gatePda(admin)), writable(radPda(player)), readonly(SYSTEM_PROGRAM)
  ], concat([commitment, u32(combinations)]))
}

export function revealCanopySlipIx ({ caller, admin, nonce, index, owner, combinations, picks, revealNonce, commitment, colors, entryProof, revealProof }) {
  const event = eventPda(admin, nonce)
  return ix('reveal_canopy_slip', [
    signer(caller, false), readonly(event), writable(canopyPda(event))
  ], concat([
    revealArg({ index, owner, combinations, picks, revealNonce, commitment, colors }),
    bottomProofBytes(entryProof), bottomProofBytes(revealProof)
  ]))
}

// An unrevealed coupon scores nothing. Its proof shows the reveal leaf is still empty.
export function scoreCanopySlipIx ({ caller, admin, event, reveal, revealed, revealProof, recount = null }) {
  const accounts = [
    signer(caller, !!recount), writable(event), writable(vaultPda(event)), readonly(canopyPda(event)), writable(schedulePda(admin)),
    writable(kindsPda(admin)), writable(leaguePda())
  ]
  if (recount) {
    accounts.push(
      writable(totalsPda(event)), writable(recountFeePda(event, caller)), readonly(SYSTEM_PROGRAM),
      writable(recount.poster), writable(recount.challenger)
    )
  }
  return ix('score_canopy_slip', accounts, concat([revealArg(reveal), Uint8Array.of(revealed ? 1 : 0), bottomProofBytes(revealProof)]))
}

export function claimCanopySlipIx ({ owner, admin, nonce, reveal, revealProof, capped = false }) {
  const event = eventPda(admin, nonce)
  const accounts = [
    signer(owner, true), readonly(event), writable(vaultPda(event)), writable(canopyPda(event))
  ]
  if (capped) accounts.push(writable(totalsPda(event)))
  return ix('claim_canopy_slip', accounts, concat([revealArg(reveal), bottomProofBytes(revealProof)]))
}

export function challengeIx ({ challenger, event }) {
  return ix('challenge', [
    signer(challenger, true), writable(event), writable(vaultPda(event)), writable(totalsPda(event)), readonly(SYSTEM_PROGRAM)
  ], new Uint8Array())
}

export function finalizeTotalsIx ({ caller, admin, event, poster }) {
  return ix('finalize_totals', [
    signer(caller, true), writable(event), writable(vaultPda(event)), writable(totalsPda(event)), writable(poster),
    writable(schedulePda(admin)), writable(kindsPda(admin)), writable(leaguePda())
  ], new Uint8Array())
}

export function refundCanopySlipIx ({ owner, admin, nonce, index, combinations, commitment, entryProof }) {
  const event = eventPda(admin, nonce)
  return ix('refund_canopy_slip', [
    signer(owner, true), readonly(event), writable(vaultPda(event)), writable(canopyPda(event)),
    writable(radPda(owner)), readonly(SYSTEM_PROGRAM)
  ], concat([u32(index), u32(combinations), commitment, bottomProofBytes(entryProof)]))
}

export function claimIx ({ owner, event, coupon }) {
  return ix('claim', [
    writable(coupon), writable(event), writable(vaultPda(event)), signer(owner, true)
  ], new Uint8Array())
}

export function initLotteryIx (admin) {
  const lottery = lotteryPda(admin)
  return ix('init_lottery', [
    signer(admin, true), writable(lottery), writable(lotteryVaultPda(lottery)), readonly(SYSTEM_PROGRAM)
  ], new Uint8Array())
}

// Legacy transaction message. The fee payer is account 0 and stays writable.
export function compileMessage (feePayer, instructions, blockhash) {
  const metas = new Map()
  const touch = (pubkey, isSigner, isWritable) => {
    const current = metas.get(pubkey) || { isSigner: false, isWritable: false }
    current.isSigner = current.isSigner || isSigner
    current.isWritable = current.isWritable || isWritable
    metas.set(pubkey, current)
  }
  touch(feePayer, true, true)
  for (const instruction of instructions) {
    touch(instruction.programId, false, false)
    for (const account of instruction.accounts) touch(account.pubkey, account.isSigner, account.isWritable)
  }
  const groups = [[], [], [], []]
  for (const [pubkey, meta] of metas) {
    if (pubkey === feePayer) continue
    groups[(meta.isSigner ? 0 : 2) + (meta.isWritable ? 0 : 1)].push(pubkey)
  }
  const keys = [feePayer, ...groups.flat()]
  const at = pubkey => {
    const index = keys.indexOf(pubkey)
    if (index < 0) throw new Error(`Missing account ${pubkey}`)
    return index
  }
  const compiled = instructions.map(instruction => Uint8Array.from([
    at(instruction.programId),
    ...compactU16(instruction.accounts.length),
    ...instruction.accounts.map(account => at(account.pubkey)),
    ...compactU16(instruction.data.length),
    ...instruction.data
  ]))
  const signers = [feePayer, ...groups[0], ...groups[1]]
  return {
    signers,
    message: concat([
      Uint8Array.of(signers.length, groups[1].length, groups[3].length),
      compactU16(keys.length),
      ...keys.map(key => base58Decode(key, 32)),
      base58Decode(blockhash, 32),
      compactU16(compiled.length),
      ...compiled
    ])
  }
}

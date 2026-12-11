import assert from 'node:assert/strict'
import test from 'node:test'
import { totalsSignatureLocks } from '../src/services/program.js'

const admin = 'admin'
const cosigner = 'cosigner'

test('the first signature does not lock', () => {
  assert.equal(totalsSignatureLocks({
    wallet: admin, members: [admin, cosigner], threshold: 2, approvals: 0, sameList: true
  }), false)
})

test('a browser signature locks once the other signer has approved the same list', () => {
  assert.equal(totalsSignatureLocks({
    wallet: admin, members: [admin, cosigner], threshold: 2, approvals: 2, sameList: true
  }), true)
})

test('a different list does not lock on top of the old approvals', () => {
  assert.equal(totalsSignatureLocks({
    wallet: admin, members: [admin, cosigner], threshold: 2, approvals: 2, sameList: false
  }), false)
})

test('the parking account reads as an amount and one event type', async () => {
  const { decodeParked, parkingTaken } = await import('../src/services/program.js')
  // The account as it stood on devnet: 25.5879 SOL parked for the next Wildcard event (kind 2).
  const data = Uint8Array.from('1fd57bbbba16da9b605e28f50500000240c80b0000000000'.match(/../g).map(byte => parseInt(byte, 16)))
  const parked = decodeParked(data)
  assert.equal(parked.amount, 25_587_900_000n)
  assert.equal(parked.kind, 2)
  // A Saturday (0) or Sprint (3) rollover cannot be parked beside it. A Wildcard one can.
  assert.equal(parkingTaken(parked, 0), true)
  assert.equal(parkingTaken(parked, 3), true)
  assert.equal(parkingTaken(parked, 2), false)
  // An empty or missing account takes any type.
  assert.equal(parkingTaken(decodeParked(null), 0), false)
  assert.equal(parkingTaken({ amount: 0n, kind: 2 }, 0), false)
})

import axios from 'axios'

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '',
  timeout: 30000,
  withCredentials: true
})

let onUnauthorized = () => {}

export function setUnauthorizedHandler (fn) {
  onUnauthorized = fn
}

api.interceptors.request.use(config => {
  config.sentAt = Date.now()
  return config
})

api.interceptors.response.use(
  response => response,
  error => {
    const url = error.config?.url || ''
    if (error.response?.status === 401 && !url.includes('/api/auth/')) {
      onUnauthorized(error.config?.sentAt ?? 0)
    }
    return Promise.reject(new Error(error.response?.data?.error || error.message))
  }
)

const data = promise => promise.then(res => res.data)

export const healthApi = {
  check: () => data(api.get('/health'))
}

export const configApi = {
  get: () => data(api.get('/api/config'))
}

export const authApi = {
  nonce: publicKey => data(api.post('/api/auth/nonce', { publicKey })),
  login: (publicKey, nonce, signature, signedMessage) => data(api.post('/api/auth/login', { publicKey, nonce, signature, signedMessage })),
  logout: () => api.post('/api/auth/logout'),
  me: () => data(api.get('/api/me')),
  updateProfile: displayName => data(api.put('/api/me', { displayName }))
}

export const userApi = {
  list: () => data(api.get('/api/users')),
  update: (wallet, displayName) => data(api.put(`/api/users/${wallet}`, { displayName })),
  remove: wallet => api.delete(`/api/users/${wallet}`)
}

export const eventApi = {
  list: () => data(api.get('/api/events')),
  leaderboard: span => data(api.get('/api/leaderboard', { params: { span } })),
  get: id => data(api.get(`/api/events/${id}`)),
  create: event => data(api.post('/api/events', event)),
  remove: id => api.delete(`/api/events/${id}`),
  setGames: (id, games) => data(api.put(`/api/events/${id}/games`, { games })),
  setChain: (id, chain) => data(api.put(`/api/events/${id}/chain`, chain)),
  syncChain: id => data(api.post(`/api/events/${id}/chain/sync`)),
  // Drawing cancelled games searches devnet blocks, which can take a while on the public RPC.
  setResults: (id, results) => data(api.post(`/api/events/${id}/results`, { results }, { timeout: 150000 })),
  payouts: id => data(api.get(`/api/events/${id}/payouts`)),
  projection: id => data(api.get(`/api/events/${id}/projection`)),
  totals: id => data(api.get(`/api/events/${id}/totals`)),
  lockTotals: (id, transaction) => data(api.post(`/api/events/${id}/totals/lock`, { transaction }, { timeout: 60000 })),
  refreshScores: id => data(api.post(`/api/events/${id}/projection/refresh`, null, { timeout: 45000 })),
  refreshOdds: id => data(api.post(`/api/events/${id}/odds/refresh`, null, { timeout: 145000 })),
  searchFixtures: (team, date, away, timezone) => data(api.get('/api/football/fixtures', { params: { team, date, away, timezone } })),
  fixturesOnDate: (date, timezone) => data(api.get('/api/football/fixtures/day', { params: { date, timezone } }))
}

export const revealApi = {
  arm: (coupon, ciphertext) => data(api.post('/api/reveals', { coupon, ciphertext }))
}

export const entryApi = {
  create: (eventId, system, signature) => data(api.post(`/api/events/${eventId}/entries`, { system, signature })),
  recover: (eventId, system, signature) => data(api.post(`/api/events/${eventId}/payment-recoveries`, { system, signature })),
  mine: () => data(api.get('/api/entries'))
}

export const lotteryApi = {
  get: () => data(api.get('/api/lottery'))
}

export const reductionApi = {
  list: eventId => data(api.get('/api/reductions', { params: { eventId } })),
  create: (eventId, pieces) => data(api.post('/api/reductions', { eventId, pieces })),
  mark: (id, piece, signature, slipIndex) => data(api.patch(`/api/reductions/${id}`, { piece, signature, slipIndex })),
  remove: id => api.delete(`/api/reductions/${id}`)
}

export const couponApi = {
  list: () => data(api.get('/api/coupons')),
  save: coupon => data(api.put('/api/coupons', coupon)),
  saveMany: coupons => data(api.put('/api/coupons/batch', { coupons })),
  remove: id => data(api.delete('/api/coupons', { params: { id } }))
}

export const slipApi = {
  get: event => data(api.get('/api/slip-archive', { params: { event } })),
  // Coupons from..to-1 only. A proof on an event with a canopy needs one chunk.
  range: (event, from, to) => data(api.get('/api/slip-archive', { params: { event, from, to } })),
  // One wallet's coupons, with the reveal, claim and refund of each.
  mine: (event, owner) => data(api.get('/api/slip-archive', { params: { event, owner } })),
  ingest: signature => data(api.post('/api/slip-archive', { signature }))
}

export const recoveryApi = {
  list: () => data(api.get('/api/payment-recoveries')),
  refund: (signature, refundSignature) => data(api.put(`/api/payment-recoveries/${signature}`, { refundSignature }))
}

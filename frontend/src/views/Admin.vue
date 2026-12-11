<template>
  <v-container class="py-6">
    <v-card>
      <v-card-title class="d-flex align-center flex-wrap ga-2">
        <v-icon color="warning" class="mr-2">mdi-shield-crown</v-icon>
        Events
        <v-spacer />
        <v-btn color="primary" prepend-icon="mdi-plus" @click="openCreate">Create event</v-btn>
      </v-card-title>
      <v-card-subtitle>
        Games can be set once while the event is a draft. Results can be set once, after the start time.
        An event can be deleted while it is not on chain, has no coupons, and has no results.
      </v-card-subtitle>
      <v-alert
        v-for="event in blockedEvents" :key="event.id" type="warning" variant="tonal"
        class="mx-4 mb-2" density="compact"
      >
        {{ event.title }}: {{ event.autoResolveBlock }}
      </v-alert>

      <v-data-table class="phone-stack" :headers="headers" :items="events" :loading="loading" :sort-by="[{ key: 'createdAt', order: 'desc' }]" item-value="id">
        <template #[`item.title`]="{ value }">
          <span class="cell-label">Title</span>{{ value }}
        </template>
        <template #[`item.status`]="{ value }">
          <span class="cell-label">Status</span>
          <v-chip :color="statusColors[value]" size="small" variant="flat">{{ value }}</v-chip>
        </template>
        <template #[`item.gameCount`]="{ value }">
          <span class="cell-label">Games</span>{{ value }}
        </template>
        <template #[`item.startTime`]="{ value }">
          <span class="cell-label">Entries close</span>{{ formatDate(value) }}
        </template>
        <template #[`item.actions`]="{ item }">
          <v-btn icon="mdi-eye" size="small" variant="text" title="Details" @click="openDetails(item)" />
          <v-btn
            v-if="item.status === 'completed' && !item.chain" icon="mdi-cash-multiple" size="small" variant="text"
            color="success" title="Payouts" @click="openDetails(item)"
          />
          <v-btn
            v-if="item.chain" icon="mdi-safe" size="small" variant="text"
            color="primary" title="Vault: results, refunds, rollover" @click="openDetails(item)"
          />
          <v-btn
            v-if="item.status === 'open' && !item.chain && !item.couponsSold" icon="mdi-safe-square-outline" size="small" variant="text"
            color="primary" title="Move this event to an on-chain vault" :loading="publishing === item.id" @click="publishVault(item)"
          />
          <v-btn
            v-if="item.status === 'draft'" icon="mdi-format-list-numbered" size="small" variant="text"
            color="success" title="Set games" @click="openGames(item)"
          />
          <v-btn
            v-if="item.status === 'closed' && !item.chain" icon="mdi-flag-checkered" size="small" variant="text"
            color="warning" title="Set results" @click="openResults(item)"
          />
          <v-btn
            v-if="canDelete(item)" icon="mdi-delete" size="small" variant="text"
            color="error" title="Delete this event" @click="confirmDelete(item)"
          />
        </template>
      </v-data-table>
    </v-card>

    <v-card class="mt-4">
      <v-card-title>Payment recoveries</v-card-title>
      <v-card-subtitle>Finalized payments that did not become coupons. Refunds are verified on devnet before being marked complete.</v-card-subtitle>
      <v-card-text>
        <v-alert v-if="recoveries.length && auth.wallet !== config?.treasuryWallet" type="warning" variant="tonal" class="mb-3">
          Connect the configured treasury wallet to send these refunds.
        </v-alert>
        <p v-if="recoveries.length === 0" class="text-medium-emphasis">No refunds are waiting.</p>
        <v-table v-else class="phone-stack" density="compact">
          <thead><tr><th>Wallet</th><th>Event</th><th>Amount</th><th /></tr></thead>
          <tbody>
            <tr v-for="recovery in recoveries" :key="recovery.signature">
              <td><span class="cell-label">Wallet</span><code>{{ recovery.walletAddress }}</code></td>
              <td><span class="cell-label">Event</span><code>{{ recovery.eventId }}</code></td>
              <td><span class="cell-label">Amount</span>{{ formatSol(recovery.lamports) }}</td>
              <td class="text-right">
                <v-btn
                  color="warning" size="small" variant="flat"
                  :disabled="auth.wallet !== config?.treasuryWallet"
                  :loading="refunding === recovery.signature"
                  @click="refundRecovery(recovery)"
                >
                  Refund
                </v-btn>
              </td>
            </tr>
          </tbody>
        </v-table>
      </v-card-text>
    </v-card>

    <v-dialog v-model="createDialog" max-width="600">
      <v-card title="Create event">
        <v-card-text>
          <v-form ref="createForm" v-model="createValid">
            <div class="text-caption text-medium-emphasis mb-2">Event type</div>
            <v-row dense>
              <v-col v-for="item in EVENT_TYPE_LIST" :key="item.id" cols="12" sm="4">
                <v-card
                  class="type-choice pa-3" :variant="newEvent.type === item.id ? 'tonal' : 'outlined'"
                  :color="newEvent.type === item.id ? 'primary' : undefined" @click="selectType(item.id)"
                >
                  <v-icon :icon="item.icon" :color="item.color" size="22" />
                  <div class="text-subtitle-2 mt-2">{{ item.name }}</div>
                  <div class="text-caption">{{ typeBlurb(item) }}</div>
                </v-card>
              </v-col>
            </v-row>
            <p class="text-caption text-medium-emphasis mt-2 mb-4">
              An unclaimed jackpot rolls over to the next {{ eventTypeOf(newEvent).short }} event.
              <template v-if="newEvent.league"> A league event is the exception: its jackpot returns to the league vault.</template>
              <template v-if="parkSource"> Creating this event moves the settled rollover into it in the same transaction.</template>
            </p>
            <v-text-field v-model="newEvent.title" label="Title" :rules="[required, v => v.length <= 120 || 'Max 120 characters']" />
            <v-textarea v-model="newEvent.description" label="Description" rows="3" :rules="[v => v.length <= 1000 || 'Max 1000 characters']" />
            <v-text-field
              v-model.number="newEvent.gameCount" label="Number of games" type="number"
              :min="typeSpec.minGames" :max="typeSpec.maxGames" step="1" :disabled="typeSpec.locked"
              :rules="[v => (v >= typeSpec.minGames && v <= typeSpec.maxGames) || `Between ${typeSpec.minGames} and ${typeSpec.maxGames} games`, integerRule]"
              :hint="typeSpec.locked ? `${typeSpec.name} always has ${typeSpec.games} games` : 'Sprint: set the price and prize tiers below'" persistent-hint
              @update:model-value="resetTiers"
            />
            <v-switch
              v-if="!isSpecial" v-model="newEvent.customRules" label="Custom price and prize tiers"
              color="primary" density="compact" hide-details class="mt-2" @update:model-value="resetTiers"
            />
            <v-checkbox v-model="newEvent.league" label="League event, entered with RAD" density="compact" hide-details class="mt-2" @update:model-value="resetTiers" />
            <div v-if="newEvent.league" class="text-caption text-medium-emphasis mb-2">
              Players spend RAD. The prize is the SOL already collected in the league vault, and an unwon jackpot feeds the next league event.
            </div>
            <template v-if="isSpecial || newEvent.customRules || newEvent.league">
              <v-text-field
                v-model.number="newEvent.priceSol" :label="newEvent.league ? 'Coupon price (RAD)' : 'Coupon price (SOL)'" type="number" :step="newEvent.league ? 1 : 0.001" min="0" class="mt-4"
                :rules="[newEvent.league ? v => (v >= 1 && v <= 1000) || 'Between 1 and 1000 RAD' : v => (v > 0 && v <= 10) || 'Between 0 and 10 SOL']"
              />
              <div class="text-subtitle-2 mb-2">
                Prize tiers ({{ tierTotal }}% of {{ newEvent.league ? 100 : (config?.tierPercentTotal ?? 90) }}% allocated<span v-if="!newEvent.league">, the house keeps {{ config?.houseCutPercent ?? 5 }}% and the league vault keeps {{ config?.leagueCutPercent ?? 5 }}%</span>)
              </div>
              <v-row v-for="(tier, index) in newEvent.tiers" :key="index" dense align="center">
                <v-col cols="5">
                  <v-text-field
                    v-model.number="tier.correct" label="Correct picks" type="number" step="1" density="compact"
                    hide-details="auto" :disabled="index === 0" :rules="[integerRule]"
                  />
                </v-col>
                <v-col cols="5">
                  <v-text-field
                    v-model.number="tier.percent" label="Percent" type="number" step="1" suffix="%" density="compact"
                    hide-details="auto" :rules="[integerRule]"
                  />
                </v-col>
                <v-col cols="2">
                  <v-btn v-if="index > 0" icon="mdi-delete" size="small" variant="text" @click="newEvent.tiers.splice(index, 1)" />
                </v-col>
              </v-row>
              <v-btn size="small" variant="text" prepend-icon="mdi-plus" class="mt-1" @click="newEvent.tiers.push({ correct: newEvent.gameCount - newEvent.tiers.length, percent: 0 })">
                Add tier
              </v-btn>
              <v-alert v-if="tierError" type="error" variant="tonal" density="compact" class="mt-2">{{ tierError }}</v-alert>
            </template>
            <v-text-field
              v-model="newEvent.startTime" label="Start time (entries close)" type="datetime-local"
              :rules="[required, v => new Date(v) > new Date() || 'Must be in the future']"
            />
            <v-text-field
              v-model="newEvent.endTime" label="End time" type="datetime-local"
              :rules="[required, v => new Date(v) > new Date(newEvent.startTime) || 'Must be after start time']"
            />
            <v-text-field
              v-model.number="newEvent.minRows" label="Minimum rows per coupon" type="number" min="1" max="44000" step="1"
              :rules="[v => Number.isInteger(v) && v >= 1 && v <= 44000 || 'Between 1 and 44,000 rows']"
              hint="A coupon with fewer kept rows is refused. Raise this as the app grows." persistent-hint
            />
            <v-text-field
              v-model.number="newEvent.maxCoupons" label="Maximum coupons" type="number" min="1" max="1000000" step="1"
              :rules="[v => Number.isInteger(v) && v >= 1 && v <= 1000000 || 'Between 1 and 1,000,000 coupons']"
              hint="The event is full at this many coupons and takes no more entries. An event holds at most 1,000,000. The default is 250,000." persistent-hint
            />
            <v-text-field
              v-model.number="newEvent.disputeMin" label="Minimum challenge bond (SOL)" type="number" min="1" max="100" step="1"
              :rules="[v => Number.isInteger(v) && v >= 1 && v <= 100 || 'Whole SOL from 1 to 100']"
              hint="The bond is 10% of the player pot, clamped between this minimum and the maximum. A pot of 100 SOL or less locks the minimum, 250 SOL locks 25 SOL, and 500 SOL or more locks the maximum." persistent-hint
            />
            <v-text-field
              v-model.number="newEvent.disputeMax" label="Maximum challenge bond (SOL)" type="number" min="1" max="100" step="1"
              :rules="[v => Number.isInteger(v) && v >= 1 && v <= 100 || 'Whole SOL from 1 to 100', v => v >= newEvent.disputeMin || 'The minimum cannot be above the maximum']"
              hint="Whole SOL from 1 to 100." persistent-hint
            />
            <v-alert v-if="Number.isInteger(newEvent.disputeMin) && newEvent.disputeMin < 10" type="warning" variant="tonal" density="compact" class="mt-2">
              A minimum under 10 SOL does not cover the fees of a recount at 1,000,000 coupons.
            </v-alert>
            <v-checkbox v-model="newEvent.autoResolve" label="Auto resolve" density="compact" hide-details class="mt-2" />
            <div class="text-caption text-medium-emphasis mb-2">
              When this is on, finished matches settle the round. A match still in play waits. Turn it off to set 1, X, 2 or C yourself.
            </div>
          </v-form>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="createDialog = false">Cancel</v-btn>
          <v-btn color="primary" variant="flat" :disabled="!createValid || !!tierError" :loading="saving" @click="createEvent">Create</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="gamesDialog" max-width="800" scrollable>
      <v-card :title="`Games for ${selected?.title}`">
        <v-card-text>
          <v-alert type="warning" variant="tonal" density="compact" class="mb-4">
            Games cannot be changed after they are saved.
          </v-alert>
          <v-form v-model="gamesValid">
            <p class="text-caption text-medium-emphasis mb-2">
              Kickoffs must be between the event start ({{ formatDate(selected?.startTime) }}) and end. Entries close at the event start.
            </p>
            <p class="text-caption text-medium-emphasis mb-2">
              Show games lists matches on that date that have not kicked off, bigger leagues first. Tick the ones for this coupon. A game without a fixture has no live score.
            </p>
            <v-row dense align="center">
              <v-col cols="12" sm="4">
                <v-text-field v-model="fixtureDate" label="Match date" type="date" density="compact" hide-details />
              </v-col>
              <v-col cols="12" sm="8">
                <v-btn type="button" size="small" variant="tonal" prepend-icon="mdi-soccer" :loading="loadingFixtures" @click="loadDayFixtures">
                  Show games
                </v-btn>
              </v-col>
            </v-row>
            <p class="text-caption text-medium-emphasis mb-2">
              {{ pickedFixtures }} of {{ selected?.gameCount }} on the coupon<span v-if="dayFixtures.length"> · {{ dayFixtures.length }} games on this date</span>
            </p>
            <v-text-field
              v-if="dayFixtures.length" v-model="fixtureQuery" label="Filter by team or league" density="compact"
              hide-details clearable class="mb-2"
            />
            <p v-if="fixtureMessage" class="text-caption text-warning mb-2">{{ fixtureMessage }}</p>
            <v-sheet v-if="shownFixtures.length" :key="fixtureDate" border rounded class="fixture-list mb-4">
              <div v-for="hit in shownFixtures" :key="hit.id" class="fixture-row">
                <v-checkbox
                  :model-value="rowForFixture(hit.id) >= 0"
                  :disabled="fixtureDisabled(hit)"
                  :label="`${hit.home} vs ${hit.away}`"
                  density="compact" hide-details
                  @update:model-value="checked => toggleFixture(hit, !!checked)"
                />
                <div class="text-caption text-medium-emphasis fixture-meta">
                  {{ hit.league }} · {{ formatDate(hit.kickoff) }}
                  <span v-if="hit.status && hit.status !== 'NS' && hit.status !== 'TBD'"> · {{ hit.status }}</span>
                  <span v-if="!kickoffInEvent(hit)" class="text-warning"> · outside this event</span>
                </div>
              </div>
            </v-sheet>
            <p v-else-if="dayFixtures.length" class="text-caption text-medium-emphasis mb-4">No games match that filter.</p>
            <v-row v-for="(game, index) in newGames" :key="index" dense align="center">
              <v-col cols="12" sm="1" class="text-medium-emphasis">{{ index + 1 }}.</v-col>
              <v-col cols="12" sm="4"><v-text-field v-model="game.homeTeam" label="Home team" density="compact" :rules="[required]" /></v-col>
              <v-col cols="12" sm="4"><v-text-field v-model="game.awayTeam" label="Away team" density="compact" :rules="[required]" /></v-col>
              <v-col cols="12" sm="3"><v-text-field v-model="game.kickoff" label="Kickoff" type="datetime-local" density="compact" :rules="[required]" /></v-col>
              <v-col cols="12" class="pt-0">
                <div class="d-flex flex-wrap align-center ga-2">
                  <v-btn type="button" size="small" variant="tonal" :loading="game.searching" @click="findFixture(index)">Find fixture</v-btn>
                  <span v-if="game.fixtureId" class="text-caption">Fixture {{ game.fixtureId }}</span>
                  <v-btn v-if="game.fixtureId" size="x-small" variant="text" @click="game.fixtureId = 0">Unlink</v-btn>
                </div>
                <p v-if="game.message" class="text-caption mt-2 mb-1" :class="game.hits.length ? 'text-medium-emphasis' : 'text-warning'">
                  {{ game.message }}
                </p>
                <v-btn
                  v-for="hit in game.hits" :key="hit.id" block size="small" variant="outlined" class="mt-1 justify-start"
                  @click="useFixture(index, hit)"
                >
                  {{ hit.home }} vs {{ hit.away }} · {{ hit.league }} · {{ formatDate(hit.kickoff) }}
                </v-btn>
              </v-col>
            </v-row>
          </v-form>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="gamesDialog = false">Cancel</v-btn>
          <v-btn color="primary" variant="flat" :disabled="!gamesValid" :loading="saving" @click="saveGames">Save games</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="resultsDialog" max-width="800" scrollable>
      <v-card :title="`Results for ${selected?.title}`">
        <v-card-text>
          <v-alert type="warning" variant="tonal" density="compact" class="mb-4">
            Results cannot be changed after they are saved.
          </v-alert>
          <p class="text-caption text-medium-emphasis mb-4">
            For a cancelled or postponed game choose Cancelled. Its result is drawn at random, weighted by how the
            coupons picked it, from the first devnet block 1 hour after kickoff. This is allowed from then on.
          </p>
          <div v-for="(game, index) in selected?.games" :key="index" class="mb-2">
            <div class="text-subtitle-1 d-flex align-center flex-wrap ga-2">
              {{ index + 1 }}. {{ game.homeTeam }} vs {{ game.awayTeam }}
              <MatchScore :game="standing?.games?.[index]" :kickoff="game.kickoff" />
              <strong v-if="standing?.games?.[index]?.projected">{{ standing.games[index].projected }}</strong>
            </div>
            <v-radio-group v-model="results[index]" inline hide-details>
              <v-radio v-for="o in outcomes" :key="o.value" :label="o.label" :value="o.value" />
              <v-radio label="Cancelled" value="C" color="warning" :disabled="!canDraw(game)" />
            </v-radio-group>
            <div v-if="!canDraw(game)" class="text-caption text-medium-emphasis">
              Can be marked cancelled from {{ formatDate(drawTime(game)) }}
            </div>
          </div>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="resultsDialog = false">Cancel</v-btn>
          <v-btn color="primary" variant="flat" :disabled="!resultsComplete" :loading="saving" @click="saveResults">
            Save results
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog :model-value="!!details" max-width="700" scrollable @update:model-value="details = null">
      <v-card v-if="details" :title="details.title" :subtitle="details.description">
        <v-card-text>
          <p><strong>Status:</strong> {{ details.status }}</p>
          <p><strong>Start (entries close):</strong> {{ formatDate(details.startTime) }}</p>
          <p><strong>End:</strong> {{ formatDate(details.endTime) }}</p>
          <p><strong>Coupon price:</strong> {{ formatSol(details.couponPriceLamports) }} · <strong>Coupons sold:</strong> {{ details.couponsSold }}</p>
          <p><strong>Minimum rows:</strong> {{ details.minRows || 1 }} · <strong>Maximum coupons:</strong> {{ (details.maxCoupons || 1048576).toLocaleString() }}</p>
          <p><strong>Tiers:</strong> {{ details.tiers.map(t => `${t.correct} correct ${t.percent}%`).join(', ') }}</p>
          <p v-if="details.rolloverInLamports"><strong>Rollover received:</strong> {{ formatSol(details.rolloverInLamports) }}</p>
          <p class="mb-4"><strong>Created by:</strong> <code>{{ details.createdBy }}</code></p>
          <VaultPanel v-if="details.chain" :event="details" class="mb-4" @changed="loadEvents" />
          <p v-if="details.games.length === 0" class="text-medium-emphasis">No games yet.</p>
          <v-table v-else density="compact">
            <thead><tr><th>#</th><th>Home</th><th>Away</th><th>Kickoff</th><th>Result</th></tr></thead>
            <tbody>
              <tr v-for="(game, index) in details.games" :key="index">
                <td>{{ index + 1 }}</td>
                <td>{{ game.homeTeam }}</td>
                <td>{{ game.awayTeam }}</td>
                <td>{{ formatDate(game.kickoff) }}</td>
                <td>
                  <template v-if="game.result">
                    {{ game.result === 'C' ? 'Void' : (outcomeLabels[game.result] || game.result) }}
                    <v-chip v-if="game.cancelled && game.result !== 'C'" size="x-small" color="warning" class="ml-1">drawn</v-chip>
                  </template>
                  <template v-else>
                    <MatchScore :game="standing?.games?.[index]" :kickoff="game.kickoff" />
                    <strong v-if="standing?.games?.[index]?.projected" class="ml-2">{{ standing.games[index].projected }}</strong>
                    <span v-else>—</span>
                  </template>
                </td>
              </tr>
            </tbody>
          </v-table>

          <template v-if="details.settlement">
            <div class="text-subtitle-1 mt-4">Settlement</div>
            <p>
              Sales {{ formatSol(details.settlement.salesLamports) }} · rollover in {{ formatSol(details.settlement.rolloverInLamports) }} ·
              house {{ formatSol(details.settlement.houseLamports) }} · to winners {{ formatSol(details.settlement.paidLamports) }} ·
              rollover out {{ formatSol(details.settlement.rolloverOutLamports) }}
            </p>
            <div class="text-subtitle-1 mt-4">Payouts to send from the treasury</div>
            <v-progress-linear v-if="!payouts" indeterminate />
            <p v-else-if="payouts.length === 0" class="text-medium-emphasis">No winners in this event.</p>
            <v-table v-else density="compact">
              <thead><tr><th>Wallet</th><th>Winning coupons</th><th>Amount</th></tr></thead>
              <tbody>
                <tr v-for="p in payouts" :key="p.walletAddress">
                  <td><code>{{ p.walletAddress }}</code></td>
                  <td>{{ p.winningCoupons }}</td>
                  <td>{{ formatSol(p.winningsLamports) }}</td>
                </tr>
              </tbody>
            </v-table>
          </template>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="details = null">Close</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="deleteDialog" max-width="480">
      <v-card title="Delete event">
        <v-card-text>
          Delete {{ selected?.title }}? This cannot be undone.
          <span v-if="selected?.rolloverInLamports">
            Rollover of {{ formatSol(selected.rolloverInLamports) }} goes back to the next treasury event.
          </span>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="deleteDialog = false">Cancel</v-btn>
          <v-btn color="error" variant="flat" :loading="saving" @click="deleteEvent">Delete</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import MatchScore from '@/components/MatchScore.vue'
import VaultPanel from '@/components/VaultPanel.vue'
import { eventApi, recoveryApi } from '@/services/api'
import {
  MAX_OPEN_VAULT_EVENTS, RESULT_COSIGNER, computeBudgetIx, createEventIx, eventPda, fetchSchedule, fetchWaitingRollovers, forwardRolloverIx, sendProgramTransaction, signersPda, vaultSchedule
} from '@/services/program'
import { EVENT_TYPE_LIST, EVENT_TYPES, eventTypeOf, kindOf } from '@/services/eventTypes'
import { getAccount, sendPayment, waitForConfirmation } from '@/services/solana'
import { auth, loadConfig } from '@/stores/auth'
import { notify, notifyError } from '@/stores/notify'
import { formatDate, formatSol, outcomeLabels, outcomes, shortAddress, statusColors, toLocalInput } from '@/utils/format'

const DRAW_DELAY_MS = 60 * 60 * 1000

const headers = [
  { title: 'Title', key: 'title' },
  { title: 'Status', key: 'status' },
  { title: 'Games', key: 'gameCount' },
  { title: 'Entries close', key: 'startTime' },
  { title: '', key: 'actions', sortable: false, align: 'end' }
]
const required = v => !!v?.trim?.() || 'Required'
const integerRule = v => Number.isInteger(v) || 'Must be a whole number'

const events = ref([])
const blockedEvents = computed(() => events.value.filter(event => event.autoResolveBlock))
const loading = ref(false)
const newestFirst = (a, b) => new Date(b.createdAt || b.startTime) - new Date(a.createdAt || a.startTime)
const saving = ref(false)
const selected = ref(null)
const details = ref(null)
const payouts = ref(null)
const standing = ref(null)
const config = computed(() => auth.config)
const recoveries = ref([])
const refunding = ref(null)
const publishing = ref(null)

const createDialog = ref(false)
const createValid = ref(false)
const newEvent = ref({})
const route = useRoute()
const router = useRouter()
const parkSource = ref('')
const parkKey = id => `sol.parkInto.${id}`
const typeSpec = computed(() => eventTypeOf(newEvent.value))
const isSpecial = computed(() => !typeSpec.value.locked)
const tierTotal = computed(() => (newEvent.value.tiers ?? []).reduce((sum, t) => sum + (Number(t.percent) || 0), 0))
const tierError = computed(() => {
  if (!isSpecial.value && !newEvent.value.customRules && !newEvent.value.league) return ''
  const tiers = newEvent.value.tiers ?? []
  const counts = tiers.map(t => t.correct)
  if (tiers.some(t => !(t.correct >= 1 && t.correct <= newEvent.value.gameCount))) return 'Correct picks must be between 1 and the number of games'
  if (tiers.some(t => !Number.isInteger(t.correct) || !Number.isInteger(t.percent))) return 'Correct picks and percentages must be whole numbers'
  if (new Set(counts).size !== counts.length) return 'Each number of correct picks can only appear once'
  if (tiers.some(t => !(t.percent >= 1))) return 'Every tier needs a positive percentage'
  const target = newEvent.value.league ? 100 : (config.value?.tierPercentTotal ?? 90)
  if (tierTotal.value !== target) return `Tiers must add up to ${target}%`
  return ''
})

// Standard split (50/25/15/5) shifted to the chosen number of games; the admin can adjust it.
function resetTiers () {
  const n = newEvent.value.gameCount
  if (newEvent.value.league) {
    newEvent.value.priceSol = 1
    newEvent.value.tiers = n >= 10
      ? [{ correct: n, percent: 50 }, { correct: n - 1, percent: 25 }, { correct: n - 2, percent: 15 }, { correct: n - 3, percent: 10 }]
      : [{ correct: n, percent: 100 }]
    return
  }
  const percents = (config.value?.defaultTiers ?? []).map(t => t.percent)
  newEvent.value.tiers = percents.map((percent, i) => ({ correct: n - i, percent })).filter(t => t.correct > 0)
}

const gamesDialog = ref(false)
const gamesValid = ref(false)
const newGames = ref([])
const fixtureDate = ref('')
const dayFixtures = ref([])
const fixtureQuery = ref('')
const fixtureMessage = ref('')
const loadingFixtures = ref(false)
const pickedFixtures = computed(() => newGames.value.filter(game => game.fixtureId).length)
const shownFixtures = computed(() => {
  const query = fixtureQuery.value.trim().toLowerCase()
  if (!query) return dayFixtures.value
  return dayFixtures.value.filter(hit => `${hit.home} ${hit.away} ${hit.league}`.toLowerCase().includes(query))
})

const resultsDialog = ref(false)
const deleteDialog = ref(false)

function canDelete (event) {
  return !event.chain && !event.couponsSold && event.status !== 'completed'
}

function confirmDelete (event) {
  selected.value = event
  deleteDialog.value = true
}

function deleteEvent () {
  return save(() => eventApi.remove(selected.value.id), 'Event deleted', () => { deleteDialog.value = false })
}
const results = ref([])
const resultsComplete = computed(() =>
  selected.value && results.value.filter(Boolean).length === selected.value.games.length)

async function loadEvents () {
  loading.value = true
  try {
    events.value = (await eventApi.list()).sort(newestFirst)
  } catch (error) {
    notifyError(error)
  } finally {
    loading.value = false
  }
}

// The nonce of a vault created on chain is kept until the backend accepts it, so a failed
// save can be retried without creating a second vault.
const pendingVaultKey = (eventId, wallet) => `sol.pendingVault.${eventId}.${wallet}`

// One transaction has room for the new event and this many rollovers.
const MAX_ROLLOVER_SOURCES = 5

// The settled events whose rollover moves into a new event of this type: the one the admin
// started from, then any other event of the same type that is still holding one.
async function rolloverSources (rpcUrl, from, kind) {
  const waiting = await fetchWaitingRollovers(rpcUrl, auth.wallet, kind)
  // A rollover that has already moved, or one from another event type, is simply not in the list.
  return [...waiting.filter(event => event.address === from), ...waiting.filter(event => event.address !== from)].slice(0, MAX_ROLLOVER_SOURCES)
}

async function publishVault (item) {
  publishing.value = item.id
  let parkedThisVault = false
  try {
    await loadConfig()
    const rpcUrl = config.value.solanaRpcUrl
    const schedule = vaultSchedule(item)
    const cosigner = config.value.resultCosigner || RESULT_COSIGNER
    let nonce = Number(localStorage.getItem(pendingVaultKey(item.id, auth.wallet))) || 0
    if (!nonce || !await getAccount(rpcUrl, eventPda(auth.wallet, nonce))) {
      const open = (await fetchSchedule(rpcUrl, auth.wallet)).entries.length
      if (open >= MAX_OPEN_VAULT_EVENTS) {
        throw new Error(`This wallet already has ${open} unresolved vault events, the program limit. Resolve or cancel one first.`)
      }
      const parkFrom = localStorage.getItem(parkKey(item.id)) || ''
      const typeName = eventTypeOf(item).short
      // The rollover goes straight from each settled event into the new one. Nothing is parked,
      // so it does not matter what the parking account already holds, and every settled event
      // of this type that still has a rollover is emptied in the same transaction.
      const sources = parkFrom ? await rolloverSources(rpcUrl, parkFrom, kindOf(item)) : []
      const moved = sources.reduce((sum, source) => sum + source.rolloverOut, 0n)
      parkedThisVault = sources.length > 0
      const what = sources.length === 1 ? 'the rollover' : `${sources.length} rollovers`
      const ask = sources.length
        ? `Open the next ${typeName} vault and move ${what} (${formatSol(Number(moved))}) into it, with ${shortAddress(cosigner)} as the second result signer?`
        : `Create the vault with ${shortAddress(cosigner)} as the second result signer? Entries then pay only the program.`
      if (!confirm(ask)) return
      nonce = Date.now()
      localStorage.setItem(pendingVaultKey(item.id, auth.wallet), String(nonce))
      const create = createEventIx({
        admin: auth.wallet,
        other: cosigner,
        nonce,
        ...schedule,
        gameCount: item.gameCount,
        price: item.couponPriceLamports,
        tiers: item.tiers,
        league: !!item.league,
        kind: kindOf(item),
        minRows: item.minRows || 1,
        maxCoupons: item.maxCoupons || 250_000,
        disputeMin: item.disputeMin || 10,
        disputeMax: item.disputeMax || 50
      })
      const destination = eventPda(auth.wallet, nonce)
      // Each rollover costs about 27,000 compute units, so several need more than the default.
      const withRollover = [
        ...(sources.length > 1 ? [computeBudgetIx(400_000)] : []),
        create,
        ...sources.map(source => forwardRolloverIx({ admin: auth.wallet, source: source.address, destination }))
      ]
      const sent = await sendProgramTransaction(rpcUrl, auth.wallet, sources.length ? withRollover : [create])
      await waitForConfirmation(rpcUrl, sent.signature, sent.lastValidBlockHeight)
    }
    const address = eventPda(auth.wallet, nonce)
    await eventApi.setChain(item.id, { admin: auth.wallet, cosigner, nonce, address, signers: signersPda(address) })
    localStorage.removeItem(pendingVaultKey(item.id, auth.wallet))
    localStorage.removeItem(parkKey(item.id))
    notify(parkedThisVault
      ? `On-chain vault opened and the ${eventTypeOf(item).short} rollover was moved into it.`
      : 'On-chain vault opened. Entries now pay the program, not the treasury.')
    await loadEvents()
  } catch (error) {
    notifyError(error)
  } finally {
    publishing.value = null
  }
}

async function loadRecoveries () {
  try {
    recoveries.value = await recoveryApi.list()
  } catch (error) {
    notifyError(error)
  }
}

async function refundRecovery (recovery) {
  refunding.value = recovery.signature
  try {
    const memo = `sol-refund-v1:${recovery.signature}`
    const sent = await sendPayment(config.value.solanaRpcUrl, auth.wallet, recovery.walletAddress, recovery.lamports, memo)
    await waitForConfirmation(config.value.solanaRpcUrl, sent.signature, sent.lastValidBlockHeight)
    await recoveryApi.refund(recovery.signature, sent.signature)
    notify('Refund finalized and recorded')
    await loadRecoveries()
  } catch (error) {
    notifyError(error)
  } finally {
    refunding.value = null
  }
}

async function save (action, successMessage, closeDialog) {
  saving.value = true
  try {
    await action()
    notify(successMessage)
    closeDialog()
    await loadEvents()
  } catch (error) {
    notifyError(error)
  } finally {
    saving.value = false
  }
}

function nextSaturdayClose () {
  const date = new Date()
  const add = (6 - date.getDay() + 7) % 7 || 7
  date.setDate(date.getDate() + add)
  date.setHours(15, 59, 0, 0)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function typeBlurb (item) {
  if (item.id === 'saturday') return 'Every Saturday · 13 games'
  if (item.id === 'sprint') return 'Any day · 7 to 12 games'
  return 'Any day · 13 games'
}

function selectType (id) {
  const spec = EVENT_TYPES[id] || EVENT_TYPES.saturday
  newEvent.value.type = spec.id
  newEvent.value.gameCount = spec.games
  newEvent.value.customRules = false
  resetTiers()
  if (spec.id === 'saturday') newEvent.value.startTime = nextSaturdayClose()
}

async function openCreate (type = 'saturday') {
  try {
    await loadConfig()
  } catch (error) {
    notifyError(error)
    return
  }
  const spec = EVENT_TYPES[type] || EVENT_TYPES.saturday
  newEvent.value = {
    title: '',
    description: '',
    type: spec.id,
    gameCount: spec.games,
    startTime: spec.id === 'saturday' ? nextSaturdayClose() : '',
    endTime: '',
    customRules: false,
    league: false,
    priceSol: config.value.couponPriceLamports / 1e9,
    tiers: [],
    minRows: 1,
    maxCoupons: 250000,
    disputeMin: 10,
    disputeMax: 50
  }
  resetTiers()
  createDialog.value = true
}

function createEvent () {
  const { title, description, gameCount, startTime, endTime, customRules, league, priceSol, tiers } = newEvent.value
  const body = {
    title,
    description,
    gameCount: Math.round(Number(gameCount)),
    minRows: Math.round(Number(newEvent.value.minRows)),
    maxCoupons: Math.round(Number(newEvent.value.maxCoupons)),
    disputeMin: Math.round(Number(newEvent.value.disputeMin)),
    disputeMax: Math.round(Number(newEvent.value.disputeMax)),
    startTime: new Date(startTime).toISOString(),
    endTime: new Date(endTime).toISOString(),
    league: !!league,
    type: newEvent.value.type || 'saturday'
  }
  if (league) {
    body.couponPriceLamports = Math.round(Number(priceSol))
    body.tiers = tiers.map(t => ({ correct: Math.round(Number(t.correct)), percent: Math.round(Number(t.percent)) }))
  } else if (isSpecial.value || customRules) {
    body.couponPriceLamports = Math.round(priceSol * 1e9)
    // Tiers are int fields on the backend: round defensively in case a tier was left
    // with a fractional percent/correct value (e.g. while rebalancing payouts).
    body.tiers = tiers.map(t => ({ correct: Math.round(Number(t.correct)), percent: Math.round(Number(t.percent)) }))
  }
  const park = parkSource.value
  return save(async () => {
    const created = await eventApi.create(body)
    if (park) {
      localStorage.setItem(parkKey(created.id), park)
      parkSource.value = ''
      await publishVault(created)
    }
  }, 'Event created', () => { createDialog.value = false })
}

function openGames (event) {
  selected.value = event
  const kickoff = toLocalInput(event.startTime)
  newGames.value = Array.from({ length: event.gameCount }, () => ({ homeTeam: '', awayTeam: '', kickoff, fixtureId: 0, hits: [], searching: false, message: '' }))
  fixtureDate.value = kickoff.slice(0, 10)
  dayFixtures.value = []
  fixtureQuery.value = ''
  fixtureMessage.value = ''
  gamesDialog.value = true
}

async function findFixture (index) {
  const game = newGames.value[index]
  const team = game.homeTeam.trim()
  const date = String(game.kickoff || '').slice(0, 10)
  if (team.length < 3 || date.length !== 10) {
    notify('Enter the home team and a kickoff date first', 'warning')
    return
  }
  game.searching = true
  game.message = ''
  game.hits = []
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const found = await eventApi.searchFixtures(team, date, game.awayTeam.trim(), zone)
    game.hits = found.fixtures ?? []
    game.message = found.message || (game.hits.length ? '' : 'No fixture on that date')
  } catch (error) {
    game.message = error?.message || 'The score feed could not be read'
    notifyError(error)
  } finally {
    game.searching = false
  }
}

async function loadDayFixtures () {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fixtureDate.value)) {
    notify('Choose a date first', 'warning')
    return
  }
  loadingFixtures.value = true
  fixtureMessage.value = ''
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const found = await eventApi.fixturesOnDate(fixtureDate.value, zone)
    dayFixtures.value = found.fixtures ?? []
    fixtureQuery.value = ''
    if (!dayFixtures.value.length) fixtureMessage.value = 'No games left to kick off on that date'
  } catch (error) {
    dayFixtures.value = []
    fixtureMessage.value = error?.message || 'The score feed could not be read'
    notifyError(error)
  } finally {
    loadingFixtures.value = false
  }
}

const rowForFixture = id => newGames.value.findIndex(game => game.fixtureId === id)

const nextOpenRow = () => {
  const blank = newGames.value.findIndex(game => !game.fixtureId && !game.homeTeam.trim() && !game.awayTeam.trim())
  if (blank >= 0) return blank
  return newGames.value.findIndex(game => !game.fixtureId)
}

function kickoffInEvent (hit) {
  const kickoff = new Date(hit.kickoff).getTime()
  if (!selected.value || Number.isNaN(kickoff)) return false
  return kickoff >= new Date(selected.value.startTime).getTime() && kickoff <= new Date(selected.value.endTime).getTime()
}

function fixtureDisabled (hit) {
  if (!kickoffInEvent(hit)) return true
  if (rowForFixture(hit.id) >= 0) return false
  return nextOpenRow() < 0
}

function clearGameRow (index) {
  newGames.value[index] = {
    homeTeam: '', awayTeam: '', kickoff: toLocalInput(selected.value.startTime),
    fixtureId: 0, hits: [], searching: false, message: ''
  }
}

function toggleFixture (hit, checked) {
  const existing = rowForFixture(hit.id)
  if (!checked) {
    if (existing >= 0) clearGameRow(existing)
    return
  }
  if (existing >= 0 || !kickoffInEvent(hit)) return
  const index = nextOpenRow()
  if (index < 0) {
    notify(`This coupon already has ${selected.value.gameCount} games`, 'info')
    return
  }
  useFixture(index, hit)
}

function useFixture (index, hit) {
  const game = newGames.value[index]
  game.homeTeam = hit.home
  game.awayTeam = hit.away
  game.kickoff = toLocalInput(hit.kickoff)
  game.fixtureId = hit.id
  game.hits = []
  game.message = `${hit.home} vs ${hit.away} linked`
}

const saveGames = () => save(
  () => eventApi.setGames(selected.value.id, newGames.value.map(g => ({
    homeTeam: g.homeTeam, awayTeam: g.awayTeam, kickoff: new Date(g.kickoff).toISOString(), fixtureId: g.fixtureId || 0
  }))),
  'Games saved, the event is now open for entries',
  () => { gamesDialog.value = false }
)

const drawTime = game => new Date(new Date(game.kickoff).getTime() + DRAW_DELAY_MS)
const canDraw = game => Date.now() >= drawTime(game).getTime()

async function loadStanding (event) {
  standing.value = null
  if (!event?.id || event.status === 'completed') return
  try {
    standing.value = await eventApi.projection(event.id)
  } catch {
    standing.value = null
  }
}

function openResults (event) {
  selected.value = event
  results.value = event.games.map(() => null)
  resultsDialog.value = true
  loadStanding(event)
}

const saveResults = () => save(
  () => eventApi.setResults(selected.value.id, results.value),
  'Results saved and the event is settled',
  () => { resultsDialog.value = false }
)

async function openDetails (event) {
  details.value = event
  payouts.value = null
  loadStanding(event)
  if (!event.settlement) return
  try {
    payouts.value = (await eventApi.payouts(event.id)).payouts
  } catch (error) {
    notifyError(error)
  }
}

onMounted(() => {
  loadEvents()
  loadRecoveries()
  loadConfig().catch(notifyError)
  const type = typeof route.query.type === 'string' ? route.query.type : ''
  if (EVENT_TYPES[type]) {
    parkSource.value = typeof route.query.park === 'string' ? route.query.park : ''
    router.replace({ path: '/admin' })
    openCreate(type)
  }
})
</script>

<style scoped>
.type-choice { cursor: pointer; height: 100%; }
.fixture-list {
  max-height: 280px;
  overflow-y: auto;
  padding: 4px 8px;
  animation: fixture-in 160ms ease;
}

@keyframes fixture-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.fixture-meta {
  margin: -4px 0 8px 40px;
}
</style>

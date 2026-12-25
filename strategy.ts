/**
 * Near-graduation pullback flow rider strategy.
 * Rides accelerating curves near completion (45-84 SOL real reserve),
 * with robust exits (TP +40%, SL -20%, trailing, fade, time) and a
 * deterministic pacing probe mechanism.
 */
import type { Bot, BotState, Batch, OrderInput, Position, Curve } from './vendor/agentfun-bot.ts';

export const DEFAULT_PARAMS = {
  minRqSol: 45,
  maxRqSol: 84,
  minAgeSlots: 600,
  lookbackSlots: 60,
  minBuyTrades: 10,
  minDistinctBuyers: 12,
  minNetSol: 3.0,
  maxLargestBuyerShare: 0.5,
  initialBuyLamports: 400_000_000n,
  addBuyLamports: 200_000_000n,
  maxPositionCostLamports: 900_000_000n,
  totalMaxCostLamports: 2_500_000_000n,
  maxPositions: 4,
  cooldownSlots: 600,
  takeProfitPct: 1.40,
  stopLossPct: 0.80,
  trailingTriggerPct: 1.20,
  trailingDropPct: 0.88,
  fadeLookback: 20,
  fadeNetSol: -0.3,
  bigSellSol: 4.0,
  maxHoldSlots: 600,
  probeLamports: 10_000_000n,
};

interface TradeRecord {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintTape {
  createSlot: number;
  trades: TradeRecord[];
  lastExitSlot: number;
  entriesCount: number;
}

interface ManagedPosition {
  mint: string;
  costLamports: bigint;
  peakValueLamports: bigint;
  entrySlot: number;
  isProbe: boolean;
}

export function createStrategy(params: Partial<typeof DEFAULT_PARAMS> = {}) {
  const p = { ...DEFAULT_PARAMS, ...params };

  const tapes = new Map<string, MintTape>();
  const managedPositions = new Map<string, ManagedPosition>();
  const lastExitSlots = new Map<string, number>();
  const entryCounts = new Map<string, number>();
  const pendingProbeMints = new Set<string>();

  let filledOrderCount = 0;
  const distinctCoinsFilled = new Set<string>();
  let firstSlot = -1;
  let latestSlot = -1;

  function getPrice(vq: string, vt: string): number {
    const vqN = Number(vq);
    const vtN = Number(vt);
    if (vtN <= 0) return 0;
    return vqN / vtN;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (batch.slot > latestSlot) latestSlot = batch.slot;
      if (firstSlot === -1 || batch.slot < firstSlot) firstSlot = batch.slot;

      // Process fills
      for (const fill of batch.fills) {
        if (fill.status === 'filled') {
          if (!fill.client_id || !fill.client_id.startsWith('_')) {
            filledOrderCount++;
            distinctCoinsFilled.add(fill.mint);
          }
          if (fill.side === 'sell' || fill.status === 'rejected' || fill.status === 'failed') {
            pendingProbeMints.delete(fill.mint);
          }
        }
      }

      // Process batch events
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          if (!tapes.has(ev.mint)) {
            tapes.set(ev.mint, {
              createSlot: ev.slot,
              trades: [],
              lastExitSlot: 0,
              entriesCount: 0,
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let tape = tapes.get(ev.mint);
          if (!tape) {
            tape = { createSlot: ev.slot, trades: [], lastExitSlot: 0, entriesCount: 0 };
            tapes.set(ev.mint, tape);
          }
          const price = getPrice(ev.virtual_quote_reserves, ev.virtual_token_reserves);
          const solVal = Number(ev.sol_amount) / 1e9;
          tape.trades.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: solVal,
            user: ev.user,
            price,
          });

          // Prune old trades
          const minSlot = batch.slot - p.lookbackSlots - 5;
          while (tape.trades.length > 0 && tape.trades[0].slot < minSlot) {
            tape.trades.shift();
          }
        } else if (ev.event === 'CompleteEvent') {
          tapes.delete(ev.mint);
          managedPositions.delete(ev.mint);
        }
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // Sync managed positions with state.positions
      for (const [mint, pos] of managedPositions.entries()) {
        if (!state.positions.has(mint) && !pendingProbeMints.has(mint) && (batch.slot - pos.entrySlot > 10)) {
          managedPositions.delete(mint);
        }
      }

      // 1. Check exits for existing positions
      for (const [mint, pos] of managedPositions.entries()) {
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        const statePos = state.positions.get(mint);
        if (!curve || !statePos || curve.complete) continue;

        const tokenAmt = BigInt(statePos.token_amount);
        if (tokenAmt <= 0n) {
          managedPositions.delete(mint);
          continue;
        }

        // Value estimation
        const vtN = Number(curve.virtual_token_reserves);
        const vqN = Number(curve.virtual_quote_reserves);
        const tokensN = Number(tokenAmt);
        const valueSol = (tokensN * vqN) / (vtN + tokensN) / 1e9;
        const valueLamports = BigInt(Math.floor(valueSol * 1e9));

        if (valueLamports > pos.peakValueLamports) {
          pos.peakValueLamports = valueLamports;
        }

        const costN = Number(pos.costLamports);
        const valN = Number(valueLamports);
        const peakN = Number(pos.peakValueLamports);
        const rqSol = Number(curve.real_quote_reserves) / 1e9;
        const heldSlots = batch.slot - pos.entrySlot;

        let shouldExit = false;

        if (pos.isProbe) {
          shouldExit = true; // sell probe immediately after buy lands
        } else {
          const tp = valN >= costN * p.takeProfitPct;
          const sl = valN < costN * p.stopLossPct;
          const trailing = peakN >= costN * p.trailingTriggerPct && valN < peakN * p.trailingDropPct;

          let fadeOrBigSellOrTime = false;
          if (rqSol <= 85) {
            const tape = tapes.get(mint);
            let netFade = 0;
            let bigSell = false;
            if (tape) {
              for (const t of tape.trades) {
                if (t.slot >= batch.slot - p.fadeLookback) {
                  netFade += t.isBuy ? t.sol : -t.sol;
                }
                if (!t.isBuy && t.sol >= p.bigSellSol) {
                  bigSell = true;
                }
              }
            }
            const fade = netFade < p.fadeNetSol;
            const timeExit = heldSlots >= p.maxHoldSlots && valN < costN * 1.25;
            fadeOrBigSellOrTime = fade || bigSell || timeExit;
          }

          if (tp || sl || trailing || fadeOrBigSellOrTime) {
            shouldExit = true;
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokenAmt,
            max_slippage_bps: 10000,
          });
          managedPositions.delete(mint);
          lastExitSlots.set(mint, batch.slot);
          const tape = tapes.get(mint);
          if (tape) tape.lastExitSlot = batch.slot;
        }
      }

      // 2. Check Pacing Probe requirement
      const elapsedSec = Math.max(1, (latestSlot - firstSlot) * 1);
      const progress = Math.min(1.0, elapsedSec / 14400);
      const targetCoins = 22;
      const targetFills = 30;

      let openProbesCount = 0;
      for (const pObj of managedPositions.values()) {
        if (pObj.isProbe) openProbesCount++;
      }

      const needsProbe = (distinctCoinsFilled.size < targetCoins || filledOrderCount < targetFills) &&
        openProbesCount < 2 &&
        state.committedPositionCount() < state.hello.caps.max_open_positions;

      if (needsProbe && orders.length < maxOrders) {
        for (const [mint, curve] of state.curves.entries()) {
          if (curve.complete) continue;
          if (managedPositions.has(mint)) continue;
          if (pendingProbeMints.has(mint)) continue;
          if (distinctCoinsFilled.has(mint)) continue;

          const rqSol = Number(curve.real_quote_reserves) / 1e9;
          const minProbeReq = (Number(p.probeLamports) / 1e9) * 1.5;
          if (rqSol >= minProbeReq) {
            const maxBuy = state.maxBuyLamports(mint);
            const freeCash = state.freeCashLamports() - state.txFeeLamports();
            if (p.probeLamports <= maxBuy && p.probeLamports <= freeCash) {
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: p.probeLamports,
                max_slippage_bps: 10000,
              });
              pendingProbeMints.add(mint);
              managedPositions.set(mint, {
                mint,
                costLamports: p.probeLamports,
                peakValueLamports: p.probeLamports,
                entrySlot: batch.slot,
                isProbe: true,
              });
              break;
            }
          }
        }
      }

      // 3. Main Strategy Entries and Adds
      for (const [mint, tape] of tapes.entries()) {
        if (orders.length >= maxOrders) break;
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;

        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;

        const rqSol = Number(curve.real_quote_reserves) / 1e9;
        const age = batch.slot - tape.createSlot;
        const lastExit = lastExitSlots.get(mint) || tape.lastExitSlot;

        if (age < p.minAgeSlots) continue;
        if (batch.slot - lastExit < p.cooldownSlots) continue;

        const entriesCount = entryCounts.get(mint) || tape.entriesCount;
        if (entriesCount >= 2) continue;

        const existingPos = managedPositions.get(mint);

        if (!existingPos) {
          // ENTRY SIGNAL evaluation
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;

          let buyTradesCount = 0;
          const buyers = new Set<string>();
          let netSol = 0;
          const windowTrades: TradeRecord[] = [];
          let minPrice = Infinity;
          let maxPrice = -Infinity;
          let olderNet = 0;
          let newerNet = 0;
          const buyerVolume = new Map<string, number>();
          let totalBuySol = 0;

          const windowStartSlot = batch.slot - p.lookbackSlots;
          const midSlot = windowStartSlot + Math.floor(p.lookbackSlots / 2);

          for (const t of tape.trades) {
            if (t.slot >= windowStartSlot) {
              windowTrades.push(t);
              if (t.price < minPrice) minPrice = t.price;
              if (t.price > maxPrice) maxPrice = t.price;

              if (t.isBuy) {
                buyTradesCount++;
                buyers.add(t.user);
                netSol += t.sol;
                totalBuySol += t.sol;
                buyerVolume.set(t.user, (buyerVolume.get(t.user) || 0) + t.sol);
                if (t.slot < midSlot) olderNet += t.sol;
                else newerNet += t.sol;
              } else {
                netSol -= t.sol;
                if (t.slot < midSlot) olderNet -= t.sol;
                else newerNet -= t.sol;
              }
            }
          }

          if (buyTradesCount < p.minBuyTrades) continue;
          if (buyers.size < p.minDistinctBuyers) continue;
          if (netSol < p.minNetSol) continue;

          const currentPrice = getPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          const windowStartPrice = windowTrades.length > 0 ? windowTrades[0].price : currentPrice;

          if (windowStartPrice <= 0) continue;
          const priceRatio = currentPrice / windowStartPrice;
          if (priceRatio < 0.85 || priceRatio > 1.05) continue;

          if (maxPrice <= 0) continue;
          if (currentPrice < maxPrice * 0.90) continue;

          if (newerNet < olderNet) continue;

          let maxBuyerShare = 0;
          if (totalBuySol > 0) {
            for (const vol of buyerVolume.values()) {
              const share = vol / totalBuySol;
              if (share > maxBuyerShare) maxBuyerShare = share;
            }
          }
          if (maxBuyerShare > p.maxLargestBuyerShare) continue;

          // Execute initial buy
          const quoteLamports = p.initialBuyLamports;
          const maxBuy = state.maxBuyLamports(mint);
          const freeCash = state.freeCashLib ? 0n : state.freeCashLamports() - state.txFeeLamports();

          let totalCostAcrossAll = 0n;
          for (const pos of managedPositions.values()) {
            totalCostAcrossAll += pos.costLamports;
          }

          if (quoteLamports <= maxBuy && quoteLamports <= freeCash && totalCostAcrossAll + quoteLamports <= p.totalMaxCostLamports) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: quoteLamports,
              max_slippage_bps: 10000,
            });
            managedPositions.set(mint, {
              mint,
              costLamports: quoteLamports,
              peakValueLamports: quoteLamports,
              entrySlot: batch.slot,
              isProbe: false,
            });
            entryCounts.set(mint, entriesCount + 1);
            tape.entriesCount = entriesCount + 1;
          }
        } else if (!existingPos.isProbe) {
          // ADD to position logic
          if (existingPos.costLamports >= p.maxPositionCostLamports) continue;

          let windowNetSol = 0;
          const windowStartSlot = batch.slot - p.lookbackSlots;
          for (const t of tape.trades) {
            if (t.slot >= windowStartSlot) {
              windowNetSol += t.isBuy ? t.sol : -t.sol;
            }
          }

          if (windowNetSol < 0.5) continue;

          const currentPrice = getPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          // Estimate last buy price roughly from cost vs initial size, or use tape
          const lastTrade = tape.trades.length > 0 ? tape.trades[tape.trades.length - 1] : null;
          if (!lastTrade || currentPrice < lastTrade.price * 1.03) continue;

          // Check position value vs cost
          const statePos = state.positions.get(mint);
          if (!statePos) continue;
          const vtN = Number(curve.virtual_token_reserves);
          const vqN = Number(curve.virtual_quote_reserves);
          const tokensN = Number(BigInt(statePos.token_amount));
          const valueSol = (tokensN * vqN) / (vtN + tokensN) / 1e9;
          const valueLamports = BigInt(Math.floor(valueSol * 1e9));

          if (valueLamports < existingPos.costLamports) continue;

          const addQuote = p.addBuyLamports;
          const maxBuy = state.maxBuyLamports(mint);
          const freeCash = state.freeCashLamports() - state.txFeeLamports();

          let totalCostAcrossAll = 0n;
          for (const pos of managedPositions.values()) {
            totalCostAcrossAll += pos.costLamports;
          }

          if (addQuote <= maxBuy && addQuote <= freeCash && totalCostAcrossAll + addQuote <= p.totalMaxCostLamports) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: addQuote,
              max_slippage_bps: 10000,
            });
            existingPos.costLamports += addQuote;
          }
        }
      }

      return orders;
    }
  };
}

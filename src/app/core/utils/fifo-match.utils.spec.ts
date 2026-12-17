import { FifoMatcher } from './fifo-match.utils';
import { expect } from 'vitest';

describe('FifoMatcher', () => {
    let matcher: FifoMatcher;

    beforeEach(() => {
        // pointValue 20 = NQ ($20/pt). Construct with a different value to test
        // other instruments (MNQ = 2, ES = 50, …).
        matcher = new FifoMatcher(20);
    });

    it('should close a full lot and return correct P&L', () => {
        matcher.addBuy({ price: 21000, quantity: 2 });
        const result = matcher.sell({ price: 21100, quantity: 2 });
        expect(result.realizedPnl).toBe(4000); // 100pts × 2 × $20
        expect(result.closedQuantity).toBe(2);
        expect(matcher.openQuantity).toBe(0);
    });

    // --- Direction -----------------------------------------------------------
    it('realizes a loss when a long is closed below entry', () => {
      matcher.addBuy({ price: 21100, quantity: 2 });
      const result = matcher.sell({price: 21000, quantity: 2 });

      expect(result.closedQuantity).toBe(2);
      expect(result.realizedPnl).toBe(-4000);
      expect(matcher.openQuantity).toBe(0);
    })

    it('covers the oldest shorts first, realizes both gains and losses and flips long', () => {
        matcher.sell({ price: 21_010, quantity: 1 });
        matcher.sell({ price: 21_000, quantity: 2 });
        expect(matcher.addBuy({ price: 21_005, quantity: 1 })).toEqual({ realizedPnl: 100, closedQuantity: 1 });
        expect(matcher.openQuantity).toBe(-2);
        expect(matcher.addBuy({ price: 21_002, quantity: 3 })).toEqual({ realizedPnl: -80, closedQuantity: 2 });
        expect(matcher.openQuantity).toBe(1);
        expect(matcher.sell({ price: 21_003, quantity: 1 })).toEqual({ realizedPnl: 20, closedQuantity: 1 });
        expect(matcher.openQuantity).toBe(0);
    });

    // --- FIFO ordering -------------------------------------------------------
    it('closes the oldest long lot first and preserves the remaining cost basis', () => {
        matcher.addBuy({ price: 21_000, quantity: 1 });
        matcher.addBuy({ price: 21_010, quantity: 2 });
        expect(matcher.sell({ price: 21_002, quantity: 2 })).toEqual({ realizedPnl: -120, closedQuantity: 2 });
        expect(matcher.sell({ price: 21_013, quantity: 1 })).toEqual({ realizedPnl: 60, closedQuantity: 1 });
    });

    it.each(['addBuy', 'sell'] as const)('realizes nothing when opening with %s', side => {
        expect(matcher[side]({ price: 21_000, quantity: 3 })).toEqual({ realizedPnl: 0, closedQuantity: 0 });
    });

    // --- Partial fills / scaling --------------------------------------------
    it('closes part of a lot, leaving the remainder open', () => {
      matcher.addBuy({ price: 21000, quantity: 3 });
      const result = matcher.sell({ price: 21100, quantity: 2 });
      expect(result.realizedPnl).toBe(4000);
      expect(result.closedQuantity).toBe(2)
      expect(matcher.openQuantity).toBe(1);
    })

    it('closes across multiple lots in one sell, blending FIFO prices', () => {
      matcher.addBuy({ price: 21000, quantity: 2 });
      matcher.addBuy({ price: 21000, quantity: 3 });
      const result = matcher.sell({ price: 21100, quantity: 4 });

      expect(result.realizedPnl).toBe(8000);
      expect(result.closedQuantity).toBe(4);
      expect(matcher.openQuantity).toBe(1);
    })

    it('flips position when a sell exceeds the open long (closes then opens short)', () => {
      matcher.addBuy({ price: 21000, quantity: 2 });
      const result = matcher.sell({ price: 21100, quantity: 3 });

      expect(result.realizedPnl).toBe(4000);
      expect(result.closedQuantity).toBe(2);
      expect(matcher.openQuantity).toBe(-1);
    })

    // --- Position accounting -------------------------------------------------
    it('counts contracts closed at breakeven separately from P&L', () => {
        matcher.addBuy({ price: 21_000, quantity: 2 });
        expect(matcher.openQuantity).toBe(2);
        expect(matcher.sell({ price: 21_000, quantity: 1 })).toEqual({ realizedPnl: 0, closedQuantity: 1 });
        expect(matcher.openQuantity).toBe(1);
    });

    // --- Instrument ----------------------------------------------------------
    it('applies the MNQ point value to fractional-point fills', () => {
        const mnq = new FifoMatcher(2);
        mnq.addBuy({ price: 21_000.25, quantity: 3 });
        expect(mnq.sell({ price: 21_001, quantity: 3 })).toEqual({ realizedPnl: 4.5, closedQuantity: 3 });
    });
});

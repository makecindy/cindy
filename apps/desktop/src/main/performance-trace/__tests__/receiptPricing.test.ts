import { afterEach, describe, expect, it } from 'vitest';
import { computePriceQuoteTurnMoney } from '../../usage/turnCostCalculator';
import { addRegionalMoney, toLedgerCurrency, moneyDiagnosticReceiptPricesComplete, withMoneyDiagnosticReceiptPrices, moneyDiagnosticReceiptPrices, normalizeRegionalMoney, type ModelPriceQuote } from '../../../shared/regionalMoney';
import { beginLocalTrace, currentLocalTrace } from '../otel';
import { appendTaskUsage } from '../task-usage';
import { prepareTaskTrace, dispatchTaskTrace, finishTaskTrace, bindTaskSettlement, captureTaskSettlement } from '../task-chain';
import { summarizeTaskTrace } from '../task-summary';

const quote: ModelPriceQuote = { providerId: 'private-provider', modelId: 'private-model', currency: 'USD',
  source: 'provider-reference', approximate: true, inputPerMtok: 2, outputPerMtok: 10,
  cacheReadPerMtok: 0.1, cacheCreatePerMtok: 2.5, cacheCreate1hPerMtok: 5,
  inputTokenPriceBands: [{ minInputTokens: 1000, inputPerMtok: 4, outputPerMtok: 15,
    cacheReadPerMtok: 0.2, cacheCreatePerMtok: 5, cacheCreate1hPerMtok: 10 },
    { minInputTokens: 0, maxInputTokens: 1000, inputPerMtok: 2, outputPerMtok: 10 }],
  priority: { inputPerMtok: 8, outputPerMtok: 30, cacheReadPerMtok: 0.4, cacheCreatePerMtok: 10 } };
const segment = { id: 'private-receipt', complete: true, inputTokens: 900, outputTokens: 7,
  cacheReadTokens: 100, cacheCreateTokens: 20, cacheCreate1hTokens: 10 };
afterEach(() => currentLocalTrace()?.finish());

describe('exact request diagnostic price provenance', () => {
  it('exports the exact receipt and price for independent native-currency long-context/cache recomputation', () => {
    const recording = beginLocalTrace(); const turn = recording.start('task.turn', undefined, true)!;
    appendTaskUsage(recording, turn, { segments: [segment], segmentsComplete: true });
    const money = computePriceQuoteTurnMoney(segment, quote, [segment])!;
    const diagnostic = moneyDiagnosticReceiptPrices(normalizeRegionalMoney(money)!);
    expect(diagnostic).toHaveLength(1);
    recording.recordReceiptPricing(turn, 1, 1, diagnostic[0]); turn.end(true);
    const data = recording.finish(); const row = data.receiptPricing![0];
    const snapshot = data.priceSnapshots!.find(p => p.id === row.priceSnapshot)!.snapshot;
    const computed = (900 * 4 + 7 * 15 + 100 * .2 + 10 * 5 + 10 * 10) / 1e6;
    expect(row.amount).toBeCloseTo(computed, 12); expect(row.amount).toBeCloseTo(money.amount, 12);
    expect(snapshot.quote.appliedExchangeRate).toBe(1);
    const receipt = data.resourceSpans[0].scopeSpans[0].spans.find(s => s.spanId === row.receiptSpanId)!;
    expect(receipt.name).toBe('gen_ai.usage.receipt'); expect(receipt.parentSpanId).toBe(row.turnSpanId);
    expect(JSON.stringify(data)).not.toContain('private-');
    expect(JSON.stringify(money)).not.toContain('receipt');
  });

  it('keeps multi-request priority pricing attached to its own receipt without changing money', () => {
    const other = { ...segment, id: 'another-private-receipt', priceVariant: 'priority' as const };
    const a = computePriceQuoteTurnMoney(segment, quote, [segment])!;
    const b = computePriceQuoteTurnMoney(other, quote, [other])!;
    const sum = addRegionalMoney([a,b])!; const rows = moneyDiagnosticReceiptPrices(sum);
    expect(rows.map(r => r.receiptId)).toEqual([segment.id,other.id]);
    expect(rows[1].variant).toBe('priority'); expect(rows[0].amount + rows[1].amount).toBeCloseTo(sum.amount,12);
  });

  it('does not map incomplete, unidentified or repeated receipt identities', () => {
    for (const segments of [[{...segment, complete:false}], [{...segment, id:undefined}], [segment,segment]]) {
      const money = computePriceQuoteTurnMoney(segment, quote, segments)!;
      expect(moneyDiagnosticReceiptPrices(money)).toEqual([]);
    }
  });

  it('requires exact owner and tokens and rejects stale recording updates and replay', () => {
    const r=beginLocalTrace(); const owner=r.start('task.turn',undefined,true)!;
    const wrong=r.start('task.turn',undefined,true)!;
    appendTaskUsage(r,owner,{segments:[segment]});
    const d=moneyDiagnosticReceiptPrices(computePriceQuoteTurnMoney(segment,quote, [segment])!)[0];
    r.recordReceiptPricing(wrong,1,1,d);
    r.recordReceiptPricing(owner,1,1,{...d,tokens:{...d.tokens,inputTokens:901}});
    r.recordReceiptPricing(owner,1,1,d); r.recordReceiptPricing(owner,1,1,d);
    r.recordReceiptPricing(owner,1,2,d);
    owner.end(true);wrong.end(true); const exported=r.finish();
    expect(exported.receiptPricing).toHaveLength(2);
    const fresh=beginLocalTrace();r.recordReceiptPricing(owner,1,3,d);
    expect(exported.receiptPricing).toHaveLength(2);expect(fresh.finish().receiptPricing).toEqual([]);
  });
  it('runs production calculator through exact settlement and export with replacement revisions', () => {
    const r = beginLocalTrace();
    const session = { id:'private-session',instanceId:'private-instance',agentKind:'claude-code' };
    prepareTaskTrace(session,1);dispatchTaskTrace(session);
    const terminal = { type:'done' as const, source:'claude-code' as const,
      sessionInstanceId:session.instanceId,sessionTurnGeneration:1,
      data:{usageSegments:[segment],usageSegmentsComplete:true} };
    finishTaskTrace(session,1,terminal);bindTaskSettlement(session,terminal,'private-message');
    const settle = captureTaskSettlement(session.id,'private-message');
    const original=computePriceQuoteTurnMoney(segment,quote, [segment])!;
    settle(original);settle(original);
    const revised=computePriceQuoteTurnMoney(segment,{...quote,outputPerMtok:20,
      inputTokenPriceBands:quote.inputTokenPriceBands!.map(b=>({...b,outputPerMtok:20}))}, [segment])!;
    settle(revised);
    const exported=r.finish();const rows=exported.receiptPricing!;
    expect(rows).toHaveLength(2);expect(rows.map(x=>x.revision)).toEqual([1,2]);
    const recomputed=rows.map(row=>{
      const price=exported.priceSnapshots!.find(p=>p.id===row.priceSnapshot)!.snapshot;
      const q=price.quote;const t=row.tokens;
      const bands=q.inputTokenPriceBands as Array<Record<string,number>>;
      const input=t.inputTokens+t.cacheReadTokens+t.cacheCreateTokens;
      const band=bands.filter(b=>input>=b.minInputTokens&&(b.maxInputTokens===undefined||input<b.maxInputTokens))
        .sort((a,b)=>b.minInputTokens-a.minInputTokens)[0];
      // Independent arithmetic over exported facts, not a call back into the calculator.
      const priceOf=(name:string)=>Number(band?.[name]??q[name]);
      return (t.inputTokens*priceOf('inputPerMtok')+t.outputTokens*priceOf('outputPerMtok')
        +t.cacheReadTokens*priceOf('cacheReadPerMtok')
        +(t.cacheCreateTokens-t.cacheCreate1hTokens)*priceOf('cacheCreatePerMtok')
        +t.cacheCreate1hTokens*priceOf('cacheCreate1hPerMtok'))/1e6
        *(1-Number(q.appliedDiscount))*Number(q.appliedExchangeRate);
    });
    expect(recomputed[0]).toBeCloseTo(original.amount,12);expect(recomputed[1]).toBeCloseTo(revised.amount,12);
    const summary=summarizeTaskTrace(exported);expect(summary[0].billing[0].amount).toBe(revised.amount);
    expect(JSON.stringify(exported)).not.toContain('private-');
    if(process.env.CINDY_RECEIPT_PRICING_EVIDENCE === '1') console.log('RECEIPT_PRICING_EVIDENCE '+JSON.stringify({
      fixture:'synthetic-explicit-request-identity-not-provider-bill',exported,recomputed,summary,
      originalLedgerAmount:original.amount,revisedLedgerAmount:revised.amount }));
    const next=beginLocalTrace();settle(original);expect(next.finish().receiptPricing).toEqual([]);
  });

  it('marks post-computation currency conversion unknown and exposes receipt truncation', () => {
    const usd=computePriceQuoteTurnMoney(segment,quote, [segment])!;
    const cny=toLedgerCurrency(usd,'CNY');
    expect(cny.amount).toBeCloseTo(usd.amount*6.7,12);
    expect(moneyDiagnosticReceiptPrices(cny)).toEqual([]);
    expect(moneyDiagnosticReceiptPricesComplete(cny)).toBe(false);
    const receipt=moneyDiagnosticReceiptPrices(usd)[0];
    const capped=withMoneyDiagnosticReceiptPrices({...usd},Array.from({length:1001},()=>receipt));
    expect(moneyDiagnosticReceiptPrices(capped)).toHaveLength(1000);
    expect(moneyDiagnosticReceiptPricesComplete(capped)).toBe(false);
    expect(moneyDiagnosticReceiptPricesComplete(normalizeRegionalMoney(capped)!)).toBe(false);
  });

  it('exposes recording-local pricing capacity exhaustion without raw identity export', () => {
    const r=beginLocalTrace();const owner=r.start('task.turn',undefined,true)!;
    appendTaskUsage(r,owner,{segments:[segment]});
    const d=moneyDiagnosticReceiptPrices(computePriceQuoteTurnMoney(segment,quote, [segment])!)[0];
    for(let revision=1;revision<=3001;revision++)r.recordReceiptPricing(owner,1,revision,d);
    owner.end(true);const exported=r.finish();
    expect(exported.receiptPricing).toHaveLength(3000);expect(exported.receiptPricingUnmapped).toBe(1);
    expect(JSON.stringify(exported)).not.toContain('private-');
  });

  it('does not export orphan receipt prices when the settlement span exceeds recording capacity', () => {
    const r=beginLocalTrace();
    const session={id:'private-cap-session',instanceId:'private-cap-instance',agentKind:'claude-code'};
    prepareTaskTrace(session,1);dispatchTaskTrace(session);
    const terminal={type:'done' as const,source:'claude-code' as const,
      sessionInstanceId:session.instanceId,sessionTurnGeneration:1,
      data:{usageSegments:[segment],usageSegmentsComplete:true}};
    finishTaskTrace(session,1,terminal);bindTaskSettlement(session,terminal,'private-cap-message');
    for(let n=0;n<3000;n++) r.start('capacity.filler',undefined,true)?.end(true);
    captureTaskSettlement(session.id,'private-cap-message')(computePriceQuoteTurnMoney(segment,quote, [segment]));
    const exported=r.finish();
    expect(exported.droppedSpans).toBeGreaterThan(0);
    expect(exported.receiptPricing).toEqual([]);
  });

  it('reports unknown pricing when the quote table is full without a dangling snapshot reference', () => {
    const r=beginLocalTrace();
    const session={id:'private-price-cap',instanceId:'private-price-cap-instance',agentKind:'claude-code'};
    prepareTaskTrace(session,1);dispatchTaskTrace(session);
    const terminal={type:'done' as const,source:'claude-code' as const,
      sessionInstanceId:session.instanceId,sessionTurnGeneration:1,
      data:{usageSegments:[segment],usageSegmentsComplete:true}};
    finishTaskTrace(session,1,terminal);bindTaskSettlement(session,terminal,'private-message');
    for(let n=0;n<256;n++) r.priceSnapshot({schema:1,source:'provider-reference',currency:'USD',ledgerCurrency:'USD',quote:{inputPerMtok:n}});
    captureTaskSettlement(session.id,'private-message')(computePriceQuoteTurnMoney(segment,quote, [segment]));
    const exported=r.finish();
    expect(exported.priceSnapshots).toHaveLength(256);expect(exported.receiptPricing).toEqual([]);
    expect(exported.receiptPricingUnmapped).toBe(1);
    const bill=exported.resourceSpans[0].scopeSpans[0].spans.find(s=>s.name==='task.billing.snapshot.USD')!;
    for(const name of ['billing.price_known','billing.price_complete','billing.receipt_pricing_complete'])
      expect(bill.attributes.find(a=>a.key===name)?.value.doubleValue).toBe(0);
    expect(summarizeTaskTrace(exported)[0].billing[0].amount).toBeGreaterThan(0);
  });

});

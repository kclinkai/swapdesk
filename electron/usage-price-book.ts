import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { UsageLedger, usageKey } from './usage-ledger';
import { OFFICIAL_RATES, PRICE_SOURCES, PRICE_VERSION } from './usage-pricing';
import { priceOverridesSchema, priceViewSchema, rateSchema, type PriceOverride, type PriceView } from '../shared/pricing';
const bookSchema=z.object({version:z.string().min(1).max(200),createdAt:z.number().int().nonnegative(),revision:z.number().int().nonnegative(),rates:z.record(z.string().max(200),rateSchema),overrides:priceOverridesSchema}).strict();
export type PriceBook=z.infer<typeof bookSchema>;
export class UsagePriceBook {
  constructor(private ledger:UsageLedger) {}
  /** Adds the official list of this release once. A saved setting without user prices only repeated the list of its time, so the new one replaces it. */
  private ensure() {
    if(this.ledger.metadata(`price-book:${PRICE_VERSION}`))return;
    this.ledger.transaction(()=>{
      this.ledger.setMetadata(`price-book:${PRICE_VERSION}`,JSON.stringify(bookSchema.parse({version:PRICE_VERSION,createdAt:PRICE_SOURCES[0].effectiveAt,revision:0,rates:OFFICIAL_RATES,overrides:[]})));
      const active=this.ledger.metadata('price-active');
      if(active&&!this.read(active).overrides.length)this.ledger.setMetadata('price-active',PRICE_VERSION);
    });
  }
  read(version?:string):PriceBook {this.ensure();const selected=version??this.ledger.metadata('price-active')??PRICE_VERSION,bytes=this.ledger.metadata(`price-book:${selected}`);if(!bytes)throw new Error('이 가격 버전이 사용량 기록에 없습니다. 저장된 가격 버전을 선택하세요.');const parsed=bookSchema.parse(JSON.parse(bytes));if(parsed.version!==selected)throw new Error('저장된 가격 버전이 일치하지 않습니다. 원본을 보존하세요.');
    // A saved setting keeps its rates. Models listed since then use the current official rate.
    return parsed.revision?{...parsed,rates:{...OFFICIAL_RATES,...parsed.rates}}:parsed;}
  view(beforeRevision?: number): PriceView {
    const current = this.read(), official = current.version === PRICE_VERSION ? current : this.read(PRICE_VERSION);
    const revision = z.number().int().nonnegative().parse(Number(this.ledger.metadata('price-revision') ?? 0));
    const before = beforeRevision === undefined ? Number.MAX_SAFE_INTEGER : z.number().int().positive().parse(beforeRevision);
    // Official books from earlier releases stay selectable so older reports and CSVs can be reproduced.
    const officials = this.ledger.db.prepare(`SELECT value FROM metadata WHERE key GLOB 'price-book:*'
      AND json_extract(value,'$.revision') = 0`).all().map(row => bookSchema.parse(JSON.parse(row.value as string)));
    const fixed = new Map([current, official, ...officials].map(book => [book.version, book])), room = 128 - fixed.size;
    const rows = this.ledger.db.prepare(`SELECT value FROM metadata WHERE key GLOB 'price-book:*'
      AND json_extract(value,'$.revision') > 0 AND json_extract(value,'$.revision') < ?
      ORDER BY json_extract(value,'$.revision') DESC LIMIT ?`).all(before, room + 1);
    const books = rows.slice(0, room).map(row => bookSchema.parse(JSON.parse(row.value as string)));
    const displayed = new Map([...fixed.values(), ...books].map(book => [book.version, book]));
    const versions = [...displayed.values()].map(book => ({
      version: book.version, createdAt: book.createdAt,
      customModels: book.overrides.map(value => `${value.provider}:${value.model}`),
    }));
    return priceViewSchema.parse({ revision, activeVersion: current.version, overrides: current.overrides, versions,
      savedRates: Object.fromEntries(Object.entries(current.rates).filter(([model, rate]) => !isDeepStrictEqual(rate, OFFICIAL_RATES[model]))),
      ...(rows.length > books.length ? { nextBeforeRevision: books[books.length - 1].revision } : {}) });
  }
  update(values:PriceOverride[],expected:number):PriceView {const overrides=priceOverridesSchema.parse(values);this.ensure();this.ledger.transaction(()=>{const revision=Number(this.ledger.metadata('price-revision')??0);if(revision!==expected)throw new Error('단가 설정이 변경됐습니다. 최신 값을 불러오세요.');const next=revision+1,version=`user-usd-${next}-${usageKey(JSON.stringify(overrides)).slice(0,12)}`,book=bookSchema.parse({version,createdAt:Date.now(),revision:next,rates:OFFICIAL_RATES,overrides});this.ledger.setMetadata(`price-book:${version}`,JSON.stringify(book));this.ledger.setMetadata('price-active',version);this.ledger.setMetadata('price-revision',String(next));});return this.view();}
}

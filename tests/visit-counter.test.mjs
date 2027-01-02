import test from 'node:test';
import assert from 'node:assert/strict';
import { chicagoDate, countsAsVisit, onRequest, incrementSQL } from '../functions/api/visits.js';
import { isAutomatedName } from '../src/lib/automated.js';
import { needsVisit, visibleFor } from '../src/lib/visit-counter.ts';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
const MAC='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
const now = Date.parse('2026-09-25T17:00:00Z');
const report = { now, date: '2026-09-25', visits: 1 };

test('first visit, 30-minute boundary, next day, invalid state', () => {
  assert.equal(needsVisit(null, report), true);
  for (const delta of [0, 60_000, 1_799_999]) assert.equal(needsVisit({date:report.date,at:now-delta},report),false);
  assert.equal(needsVisit({date:report.date,at:now-1_800_000},report),true);
  assert.equal(needsVisit({date:'2026-09-24',at:now-1000},report),true);
  assert.equal(needsVisit({date:report.date,at:now+1},report),true);
});

test('Chicago midnight, DST spring/fall and stale display expiry', () => {
  for (const [instant, date] of [
    ['2026-09-26T04:59:59Z','2026-09-25'], ['2026-09-26T05:00:00Z','2026-09-26'],
    ['2026-01-02T05:59:59Z','2026-01-01'], ['2026-01-02T06:00:00Z','2026-01-02'],
    ['2026-03-08T08:00:00Z','2026-03-08'], ['2026-11-01T07:00:00Z','2026-11-01'],
  ]) assert.equal(chicagoDate(new Date(instant)),date);
  assert.equal(visibleFor(report),60_000);
  assert.equal(visibleFor({...report,now:Date.parse('2026-09-26T04:59:59Z')}),1000);
});

test('atomic SQL increments, isolated dates, API guards and failures', async () => {
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_daily_visits.sql',import.meta.url),'utf8'));
  const env={VISITS_DB:{prepare:sql=>({bind:date=>({first:async()=>db.prepare(sql).get(date)})})}};
  const req=(method='GET',headers={})=>new Request('https://kicksuiuc.com/api/visits',{method,headers});
  const post=(ua=MAC)=>req('POST',{'Origin':'https://kicksuiuc.com','X-Kicks-Visit':'1','Sec-Fetch-Site':'same-origin','User-Agent':ua});
  assert.equal((await (await onRequest({request:req(),env})).json()).visits,0);
  await Promise.all(Array.from({length:100},()=>onRequest({request:post(),env})));
  const response=await onRequest({request:req(),env});
  assert.equal((await response.json()).visits,100);
  assert.equal(response.headers.get('Cache-Control'),'no-store');
  // An automated check is answered with the total, which it doesn't move.
  const automated=await onRequest({request:post(MAC.replace('Chrome','HeadlessChrome')),env});
  assert.equal(automated.status,200);
  assert.equal((await automated.json()).visits,100);
  assert.equal((await (await onRequest({request:req(),env})).json()).visits,100);
  assert.equal(db.prepare(incrementSQL).get('2026-01-01').visits,1);
  assert.equal((await onRequest({request:req('POST'),env})).status,403);
  assert.equal((await onRequest({request:req('POST',{'Origin':'https://evil.test','X-Kicks-Visit':'1'}),env})).status,403);
  assert.equal((await onRequest({request:req('PUT'),env})).status,405);
  const preview='https://survey-cleanup-kicks-website.kicks-uiuc.workers.dev';
  const fromPreview=await onRequest({request:new Request(preview+'/api/visits',{method:'POST',
    headers:{'Origin':preview,'X-Kicks-Visit':'1','Sec-Fetch-Site':'same-origin','User-Agent':MAC}}),env});
  assert.equal(fromPreview.status,200);
  assert.equal((await fromPreview.json()).visits,100);
  assert.equal((await (await onRequest({request:req(),env})).json()).visits,100);
  assert.equal((await onRequest({request:req(),env:{}})).status,503);
  assert.equal((await onRequest({request:req(),env:{VISITS_DB:{prepare(){throw Error('offline')}}}})).status,503);
  db.close();
});

test('crawlers and automated checks are told apart from people by name and network', () => {
  const people=[MAC,
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1 KAKAOTALK/26.11.2 (INAPP)',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22H20 Instagram 400.0.0.0.1 (iPhone14,7; iOS 18_7; ko_KR; ko; scale=3.00; 1170x2532)',
    'Mozilla/5.0 (Linux; Android 15; SM-S928N) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36',
    'Mozilla/5.0 (Linux; Android 14; CUBOT X70) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0'];
  const automated=['',null,MAC.replace('Chrome','HeadlessChrome'),
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.8127.107 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    MAC+' (compatible; meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))',
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36 (compatible; Google-Read-Aloud; +https://support.google.com/webmasters/answer/1061943)',
    'facebookexternalhit/1.1','kakaotalk-scrap/1.0'];
  for(const ua of people) assert.equal(isAutomatedName(ua),false,ua);
  for(const ua of automated) assert.equal(isAutomatedName(ua),true,String(ua));
  const from=(asn,ua=MAC)=>Object.assign(new Request('https://kicksuiuc.com/api/visits',{headers:{'User-Agent':ua}}),{cf:{asn}});
  for(const asn of [15169,396982,45090,132203,136907]) assert.equal(countsAsVisit(from(asn)),false,String(asn));
  // A campus and a home network, a Korean phone network, and iCloud Private Relay.
  for(const asn of [undefined,38,23473,4766,13335,54113,36183]) assert.equal(countsAsVisit(from(asn)),true,String(asn));
});

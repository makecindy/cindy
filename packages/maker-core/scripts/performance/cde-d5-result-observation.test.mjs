// Value: classify only source-bearing tool-result strings; unrelated SDK descriptions cannot manufacture truncation.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {observeD5Result} from './cde-d5-result-observation.mjs';
const marker='CDE_D5_fixture_',text=marker+'BEGIN\nfull fixed content\n'+marker+'END';
test('keeps complete returned fixture bytes distinct from surrounding response serialization',()=>{
 const r=observeD5Result({result:{content:[{text}]}},text,marker);
 assert.equal(r.visibility,'full-result-visible');assert.equal(r.strings[0].bytes,Buffer.byteLength(text));assert.equal(r.explicitTruncationSignal,false);
});
test('accepts explicit native truncation only within the marker-bearing returned string',()=>{
 const r=observeD5Result({output:[{text:'Warning: truncated output (original token count: 100)\n'+marker+'BEGIN\nshort'}]},text,marker);
 assert.equal(r.visibility,'explicit-truncation-visible');assert.equal(r.fullFixtureVisible,false);
});
test('distinguishes native saved-output preview from complete in-request content',()=>{
 const r=observeD5Result({content:'<persisted-output>\nOutput too large (65.5KB). Full output saved to: synthetic.json\nPreview (first 2KB):\n'+marker+'BEGIN\n</persisted-output>'},text,marker);
 assert.equal(r.visibility,'externalized-preview-visible');assert.equal(r.explicitTruncationSignal,false);
});
test('unrelated tool descriptions and system prompts do not turn a partial result into native truncation',()=>{
 const r=observeD5Result({system:'Warning: truncated output (fixture documentation)',tools:[{description:'Output too large (65.5KB)'}],result:{text:marker+'BEGIN'}},text,marker);
 assert.equal(r.visibility,'partial-marker-visible');assert.equal(r.explicitTruncationSignal,false);assert.equal(r.externalizedPreview,false);assert.equal(r.strings.length,1);
});
test('missing result remains absent even if unrelated metadata describes truncation',()=>{
 const r=observeD5Result({description:'Warning: truncated output (example)'},text,marker);
 assert.equal(r.visibility,'result-not-visible');assert.equal(r.fullFixtureVisible,false);assert.equal(r.markerVisible,false);
});

test('retains original serialized string identity while verifying a bounded nested JSON result',()=>{
 const serialized=JSON.stringify({content:[{type:'text',text}],isError:false});
 const r=observeD5Result({output:[{text:serialized}]},text,marker);
 assert.equal(r.visibility,'full-result-visible');assert.equal(r.strings.length,2);
 assert.equal(r.strings[0].jsonDecodedDepth,0);assert.equal(r.strings[1].jsonDecodedDepth,1);
 assert.equal(r.strings[1].bytes,Buffer.byteLength(text));assert.notEqual(r.strings[0].sha256,r.strings[1].sha256);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {configureImportedBuddyRoute} from './imported-buddy-route.mjs';

const buddy = {bot:'import_abc',sid:'cb217353-ae35-4001-834c-725c80d35765',name:'cindy-probe-47c36ba403'};
function modelSettingsFixture({explicit=false,persist=true,ownedRows=1}={}) {
  const events=[],savedTitle='Pi · Gemini';
  let own=explicit,chosen=false,menu=false,hash;
  function loc(kind) {
    return {
      kind,
      getByTestId(id) {
        const next = ({
          'page:bot-model-controls':'readonly-section','page:model-settings-buddies':'panel',
          'panel:bot-model-chain-editor':'editors','page:bot-primary-model-controls':'readonly-editor',
        })[kind+':'+id];
        assert(next, 'unscoped editor: '+kind+' / '+id);return loc(next);
      },
      getByRole(role,opts={}) {
        if (kind==='page' && role==='dialog') return loc('dialog');
        if (kind==='page' && role==='option') {
          assert.equal(opts.name,buddy.name);assert(opts.exact);return loc('owned-option');
        }
        if (kind==='readonly-section' && role==='button' && opts.name.test('去设置')) return loc('go-settings');
        if (kind==='page' && role==='button' && opts.name==='全部') return loc('all');
        if (kind==='dialog' && role==='button' && opts.name.test('关闭')) return loc('close');
        throw Error('Unexpected role '+kind+' '+role);
      },
      getByText(text,opts) {assert.equal(text,buddy.name);assert(opts.exact);return loc('exact-name');},
      filter({has}) {assert.equal(kind,'editors');assert.equal(has.kind,'exact-name');return loc('own-row');},
      locator(selector) {
        if (kind==='panel' && selector.includes('Gives a buddy that follows the default')) return loc('give-own');
        if (kind==='own-row' && selector==='button[data-model-field]') return loc('own-trigger');
        if (kind==='page' && selector.includes('[aria-selected="true"]') && selector.includes('model::xd::gemini')) return loc('selected');
        if (kind==='selected' && selector.includes('title^="Pi"')) return loc('selected-pi');
        if (kind==='readonly-editor' && selector.includes('title="'+savedTitle+'"')) return loc('readonly-display');
        if (kind==='page' && selector.includes('contenteditable')) return loc('composer');
        throw Error('Unscoped selector '+kind+' '+selector);
      },
      async count(){assert.equal(kind,'own-row');return own?ownedRows:0;},
      async isVisible(){assert.equal(kind,'all');return false;},
      first(){assert.equal(kind,'close');return this;},
      async click() {
        events.push(kind);
        if (kind==='go-settings') hash='#/settings?tab=model-groups&section=buddies';
        else if (kind==='owned-option') own=true;
        else if (kind==='own-trigger') menu=true;
        else if (kind==='close') hash=hash.split('?')[0];
        else assert.equal(kind,'give-own');
      },
      async waitFor() {
        if(kind==='panel') assert(hash.startsWith('#/settings'));
        else if(kind==='own-row') assert(own);
        else if(kind==='selected-pi') assert(menu && chosen && persist,'selected route was not saved');
        else if(kind==='readonly-display') assert(chosen && persist && hash.endsWith('settingsPage=model'));
        else assert.equal(kind,'composer');
      },
      async getAttribute(key){assert.equal(kind,'own-trigger');assert.equal(key,'title');return savedTitle;},
    };
  }
  const page={...loc('page'),keyboard:{press:async key=>{assert.equal(key,'Escape');menu=false;}},
    evaluate:async (_fn,target)=>{assert.equal(target,'#/bots/'+buddy.bot+'/session/'+buddy.sid+'?settings=1&settingsPage=model');hash=target;},
    waitForFunction:async (_fn,expected)=>{assert.equal(hash,expected);}};
  return {page,events,choose:async (observed,engine,trigger)=>{
    assert.equal(observed,page);assert.equal(engine,'pi');assert.equal(trigger.kind,'own-trigger');
    chosen=true;events.push('selected-own');return {engine,provider:'xd',model:'gemini',offered:true,visibleAccountRows:23};
  }};
}
for(const explicit of [false,true]) test('configures only the imported buddy with preexisting override '+explicit,async()=>{
  const {page,events,choose}=modelSettingsFixture({explicit});
  const result=await configureImportedBuddyRoute(page,buddy,choose);
  assert.equal(result.sessionId,buddy.sid);
  assert.equal(result.setting,'buddy-specific');
  assert.deepEqual(events,['go-settings',...(explicit?[]:['give-own','owned-option']),'selected-own','own-trigger','close']);
});
test('rejects ambiguous names or an offered route that did not persist',async()=>{
  for(const opts of [{explicit:true,ownedRows:2},{persist:false}]) {
    const {page,events,choose}=modelSettingsFixture(opts);
    await assert.rejects(configureImportedBuddyRoute(page,buddy,choose));
    assert(!events.includes('close'));
  }
});

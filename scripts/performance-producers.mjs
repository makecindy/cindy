import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
const ts=createRequire(new URL('../packages/maker-shared/package.json',import.meta.url))('typescript');
const emitters=new Map([
  ['observeCollection',{name:0,cap:1,metrics:2,attrs:3}],
  ['observeEngineEvent',{name:0,cap:1,metrics:4,attrs:3}],
  ['observeEngineSpan',{name:0,cap:1,attrs:4,span:true}],
  ['recordContinuousCollection',{name:0,renderer:true,attrs:1}],
  ['observeCollectionLazy',{name:0,cap:1,lazy:2}],
]);
const nameOf=n=>n&&ts.isIdentifier(n)?n.text:n&&ts.isPropertyAccessExpression(n)?n.name.text:'';
const literal=n=>n&&ts.isStringLiteralLike(n)?n.text:undefined;
const unbox=n=>n&&(ts.isAsExpression(n)||ts.isParenthesizedExpression(n)||ts.isNonNullExpression(n))?unbox(n.expression):n;
const members=n=>new Map(n&&ts.isObjectLiteralExpression(n)?n.properties.filter(ts.isPropertyAssignment).map(p=>[p.name.getText().replace(/^['"]|['"]$/g,''),p.initializer]):[]);
function scopes(node){const values=[];for(let p=node;p;p=p.parent){if((ts.isFunctionDeclaration(p)||ts.isMethodDeclaration(p))&&p.name)values.push(p.name.getText());if(ts.isVariableDeclaration(p)&&p.initializer&&(ts.isArrowFunction(p.initializer)||ts.isFunctionExpression(p.initializer)))values.push(p.name.getText());}return values;}
async function sources(dir){const files=[];for(const item of await readdir(dir,{withFileTypes:true}).catch(()=>[])){
  if(item.isDirectory()&&!['node_modules','.git','.codegraph','dist','generated','build','out','.vite','coverage','__tests__','__fixtures__','fixtures'].includes(item.name))files.push(...await sources(path.join(dir,item.name)));
  else if(item.isFile()&&/\.[cm]?[jt]sx?$/.test(item.name)&&!/(?:\.test\.|\.spec\.)/.test(item.name))files.push(path.join(dir,item.name));
}return files;}
/** Parser-driven inventory including bounded generated child source. The few wrapper
 * signatures below describe transports, never an independently maintained point list. */
export async function scanPerformanceProducers(root,catalog,expandNames) {
  const candidates=[];
  for(const file of [...await sources(path.join(root,'apps')),...await sources(path.join(root,'packages'))]) {
    const relative=path.relative(root,file).split(path.sep).join('/');
    if(/packages\/maker-shared\/src\/performance(?:Observation|\/)/.test(relative))continue;
    const source=await readFile(file,'utf8');
    if(/observeCollection|observeEngineEvent|observeEngineSpan|recordContinuousCollection|collection-v1|collectPiRequestReceipt|installPiRequestCollection|buildObservationPlugin/.test(source))candidates.push({file,relative,source});
  }
  const program=ts.createProgram(candidates.map(f=>f.file),{noResolve:true,noLib:true,allowJs:true,checkJs:true,target:ts.ScriptTarget.ESNext});
  const checker=program.getTypeChecker(),units=new Map(),calls=[],trees=[];
  const rendererTransport=new Set();
  const rendererContract=ts.createSourceFile('performanceTrace.ts',await readFile(path.join(root,'apps/desktop/src/shared/performanceTrace.ts'),'utf8').catch(()=>''),ts.ScriptTarget.Latest,true);
  const transportVisitor=node=>{if(ts.isTypeAliasDeclaration(node)&&node.name.text==='RendererCollectionEvent'){
    const fields=n=>{if(ts.isPropertySignature(n)&&n.name)rendererTransport.add(n.name.getText());ts.forEachChild(n,fields);};fields(node.type);
  }ts.forEachChild(node,transportVisitor);};transportVisitor(rendererContract);
  for(const f of candidates) {
    const tree=program.getSourceFile(f.file);trees.push({...f,tree,embedded:null});
    const visit=node=>{
      if(ts.isNoSubstitutionTemplateLiteral(node)||ts.isTemplateExpression(node)) {
        const body=node;
        const text=ts.isNoSubstitutionTemplateLiteral(body)?body.text:body.head.text+body.templateSpans.map(s=>'"__injected__"'+s.literal.text).join('');
        if(text&&/observeCollection|schemaVersion\s*:\s*['"]collection-v1/.test(text)) {
          let container=node.parent;while(container&&!ts.isVariableDeclaration(container)&&!ts.isFunctionDeclaration(container))container=container.parent;
          const embedded=container&&ts.isVariableDeclaration(container)?container.name.getText():scopes(node)[0]??'embedded';
          trees.push({...f,tree:ts.createSourceFile(f.file+'#'+embedded,text,ts.ScriptTarget.Latest,true),embedded});
        }
      }ts.forEachChild(node,visit);
    };visit(tree);
  }
  for(const entry of trees){
    const variables=new Map(),localCalls=[];const visit=node=>{
      if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name)&&node.initializer)variables.set(node.name.text,node.initializer);
      if(ts.isCallExpression(node)){localCalls.push(node);calls.push({entry,node});}
      ts.forEachChild(node,visit);
    };visit(entry.tree);units.set(entry.tree,{entry,variables,localCalls});
  }
  const lookup=node=>{
    const declaration=checker.getSymbolAtLocation(node)?.valueDeclaration;
    if(declaration?.initializer)return declaration.initializer;
    return ts.isIdentifier(node)?units.get(node.getSourceFile())?.variables.get(node.text):undefined;
  };
  function canonical(node) {
    node=unbox(node);if(!node)return '';
    if(ts.isCallExpression(node)&&nameOf(node.expression)==='String')return canonical(node.arguments[0]);
    if(ts.isIdentifier(node)){const init=lookup(node);if(init&&ts.isCallExpression(init)&&nameOf(init.expression)==='String')return canonical(init.arguments[0]);}
    return node.getText();
  }
  function values(node,seen=new Set()) {
    const possible=rawValues(node,seen);if(!node)return possible;
    let result=possible;
    for(let p=node.parent;p;p=p.parent)if(ts.isIfStatement(p)) {
      const constraint=n=>{n=unbox(n);if(!n||!ts.isBinaryExpression(n))return null;
        if([ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.EqualsEqualsToken].includes(n.operatorToken.kind)&&canonical(n.left)===canonical(node)&&literal(n.right)!==undefined)return [literal(n.right)];
        if(n.operatorToken.kind===ts.SyntaxKind.BarBarToken){const a=constraint(n.left),b=constraint(n.right);return a&&b?[...a,...b]:null;}
        return null;
      };const matched=constraint(p.expression)??[];
      if(!matched.length)continue;
      if(p.thenStatement.pos<=node.pos&&node.end<=p.thenStatement.end)result=matched;
      else if(p.elseStatement&&p.elseStatement.pos<=node.pos&&node.end<=p.elseStatement.end)result=result.filter(v=>!matched.includes(v));
    }
    return [...new Set(result)];
  }
  function rawValues(node,seen=new Set()) {
    node=unbox(node);if(!node||seen.has(node)||seen.size>64)return [];
    seen=new Set(seen).add(node);const lit=literal(node);if(lit!==undefined)return [lit];
    if(ts.isSpreadElement(node))return values(node.expression,seen);
    if(ts.isConditionalExpression(node))return [...new Set([...values(node.whenTrue,seen),...values(node.whenFalse,seen)])];
    if(ts.isArrayLiteralExpression(node))return node.elements.flatMap(e=>values(e,seen));
    if(ts.isBinaryExpression(node)) {
      if(node.operatorToken.kind===ts.SyntaxKind.PlusToken){const a=values(node.left,seen),b=values(node.right,seen);return a.length*b.length<=512?a.flatMap(x=>b.map(y=>x+y)):[];}
      if([ts.SyntaxKind.QuestionQuestionToken,ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind))return [...values(node.left,seen),...values(node.right,seen)];
    }
    if(ts.isTemplateExpression(node)) {
      let parts=[node.head.text];
      for(const span of node.templateSpans){const v=values(span.expression,seen);if(!v.length||parts.length*v.length>512)return [];parts=parts.flatMap(p=>v.map(x=>p+x+span.literal.text));}return parts;
    }
    if(ts.isIdentifier(node)) {
      const init=lookup(node);if(init){const v=values(init,seen);if(v.length)return v;}
      let declaration=checker.getSymbolAtLocation(node)?.valueDeclaration;
      if(!declaration)for(let p=node.parent;p;p=p.parent)if(p.parameters){declaration=p.parameters.find(param=>param.name.getText()===node.text);if(declaration)break;}
      if(declaration&&ts.isParameter(declaration)) {
        const fn=declaration.parent,fnName=fn.name?.getText()??(ts.isVariableDeclaration(fn.parent)?fn.parent.name.getText():ts.isBinaryExpression(fn.parent)?fn.parent.left.getText():null);
        const index=fn.parameters.indexOf(declaration);
        if(fnName){const v=calls.filter(c=>nameOf(c.node.expression)===fnName&&(fnName!=='emit'||c.entry.tree===node.getSourceFile())).flatMap(c=>values(c.node.arguments[index],seen));if(v.length)return [...new Set(v)];}
      }
      // Array.map parameter values are a finite source-defined family.
      for(let p=node.parent;p;p=p.parent)if(ts.isArrowFunction(p)&&p.parameters.some(a=>a.name.getText()===node.text)&&ts.isCallExpression(p.parent)&&ts.isPropertyAccessExpression(p.parent.expression)) {
        const v=values(p.parent.expression.expression,seen);if(v.length)return v;
      }
    }
    if(ts.isCallExpression(node)&&nameOf(node.expression)==='String')return values(node.arguments[0],seen);
    if(ts.isPropertyAccessExpression(node)&&node.name.text==='name'&&/collection-renderer\.ts$/.test(node.getSourceFile().fileName)) {
      return [...new Set(calls.filter(c=>nameOf(c.node.expression)==='recordContinuousCollection'||(nameOf(c.node.expression)==='record'&&/continuousCollection\.ts$/.test(c.entry.file))).flatMap(c=>values(c.node.arguments[0],seen)))];
    }
    if(ts.isPropertyAccessExpression(node)&&node.name.text==='stage') {
      const declaration=checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
      if(declaration&&ts.isParameter(declaration)&&ts.isCallExpression(declaration.parent.parent)&&nameOf(declaration.parent.parent.expression)==='buildObservationPlugin')
        return [...new Set(calls.filter(c=>nameOf(c.node.expression)==='safe'&&scopes(c.node).includes('buildObservationPlugin')).flatMap(c=>values(c.node.arguments[0],seen)))];
    }
    const type=checker.getTypeAtLocation(node);const literals=(type.isUnion()?type.types:[type]).filter(t=>t.isStringLiteral()).map(t=>t.value);
    if(literals.length)return literals;
    // Exact source allowlist gates e.g. names.has(e.name); never the catalogue.
    const local=units.get(node.getSourceFile());
    for(const call of local?.localCalls??[])if(ts.isPropertyAccessExpression(call.expression)&&['has','includes'].includes(call.expression.name.text)&&call.arguments.some(a=>canonical(a)===canonical(node))) {
      const input=call.expression.expression;const init=lookup(input);const v=values(init&&ts.isNewExpression(init)?init.arguments?.[0]:init??input,seen);if(v.length)return v;
    }
    // Narrow branch literals for discriminated native receipts.
    const constrained=[];
    for(let p=node.parent;p;p=p.parent)if(ts.isIfStatement(p)&&p.thenStatement.pos<=node.pos&&node.end<=p.thenStatement.end){
      const collect=n=>{if(ts.isBinaryExpression(n)&&[ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.EqualsEqualsToken].includes(n.operatorToken.kind)&&n.left.getText()===node.getText()&&literal(n.right)!==undefined)constrained.push(literal(n.right));ts.forEachChild(n,collect);};collect(p.expression);
      if(constrained.length)return constrained;
    }
    return [];
  }
  function objectFields(node,seen=new Set()) {
    node=unbox(node);if(!node||seen.has(node)||seen.size>48)return new Map();seen=new Set(seen).add(node);
    if(ts.isIdentifier(node)){const init=lookup(node);return init?objectFields(init,seen):new Map();}
    if(ts.isConditionalExpression(node))return new Map([...objectFields(node.whenTrue,seen),...objectFields(node.whenFalse,seen)]);
    if(!ts.isObjectLiteralExpression(node))return new Map();
    const fields=new Map();for(const p of node.properties){if(ts.isSpreadAssignment(p))for(const [k,v]of objectFields(p.expression,seen))fields.set(k,v);else if(p.name&&!ts.isComputedPropertyName(p.name))fields.set(p.name.getText().replace(/^['"]|['"]$/g,''),ts.isPropertyAssignment(p)?p.initializer:p.name);}return fields;
  }
  function metrics(node,seen=new Set()) {
    node=unbox(node);if(!node||seen.has(node)||seen.size>64)return [];seen=new Set(seen).add(node);
    if(ts.isIdentifier(node)){const init=lookup(node);return init?metrics(init,seen):[];}
    const result=[];
    const visit=n=>{
      if(ts.isCallExpression(n)&&['metric','observedMeasurement','collectionMeasurement'].includes(nameOf(n.expression))) {
        const names=values(n.arguments[0]);for(const name of names){
          const unitExpression=unbox(n.arguments[2]),nameExpression=unbox(n.arguments[0]);
          let unit=values(unitExpression);
          if(unitExpression&&ts.isConditionalExpression(unitExpression)&&ts.isCallExpression(unitExpression.condition)&&ts.isPropertyAccessExpression(unitExpression.condition.expression)) {
            const predicate=unitExpression.condition.expression,argument=literal(unitExpression.condition.arguments[0]);
            if(ts.isIdentifier(nameExpression)&&predicate.expression.getText()===nameExpression.text&&argument!==undefined&&['endsWith','startsWith'].includes(predicate.name.text))unit=values(name[predicate.name.text](argument)?unitExpression.whenTrue:unitExpression.whenFalse);
          }
          const unresolved=unitExpression&&ts.isConditionalExpression(unitExpression)&&(!values(unitExpression.whenTrue).length||!values(unitExpression.whenFalse).length);
          result.push({name,units:unit,unresolved:!!unresolved});
        }
      }
      if(ts.isObjectLiteralExpression(n)){const f=members(n);if(f.has('name')&&f.has('unit'))for(const name of values(f.get('name')))result.push({name,units:values(f.get('unit'))});}
      ts.forEachChild(n,visit);
    };visit(node);return result;
  }
  const findings=[],errors=[],findingNodes=new Map(),pointMap=new Map(catalog.flatMap(p=>expandNames(p).map(n=>[n,p])));
  for(const {entry,node}of calls) {
    const callee=nameOf(node.expression),local=callee==='emit'&&ts.isIdentifier(node.expression);
    let signature=emitters.get(callee);
    if(callee==='own'&&entry.embedded==='RECORDER_SOURCE')signature={name:0,metrics:1,attrs:2,own:true};
    if(local&&/build-observation\.mjs$|mobile\/src\/debug\/performanceObservation\.ts$/.test(entry.relative))signature={name:0,metrics:1,attrs:2};
    if(local&&scopes(node).includes('buildObservationPlugin'))continue;
    const alias=checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
    if(alias&&ts.isVariableDeclaration(alias)&&alias.type?.getText()==='typeof observeCollection')signature=emitters.get('observeCollection');
    if(callee==='record'&&/renderer\/lib\/continuousCollection\.ts$/.test(entry.relative))signature={name:0,attrs:1,renderer:true};
    if(callee==='emit'&&ts.isPropertyAccessExpression(node.expression)) {
      const init=lookup(node.expression.expression);
      if(init&&ts.isCallExpression(init)&&nameOf(init.expression)==='createPerformanceSdk')signature={name:0,lazy:1};
    }
    if(!signature)continue;
    const names=values(node.arguments[signature.name]);
    const expanded=signature.span?names.flatMap(n=>[n+'.start',n+'.end']):names;
    const location={file:entry.relative,line:entry.tree.getLineAndCharacterOfPosition(node.getStart()).line+1,embedded:entry.embedded,callee,symbols:[...scopes(node),...(entry.embedded?[entry.embedded]:[])]};
    let attrNode=node.arguments[signature.attrs],metricNode=node.arguments[signature.metrics];
    if(signature.lazy!==undefined){const factory=node.arguments[signature.lazy];const body=unbox(factory?.body);const payload=objectFields(body);attrNode=payload.get('attributes');metricNode=payload.get('measurements');}
    const attrs=[...objectFields(attrNode).keys()];
    const measurements=signature.own?[...objectFields(metricNode).keys()].map(name=>({name,units:[]})):metrics(metricNode);
    if(signature.span)measurements.push({name:'duration',units:['ms']});
    const item={...location,names:[...new Set(expanded)],attributes:attrs,measurements,dynamic:!expanded.length,renderer:!!signature.renderer};findings.push(item);findingNodes.set(item,node);
    if(item.dynamic)errors.push(`unresolved-dynamic-call:${entry.relative}:${location.line}:${callee}`);
    for(const name of item.names) {
      const point=pointMap.get(name);if(!point){errors.push(`unregistered-producer:${entry.relative}:${location.line}:${name}`);continue;}
      if(point.lifecycle.removed)errors.push(`removed-live-producer:${entry.relative}:${location.line}:${name}`);
      if(signature.renderer){
        if(!point.renderer)errors.push(`renderer-point-not-projected:${entry.relative}:${location.line}:${name}`);
        const wire=new Set([...rendererTransport,...Object.values(point.measurements).flatMap(m=>m.aliases??[])]);
        for(const attr of attrs)if(!wire.has(attr))errors.push(`unknown-renderer-field:${entry.relative}:${location.line}:${name}:${attr}`);
        continue;
      }
      for(const attr of attrs)if(!(attr in point.attributes))errors.push(`unknown-attribute:${entry.relative}:${location.line}:${name}:${attr}`);
      for(const metric of measurements) {
        if(signature.span&&name.endsWith('.start'))continue;
        const field=point.measurements[metric.name];if(!field)errors.push(`unknown-measurement:${entry.relative}:${location.line}:${name}:${metric.name}`);
        else if((!metric.units.length||metric.unresolved)&&!signature.own)errors.push(`unresolved-measurement-unit:${entry.relative}:${location.line}:${name}:${metric.name}`);
        else for(const unit of metric.units)if(unit!==field.unit)errors.push(`invalid-unit:${entry.relative}:${location.line}:${name}:${metric.name}:${unit}`);
      }
    }
  }
  // Native phase -> host observation mapping is derived from the actual receiver's
  // branch tests. This checks both ends; no parallel per-point event list exists.
  const nativeEntry=trees.find(e=>e.relative.endsWith('/agents/pi/collection-source.ts'));
  if(nativeEntry){
    const phases=new Map();
    const nativeVisit=node=>{
      let names=[],symbol;
      if(ts.isCallExpression(node)&&['emit','prepareEvent'].includes(nameOf(node.expression))){names=values(node.arguments[0]);symbol=nameOf(node.expression);}
      if(ts.isObjectLiteralExpression(node)){const phase=members(node).get('phase');if(literal(phase)!==undefined){names=[literal(phase)];symbol='phase-envelope';}}
      for(const phase of names)if(!phases.has(phase))phases.set(phase,{node,symbol});
      ts.forEachChild(node,nativeVisit);
    };nativeVisit(nativeEntry.tree);
    const accepts=(node,phase)=>{
      for(let p=node.parent;p;p=p.parent)if(ts.isIfStatement(p)){
        const eq=n=>{n=unbox(n);if(!n||!ts.isBinaryExpression(n))return null;
          if([ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.EqualsEqualsToken].includes(n.operatorToken.kind)&&['phase','row.phase'].includes(canonical(n.left))&&literal(n.right)!==undefined)return phase===literal(n.right);
          if(n.operatorToken.kind===ts.SyntaxKind.BarBarToken){const a=eq(n.left),b=eq(n.right);return a===null||b===null?null:a||b;}return null;
        };const decision=eq(p.expression);if(decision===null)continue;
        if(p.thenStatement.pos<=node.pos&&node.end<=p.thenStatement.end&&!decision)return false;
        if(p.elseStatement&&p.elseStatement.pos<=node.pos&&node.end<=p.elseStatement.end&&decision)return false;
      }return true;
    };
    for(const [phase,source]of phases) {
      const consumers=findings.filter(f=>f.file.endsWith('/agents/pi/collection-receipt.ts')&&accepts(findingNodes.get(f),phase));
      const names=[...new Set(consumers.flatMap(f=>f.names.filter(n=>
        n.startsWith('pi.preparation-')?n==='pi.'+phase:
        ['structure-unavailable','observer-cost','headers','failed'].some(s=>n==='pi.request.'+s)?n==='pi.request.'+phase:true)))];
      if(!names.length){errors.push('unmapped-native-phase:'+phase);continue;}
      findings.push({file:nativeEntry.relative,line:nativeEntry.tree.getLineAndCharacterOfPosition(source.node.getStart()).line+1,embedded:null,callee:source.symbol,symbols:scopes(source.node),names,attributes:[],measurements:[],dynamic:false,nativePhase:phase,receiver:'collectPiRequestReceipt'});
    }
  }
  // Actual AST symbols/calls establish producer membership; comments cannot satisfy it.
  for(const point of catalog)if(!point.lifecycle.removed)for(const producer of point.producers) {
    const symbol=producer.symbol.replace(/^RECORDER_SOURCE\./,'');
    const hits=findings.filter(f=>f.file===producer.file&&(f.callee===symbol||f.symbols.includes(symbol)));
    for(const name of expandNames(point))if(!hits.some(f=>f.names.includes(name))) {
      const dynamic=hits.filter(f=>f.dynamic);
      // Unresolved boundaries are explicit failures, never a whole-file exemption.
      errors.push(`${dynamic.length?'unresolved-dynamic-definition':'orphan-definition'}:${point.id}:${producer.file}:${producer.symbol}:${name}`);
    }
  }
  return {findings,errors,sourceFilesScanned:candidates.length};
}

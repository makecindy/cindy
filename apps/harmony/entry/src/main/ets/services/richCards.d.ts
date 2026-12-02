export interface CardPalette { primary:string; secondary:string; tertiary:string; success:string; warning:string; danger:string; border:string }
export interface RichChoice { label:string; value:string }
export interface RichRange { min:number; max:number; value:number; step:number }
export interface RichCell {key:string; label:string; value:string; input?:string; url?:string; options:RichChoice[]}
export interface AnswerMark {id:string; type:string; x:number; y:number; w?:number; h?:number; x2?:number; y2?:number; points?:number[][]; note?:string}
export interface CardItem {
  id:string; kind:string; label:string; text:string; role:string; children:CardItem[]; columns:number;
  options:RichChoice[]; value:string; checked:boolean; range?:RichRange; tab?:string; caption:string;
  table?:RichCell[][]; editableTable?:boolean; addLabel?:string; url?:string; calling?:boolean; error?:string; tools?:string[]; marks?:AnswerMark[];
  media?:string; icon?:string; send:boolean; sendText?:string; status:string; enabled:boolean; svg?:string; aspect?:number;
}
export interface AnswerView { issue:boolean; roots:CardItem[]; items:Map<string, CardItem> }
export class AnswerCard {
  media(src:string,kind:string,visible:()=>boolean,cancel:(fn:()=>void)=>void):Promise<import('./workspace').PreviewAsset>;
  load():Promise<void>; update(source:string,complete:boolean,palette:CardPalette):AnswerView;
  resizeTable(id:string,index?:number):void;
  editCell(id:string,index:number,key:string,value:string):void;
  mark(id:string,type:string,points:number[][],note:string,remove:string):void;
  set(id:string,value:string|number|boolean):void; send(id:string):Promise<void>;
}
export class TaskAnswerCards { card(key:string):AnswerCard }

export interface CardPalette { primary:string; secondary:string; tertiary:string; success:string; warning:string; danger:string; border:string }
export interface RichChoice { label:string; value:string }
export interface RichRange { min:number; max:number; value:number; step:number }
export interface CardItem {
  id:string; kind:string; label:string; text:string; role:string; children:CardItem[]; columns:number;
  options:RichChoice[]; value:string; checked:boolean; range?:RichRange; tab?:string; caption:string;
  media?:string; icon?:string; send:boolean; sendText?:string; status:string; enabled:boolean; svg?:string; aspect?:number;
}
export interface AnswerView { issue:boolean; roots:CardItem[]; items:Map<string, CardItem> }
export class AnswerCard {
  media(src:string,kind:string,visible:()=>boolean,cancel:(fn:()=>void)=>void):Promise<import('./workspace').PreviewAsset>;
  load():Promise<void>; update(source:string,complete:boolean,palette:CardPalette):AnswerView;
  set(id:string,value:string|number|boolean):void; send(id:string):Promise<void>;
}
export class TaskAnswerCards { card(key:string):AnswerCard }

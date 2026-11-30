import { common } from '@kit.AbilityKit';
import { PreviewAsset, PreparedPicture, MediaInfo } from './workspace';
export interface PreparedAsset extends PreparedPicture { dispose: () => Promise<void> }
export class AnnotationInk {
  readonly length: number;
  point(x:number,y:number,width:number,height:number,start:boolean):void;
  end():void; undo():void; clear():void;
  draw(context: CanvasRenderingContext2D,width:number,height:number):void;
}
export function preparePicture(ctx:common.UIAbilityContext,asset:PreviewAsset,file:MediaInfo,ink:AnnotationInk):Promise<PreparedAsset>;
